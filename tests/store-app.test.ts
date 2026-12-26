import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Adapter, SessionSnapshot } from '../server/adapter';
import { DemoAdapter } from '../server/adapter';
import { createApp } from '../server/app';
import { Scheduler } from '../server/scheduler';
import { Store, type NewTask } from '../server/store';
import { resolveWorkspace } from '../server/workspace';
import type { Task } from '../shared/types';
import yauzl from 'yauzl';

function newTask(patch: Partial<NewTask> = {}): NewTask {
  return {
    title: 'Tarefa persistida', objective: 'Objetivo suficientemente longo para o teste.',
    workspace: 'proj', priority: 3, maxAttempts: 2, maxRuntimeMinutes: 30,
    idleTimeoutMinutes: 10, maxTokens: 100_000, maxCostUsd: 2, validationCommand: '', ...patch,
  };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'autopilot-store-test-'));
  t.after(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return root;
}

test('persistencia SQLite: tarefas, eventos e paused sobrevivem ao fechar e reabrir', async t => {
  const root = await tempRoot(t);
  const dbFile = join(root, 'nested', 'deep', 'autopilot.sqlite');
  const store = new Store(dbFile);
  const first = store.create(newTask({ title: 'Primeira' }), 'opencode');
  const second = store.create(newTask({ title: 'Segunda', priority: 9 }), 'demo');
  store.update(first.id, { status: 'running', attempt: 1, dispatch: 'sent', sessionId: 'ses_persistida', promptId: 'msg_persistida', tokens: 123, costUsd: 0.25, result: 'parcial' });
  store.update(second.id, { createdAt: first.createdAt + 1_000 });
  store.event(first.id, 'checkpoint gravado', 'warning');
  store.event(null, 'evento global');
  store.paused = true;
  const journal = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
  assert.equal(journal.journal_mode.toLowerCase(), 'wal');
  store.close();
  assert.ok((await stat(dbFile)).size > 0, 'arquivo SQLite criado em diretorio aninhado');

  const reopened = new Store(dbFile);
  t.after(() => { try { reopened.close(); } catch { /* idem */ } });
  assert.equal(reopened.paused, true, 'paused persistido');
  const list = reopened.list();
  assert.deepEqual(list.map(task => task.id), [second.id, first.id], 'list ordena da mais nova para a mais antiga');
  const recovered = reopened.get(first.id);
  assert.equal(recovered.status, 'running');
  assert.equal(recovered.sessionId, 'ses_persistida');
  assert.equal(recovered.promptId, 'msg_persistida');
  assert.equal(recovered.dispatch, 'sent');
  assert.equal(recovered.tokens, 123);
  assert.equal(recovered.costUsd, 0.25);
  assert.equal(recovered.mode, 'opencode');
  const events = reopened.events();
  assert.equal(events[0].message, 'evento global', 'eventos do mais novo para o mais antigo');
  assert.ok(events.some(e => e.message === 'checkpoint gravado' && e.level === 'warning' && e.taskId === first.id));
  reopened.paused = false;
  reopened.close();
  const third = new Store(dbFile);
  t.after(() => { try { third.close(); } catch { /* idem */ } });
  assert.equal(third.paused, false);
  third.close();
});

test('store: defaults da criacao, update preserva id e get inexistente lanca', async t => {
  const root = await tempRoot(t);
  const store = new Store(join(root, 'db.sqlite'));
  t.after(() => { try { store.close(); } catch { /* idem */ } });
  const task = store.create(newTask(), 'demo');
  assert.equal(task.status, 'pending');
  assert.equal(task.dispatch, 'prepared');
  assert.equal(task.attempt, 0);
  assert.equal(task.sessionId, null);
  assert.equal(task.stopRequested, null);
  assert.equal(task.mode, 'demo');
  const updated = store.update(task.id, { id: 'id-forjado', status: 'paused' } as Partial<Task>);
  assert.equal(updated.id, task.id, 'update nao troca o id');
  assert.equal(store.get(task.id).status, 'paused');
  assert.throws(() => store.get('nao-existe'), /encontrada/);
  let changes = 0;
  store.onChange = () => { changes += 1; };
  store.update(task.id, { result: 'x' });
  store.event(task.id, 'oi');
  store.paused = true;
  assert.ok(changes >= 3, 'onChange dispara em update/event/paused');
  store.close(); // liberar o SQLite antes do rm registrado no tempRoot
});

test('resolveWorkspace: aceita raiz e subpasta; rejeita escape, arquivo e inexistente', async t => {
  const root = await tempRoot(t);
  const proj = join(root, 'proj');
  const sibling = root + '-evil';
  await mkdir(proj);
  await mkdir(sibling);
  t.after(async () => { await rm(sibling, { recursive: true, force: true }); });
  await writeFile(join(root, 'arquivo.txt'), 'x');
  assert.equal(await resolveWorkspace(root, 'proj'), await resolveWorkspace(root, proj));
  assert.ok((await resolveWorkspace(root, '.')).length > 0, 'a propria raiz e valida');
  await assert.rejects(resolveWorkspace(root, '..'), /dentro/);
  await assert.rejects(resolveWorkspace(root, sibling), /dentro/, 'prefixo de nome nao engana a checagem');
  await assert.rejects(resolveWorkspace(root, 'arquivo.txt'), /pasta/);
  await assert.rejects(resolveWorkspace(root, 'nao-existe'));
});

test('resolveWorkspace: allowAny aceita pasta irmã e fora da raiz', async t => {
  const root = await tempRoot(t);
  const sibling = root + '-free';
  await mkdir(sibling);
  t.after(async () => { await rm(sibling, { recursive: true, force: true }); });
  assert.equal(await resolveWorkspace(root, sibling, true), sibling);
  assert.equal(await resolveWorkspace(root, root, true), root);
  await assert.rejects(resolveWorkspace(root, sibling, false), /dentro/, 'sem allowAny continua restrito');
});

test('resolveWorkspace: junction/symlink para fora da raiz e rejeitado', async t => {
  const root = await tempRoot(t);
  const outside = await mkdtemp(join(tmpdir(), 'autopilot-outside-'));
  t.after(async () => { await rm(outside, { recursive: true, force: true }); });
  const link = join(root, 'atalho');
  try {
    await symlink(outside, link, 'junction');
  } catch {
    t.skip('sem permissao para criar junction/symlink neste ambiente');
    return;
  }
  await assert.rejects(resolveWorkspace(root, 'atalho'), /dentro/);
});

test('DemoAdapter: simulacao deterministica sem IA, ativa antes e succeeded depois', async () => {
  const adapter = new DemoAdapter();
  assert.match(await adapter.health(), /Simulador/);
  const base = { title: 'Demo', startedAt: Date.now() } as Task;
  const early: SessionSnapshot = await adapter.inspect(base);
  assert.equal(early.active, true);
  assert.equal(early.received, true);
  assert.equal(early.outcome, undefined);
  assert.equal(early.tokens, 0);
  assert.equal(early.costUsd, 0);
  const late = await adapter.inspect({ ...base, startedAt: Date.now() - 13_000 });
  assert.equal(late.active, false);
  assert.equal(late.outcome, 'succeeded');
  assert.match(late.result, /Nenhum arquivo foi alterado/);
  const stopped = await adapter.inspect({ ...base, stopRequested: 'cancelled' });
  assert.equal(stopped.active, false, 'demo confirma cancelamento imediatamente via stopRequested');
  assert.equal(stopped.outcome, undefined, 'cancelamento nao vira succeeded antes dos 12s'); 
});
class FakeAdapter implements Adapter {
  async health(): Promise<string> { return 'fake ok'; }
  async create(): Promise<void> {}
  async send(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async inspect(): Promise<SessionSnapshot> {
    return { active: true, received: true, tokens: 0, costUsd: 0, activityKey: 'a', result: '', awaitingInput: false };
  }
}

interface AppSetup { base: string; store: Store; scheduler: Scheduler; root: string }

async function appSetup(t: TestContext): Promise<AppSetup> {
  const root = await tempRoot(t);
  await mkdir(join(root, 'proj'));
  const store = new Store(':memory:');
  const scheduler = new Scheduler(store, new FakeAdapter(), 'opencode', root);
  const server: Server = createApp(store, scheduler).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    try { store.close(); } catch { /* idem */ }
  });
  return { base: 'http://127.0.0.1:' + address.port, store, scheduler, root };
}

function postJson(base: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('app: cria tarefa com workspace resolvido, expoe estado e relatorio', async t => {
  const s = await appSetup(t);
  const created = await postJson(s.base, '/api/tasks', { title: 'Via API', objective: 'Objetivo longo o bastante.', workspace: 'proj', priority: 5 });
  assert.equal(created.status, 201);
  const task = await created.json() as Task;
  assert.equal(task.status, 'pending');
  assert.equal(task.mode, 'opencode');
  assert.equal(task.priority, 5);
  assert.equal(task.maxAttempts, 5, 'default do schema');
  assert.equal(task.autonomy, 'full', 'autonomia total e o default');
  assert.equal(task.maxRuntimeMinutes, 120, 'default de tempo do schema');
  assert.ok(task.workspace.toLowerCase().endsWith('proj'), 'workspace salvo resolvido/absoluto: ' + task.workspace);
  const stateRes = await fetch(s.base + '/api/state');
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.headers.get('x-content-type-options'), 'nosniff');
  const state = await stateRes.json() as { tasks: Task[]; paused: boolean; mode: string; workspaceRoot: string };
  assert.equal(state.tasks.length, 1);
  assert.equal(state.paused, false);
  assert.equal(state.mode, 'opencode');
  assert.equal(state.workspaceRoot, s.root);
  s.store.update(task.id, { status: 'completed', result: 'resultado final', tokens: 10 });
  const reportRes = await fetch(s.base + '/api/tasks/' + task.id + '/report');
  assert.equal(reportRes.status, 200);
  assert.match(reportRes.headers.get('content-disposition') ?? '', /attachment/);
  const report = await reportRes.text();
  assert.match(report, /# Via API/);
  assert.match(report, /resultado final/);
  assert.match(report, /Tokens reportados: 10/);
});

test("telemetria tem paginação crescente, limites explícitos e falha de gravação best-effort", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const task = store.create(newTask(), "opencode");
  for (let i = 0; i < 5; i++) store.recordDiagnostic(task.id, {
    operation: "poll_session", result: "ok", phase: "verification", attempt: 1, cycle: 0, round: i + 1,
  });
  assert.deepEqual(store.diagnosticEvents(task.id, 2, 2).map(row => row.seq), [3, 4]);
  assert.deepEqual(store.latestDiagnosticEvents(task.id, 2).map(row => row.seq), [4, 5]);
  assert.throws(() => store.diagnosticEvents(task.id, 0, 0), RangeError);
  store.db.exec("DROP TABLE diagnostic_events");
  assert.equal(store.recordDiagnostic(task.id, { operation: "failure", result: "error" }), 0,
    "falha de telemetria não propaga nem altera o fluxo do trabalho");
});

test('app: exporta ZIP offline por tarefa, sem alterar a tarefa nem expor texto livre', async t => {
  const s = await appSetup(t);
  const task = s.store.create(newTask({ title: 'SEGREDO_SINTETICO', objective: 'OBJETIVO_PRIVADO_SINTETICO' }), 'opencode');
  s.store.update(task.id, { status: 'paused', reason: 'CAUSA LIVRE PRIVADA' });
  s.store.recordDiagnostic(task.id, { operation: 'poll_session', result: 'error', cause: 'timeout',
    phase: 'verification', attempt: 1, dispatch: 'confirmed' });
  const before = s.store.get(task.id);
  const response = await postJson(s.base, `/api/tasks/${task.id}/debug-export`, { scope: 'task', includeService: false });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="autopilot-debug-[a-f0-9]{8}-\d{4}-\d{2}-\d{2}\.zip"$/);
  const bytes = Buffer.from(await response.arrayBuffer());
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, file) => error ? reject(error) : resolve(file)));
  const names: string[] = [];
  const contents: Buffer[] = [];
  zip.on('entry', entry => zip.openReadStream(entry, (error, stream) => {
    if (error) { zip.emit('error', error); return; }
    names.push(entry.fileName);
    const chunks: Buffer[] = [];
    stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => { contents.push(Buffer.concat(chunks)); zip.readEntry(); });
  }));
  const finished = new Promise<void>((resolve, reject) => { zip.once('end', resolve); zip.once('error', reject); });
  zip.readEntry();
  await finished;
  assert.ok(names.includes('LEIA-ME.md'));
  assert.ok(names.includes('timeline.jsonl'));
  const text = Buffer.concat(contents).toString('utf8');
  assert.doesNotMatch(text, /SEGREDO_SINTETICO|OBJETIVO_PRIVADO_SINTETICO|CAUSA LIVRE PRIVADA/);
  const after = s.store.get(task.id);
  assert.equal(after.generation, before.generation);
  assert.equal(after.tokens, before.tokens);
  assert.equal(after.verifier?.sessionId, before.verifier?.sessionId);
});

test('app: valida entrada, workspace, origem e content-type', async t => {
  const s = await appSetup(t);
  const shortTitle = await postJson(s.base, '/api/tasks', { title: 'oi', objective: 'Objetivo longo o bastante.', workspace: 'proj' });
  assert.equal(shortTitle.status, 400);
  assert.match((await shortTitle.json() as { error: string }).error, /title/);
  const extra = await postJson(s.base, '/api/tasks', { title: 'Titulo ok', objective: 'Objetivo longo o bastante.', workspace: 'proj', surpresa: true });
  assert.equal(extra.status, 400, 'schema strict rejeita campo extra');
  const escape = await postJson(s.base, '/api/tasks', { title: 'Titulo ok', objective: 'Objetivo longo o bastante.', workspace: '..' });
  assert.equal(escape.status, 400);
  const badPriority = await postJson(s.base, '/api/tasks', { title: 'Titulo ok', objective: 'Objetivo longo o bastante.', workspace: 'proj', priority: 99 });
  assert.equal(badPriority.status, 400);
  const evilOrigin = await postJson(s.base, '/api/tasks', { title: 'Titulo ok', objective: 'Objetivo longo o bastante.', workspace: 'proj' }, { origin: 'http://evil.example' });
  assert.equal(evilOrigin.status, 403);
  const plain = await fetch(s.base + '/api/tasks', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
  assert.equal(plain.status, 415);
  assert.equal(s.store.list().length, 0, 'nenhuma requisicao invalida criou tarefa');
  const unknown = await fetch(s.base + '/api/nao-existe');
  assert.equal(unknown.status, 404);
});

test('app: cancel, retry e controle pause/resume via HTTP', async t => {
  const s = await appSetup(t);
  const task = s.store.create(newTask(), 'opencode');
  const cancel = await postJson(s.base, '/api/tasks/' + task.id + '/cancel', {});
  assert.equal(cancel.status, 200);
  assert.equal(s.store.get(task.id).status, 'cancelled');
  const cancelAgain = await postJson(s.base, '/api/tasks/' + task.id + '/cancel', {});
  assert.equal(cancelAgain.status, 409, 'cancelar encerrada retorna conflito');
  const failed = s.store.create(newTask({ title: 'Falhou' }), 'opencode');
  s.store.update(failed.id, { status: 'failed', attempt: 1, sessionId: 'ses_velha' });
  const retry = await postJson(s.base, '/api/tasks/' + failed.id + '/retry', {});
  assert.equal(retry.status, 200);
  assert.equal(s.store.get(failed.id).status, 'pending');
  assert.equal(s.store.get(failed.id).sessionId, null);
  const pause = await postJson(s.base, '/api/control/pause', {});
  assert.equal(pause.status, 200);
  assert.equal(s.store.paused, true);
  const resume = await postJson(s.base, '/api/control/resume', {});
  assert.equal(resume.status, 200);
  assert.equal(s.store.paused, false);
  const bogus = await postJson(s.base, '/api/control/explodir', {});
  assert.equal(bogus.status, 404);
  const missingReport = await fetch(s.base + '/api/tasks/nao-existe/report');
  assert.equal(missingReport.status, 404);
});

test('app: SSE /api/events entrega o snapshot inicial', async t => {
  const s = await appSetup(t);
  s.store.create(newTask(), 'opencode');
  const controller = new AbortController();
  const res = await fetch(s.base + '/api/events', { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.ok(res.body);
  const reader = res.body.getReader();
  const first = await reader.read();
  const text = new TextDecoder().decode(first.value);
  assert.match(text, /^data: /);
  assert.match(text, /Tarefa persistida/);
  await reader.cancel();
  controller.abort();
});

