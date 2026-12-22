import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import type { FileDiffInfo, SessionMessageInfo } from '@opencode/client';
import { createApp, SseHub } from '../server/app';
import { isSupportedNode, parsePort, projectRoot, resolveFromProject } from '../server/config';
import { acquireInstanceLock } from '../server/instance-lock';
import { diffsTruncated, projectDiffs, publicMessagesTruncated, publicResult, sanitizeSessionError } from '../server/opencode-public';
import { Scheduler } from '../server/scheduler';
import { Store } from '../server/store';
import { validate } from '../server/validator';
import type { Adapter, SessionSnapshot } from '../server/adapter';

test('config: porta, Node e caminhos pela raiz do projeto', () => {
  assert.equal(parsePort(undefined), 4310);
  assert.equal(parsePort(' 8080 '), 8080);
  assert.throws(() => parsePort('0'), /PORT inválida/);
  assert.throws(() => parsePort('65536'), /PORT inválida/);
  assert.throws(() => parsePort('abc'), /PORT inválida/);
  assert.equal(isSupportedNode('22.12.0'), false);
  assert.equal(isSupportedNode('22.13.0'), true);
  assert.equal(isSupportedNode('23.0.0'), true);
  assert.equal(resolveFromProject('data/x.sqlite'), join(projectRoot, 'data', 'x.sqlite'));
  assert.ok(isAbsolute(resolveFromProject('dist')));
});

class FakeStream extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  written: string[] = [];
  flush = true;
  write(payload: string): boolean { this.written.push(payload); return this.flush; }
  end(): this { this.writableEnded = true; return this; }
}

test('SSE: backpressure coalesce snapshot e flush no drain, sem derrubar cliente', () => {
  const hub = new SseHub();
  const stream = new FakeStream();
  stream.flush = false;
  hub.add(stream as never, 'data: 1\n\n');
  hub.broadcast('data: 2\n\n');
  hub.broadcast('data: 3\n\n');
  hub.keepalive();
  assert.deepEqual(stream.written, ['data: 1\n\n']);
  assert.equal(hub.size, 1);
  stream.flush = true;
  stream.emit('drain');
  assert.deepEqual(stream.written, ['data: 1\n\n', 'data: 3\n\n']);
  stream.emit('close');
  assert.equal(hub.size, 0);
});

function newTask(store: Store) {
  return store.create({ title: 'Tarefa', objective: 'Objetivo longo o bastante.', workspace: 'proj', priority: 0, maxAttempts: 2, maxRuntimeMinutes: 30, idleTimeoutMinutes: 10, maxTokens: 1000, maxCostUsd: 1, validationCommand: '' }, 'opencode');
}

test('store: registro corrompido isolado, no-op nao notifica, transacao notifica uma vez apos commit', () => {
  const store = new Store(':memory:');
  try {
    const task = newTask(store);
    store.db.prepare('INSERT INTO tasks VALUES (?, ?)').run('corrompida', '{json quebrado');
    assert.deepEqual(store.list().map(t => t.id), [task.id]);
    assert.throws(() => store.get('corrompida'), /corrompido/);
    let notifications = 0;
    store.onChange = () => { notifications += 1; };
    const same = store.update(task.id, { title: task.title });
    assert.equal(same.updatedAt, task.updatedAt);
    assert.equal(notifications, 0);
    store.transaction(() => {
      store.update(task.id, { title: 'Novo titulo' });
      store.event(task.id, 'dentro da transacao');
      assert.equal(notifications, 0, 'sem broadcast antes do commit');
    });
    assert.equal(notifications, 1);
    assert.throws(() => store.transaction(() => {
      store.update(task.id, { title: 'Nao persiste' });
      throw new Error('rollback');
    }), /rollback/);
    assert.equal(store.get(task.id).title, 'Novo titulo');
    assert.equal(notifications, 1);
  } finally { store.close(); store.close(); }
});

test('store: eventos podados para no maximo 1000', () => {
  const store = new Store(':memory:');
  try {
    for (let i = 0; i < 1005; i += 1) store.event(null, 'evento ' + i);
    const row = store.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number };
    assert.equal(row.n, 1000);
    assert.equal(store.events()[0]?.message, 'evento 1004');
  } finally { store.close(); }
});

test('instance-lock: heartbeat stale libera dono vivo reutilizado; release idempotente', () => {
  const store = new Store(':memory:');
  try {
    const release = acquireInstanceLock(store.db);
    assert.throws(() => acquireInstanceLock(store.db), /já pertence/);
    store.db.prepare('UPDATE instance_lock SET heartbeat_at = ?').run(Date.now() - 31_000);
    const release2 = acquireInstanceLock(store.db);
    release();
    assert.throws(() => acquireInstanceLock(store.db), /já pertence/, 'release antigo nao apaga lock novo');
    release2(); release2();
    const release3 = acquireInstanceLock(store.db);
    release3();
  } finally { store.close(); }
});

test('validator: UTF-8 e saida limitada sem travar', async () => {
  const cwd = process.cwd();
  const result = await validate('node -e "process.stdout.write(\'ação-✓\'.repeat(100))"', cwd, new AbortController().signal);
  assert.equal(result.ok, true);
  assert.match(result.output, /ação-✓/);
  assert.doesNotMatch(result.output, /�/);
});

test('publico: truncamento explicito, orcamento de diffs e sanitizacao ampliada', () => {
  const long = [{ id: 'm1', type: 'assistant', time: { created: 1 }, content: [{ type: 'text', text: 'x'.repeat(120_000) }] }] as unknown as SessionMessageInfo[];
  assert.match(publicResult(long), /resultado truncado/);
  assert.equal(publicMessagesTruncated(long), true);
  const diffs = Array.from({ length: 20 }, (_, i) => ({ file: 'f' + i + '.ts', patch: 'y'.repeat(30_000), additions: 1, deletions: 0, status: 'modified' })) as unknown as FileDiffInfo[];
  const views = projectDiffs(diffs);
  assert.ok(views.length < diffs.length);
  assert.ok(views.reduce((sum, v) => sum + v.patch.length, 0) <= 210_000);
  assert.equal(diffsTruncated(diffs, views), true);
  const jwt = 'eyJabcdefghij.klmnopqrst.uvwxyz1234';
  const text = sanitizeSessionError({ type: 'ProviderError', message: 'jwt ' + jwt + ' ghp_12345678901234567890 AKIA1234567890ABCDEF xoxb-1234567890-abcd cookie=segredo123 -----BEGIN PRIVATE KEY----- abc -----END PRIVATE KEY-----' });
  assert.doesNotMatch(text ?? '', /eyJabcdefghij|ghp_1234|AKIA1234|xoxb-1234|segredo123|BEGIN PRIVATE/);
});

class FakeAdapter implements Adapter {
  async health(): Promise<string> { return 'fake ok'; }
  async create(): Promise<void> {}
  async send(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async inspect(): Promise<SessionSnapshot> { return { active: true, received: true, tokens: 0, costUsd: 0, activityKey: 'a', result: '', awaitingInput: false }; }
}

test('app: headers de seguranca CSP e frame deny', async t => {
  const root = await mkdtemp(join(tmpdir(), 'autopilot-regressions-'));
  await mkdir(join(root, 'proj'));
  const store = new Store(':memory:');
  const scheduler = new Scheduler(store, new FakeAdapter(), 'opencode', root);
  const server: Server = createApp(store, scheduler).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(root, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const res = await fetch('http://127.0.0.1:' + address.port + '/api/state');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});
