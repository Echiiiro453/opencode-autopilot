import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Adapter, SessionSnapshot } from '../server/adapter';
import { Scheduler } from '../server/scheduler';
import { Store, type NewTask } from '../server/store';
import type { Mode, Task } from '../shared/types';

const Q = String.fromCharCode(34);

function snap(patch: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return { active: true, received: true, tokens: 0, costUsd: 0, activityKey: 'activity-1', result: '', awaitingInput: false, ...patch };
}

class FakeAdapter implements Adapter {
  healthCalls = 0;
  created: Task[] = [];
  sent: Task[] = [];
  inspected: Task[] = [];
  interrupted: Task[] = [];
  snapshot: SessionSnapshot = snap();
  snapshotQueue: SessionSnapshot[] = [];
  healthError: Error | null = null;
  createError: Error | null = null;
  sendError: Error | null = null;
  inspectError: Error | null = null;
  interruptError: Error | null = null;
  createGate: Promise<void> | null = null;
  inspectGate: Promise<void> | null = null;
  async health(): Promise<string> {
    this.healthCalls += 1;
    if (this.healthError) throw this.healthError;
    return 'fake ok';
  }
  async create(task: Task): Promise<void> {
    this.created.push({ ...task });
    if (this.createGate) await this.createGate;
    if (this.createError) throw this.createError;
  }
  async send(task: Task): Promise<void> {
    this.sent.push({ ...task });
    if (this.sendError) throw this.sendError;
  }
  async inspect(task: Task): Promise<SessionSnapshot> {
    this.inspected.push({ ...task });
    if (this.inspectGate) await this.inspectGate;
    if (this.inspectError) throw this.inspectError;
    return this.snapshotQueue.shift() ?? this.snapshot;
  }
  async interrupt(task: Task): Promise<void> {
    this.interrupted.push({ ...task });
    if (this.interruptError) throw this.interruptError;
  }
}

interface Setup { root: string; store: Store; adapter: FakeAdapter; scheduler: Scheduler; dbFile: string }

async function setup(t: TestContext, options: { mode?: Mode; fileStore?: boolean } = {}): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), 'autopilot-scheduler-test-'));
  await mkdir(join(root, 'proj'));
  const dbFile = join(root, 'data', 'autopilot.sqlite');
  const store = new Store(options.fileStore ? dbFile : ':memory:');
  const adapter = new FakeAdapter();
  const scheduler = new Scheduler(store, adapter, options.mode ?? 'opencode', root);
  t.after(async () => {
    try { store.close(); } catch { /* ja fechado em restart */ }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, store, adapter, scheduler, dbFile };
}

function addTask(store: Store, patch: Partial<NewTask> = {}, mode: Mode = 'opencode'): Task {
  return store.create({
    title: 'Tarefa de teste', objective: 'Objetivo suficientemente longo para o teste.',
    workspace: 'proj', priority: 0, maxAttempts: 2, maxRuntimeMinutes: 30,
    idleTimeoutMinutes: 10, maxTokens: 100_000, maxCostUsd: 2, validationCommand: '', ...patch,
  }, mode);
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('timeout esperando: ' + label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function launch(s: Setup): Promise<Task> {
  await s.scheduler.tick();
  const running = s.store.list().find(task => task.status === 'running');
  assert.ok(running, 'esperava uma tarefa running apos o tick');
  return running;
}

async function completeActive(s: Setup, result = 'feito'): Promise<void> {
  if (s.store.list().some(task => task.status === 'running' && task.mode === 'opencode')) result += '\nAUTOPILOT_DONE';
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result, activityKey: 'done-' + Date.now() + '-' + Math.random() });
  await s.scheduler.tick();
}

test('execucao unica: ticks concorrentes criam/enviam uma vez e so uma tarefa roda por vez', async t => {
  const s = await setup(t);
  const first = addTask(s.store, { title: 'Primeira' });
  const second = addTask(s.store, { title: 'Segunda' });
  s.store.update(first.id, { createdAt: 1_000 });
  s.store.update(second.id, { createdAt: 2_000 });
  let releaseCreate!: () => void;
  s.adapter.createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
  const launching = s.scheduler.tick();
  await waitFor('create chamado', () => s.adapter.created.length === 1);
  await Promise.all([s.scheduler.tick(), s.scheduler.tick(), s.scheduler.tick()]);
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.sent.length, 0, 'send so depois que create resolve');
  releaseCreate();
  await launching;
  const running = s.store.get(first.id);
  assert.equal(running.status, 'running');
  assert.equal(running.dispatch, 'sent');
  assert.equal(running.attempt, 1);
  assert.match(running.sessionId ?? '', /^ses_[0-9a-f]+$/);
  assert.match(running.promptId ?? '', /^msg_[0-9a-f]+$/);
  assert.equal(s.adapter.sent.length, 1);
  assert.equal(s.adapter.sent[0].sessionId, running.sessionId);
  assert.equal(s.adapter.sent[0].promptId, running.promptId);
  assert.equal(s.store.get(second.id).status, 'pending');
  s.adapter.snapshot = snap({ active: true, activityKey: 'working' });
  await s.scheduler.tick();
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.sent.length, 1);
  assert.equal(s.store.get(second.id).status, 'pending');
  await completeActive(s, 'resultado da primeira');
  assert.equal(s.store.get(first.id).status, 'completed');
  assert.equal(s.store.get(first.id).result, 'resultado da primeira\nAUTOPILOT_DONE');
  assert.equal(s.store.get(second.id).status, 'pending', 'a proxima so entra no tick seguinte');
  await launch(s);
  assert.deepEqual(s.adapter.created.map(task => task.id), [first.id, second.id]);
  assert.equal(s.adapter.sent.length, 2);
});

test('prioridade: maior primeiro; empate desempata pela mais antiga', async t => {
  const s = await setup(t);
  const low = addTask(s.store, { title: 'Baixa', priority: 1 });
  const highNewer = addTask(s.store, { title: 'Alta nova', priority: 10 });
  const highOlder = addTask(s.store, { title: 'Alta antiga', priority: 10 });
  s.store.update(low.id, { createdAt: 1_000 });
  s.store.update(highNewer.id, { createdAt: 3_000 });
  s.store.update(highOlder.id, { createdAt: 2_000 });
  for (const expected of [highOlder, highNewer, low]) {
    const running = await launch(s);
    assert.equal(running.id, expected.id);
    await completeActive(s);
    assert.equal(s.store.get(expected.id).status, 'completed');
  }
  assert.deepEqual(s.adapter.created.map(task => task.id), [highOlder.id, highNewer.id, low.id]);
});

test('shutdown aguarda create em voo antes de interromper e impede novos ticks', async t => {
  const s = await setup(t);
  addTask(s.store);
  let release!: () => void;
  s.adapter.createGate = new Promise<void>(resolve => { release = resolve; });
  const launching = s.scheduler.tick();
  await waitFor('create em voo', () => s.adapter.created.length === 1);
  let ended = false;
  const shutdown = s.scheduler.shutdown().then(() => { ended = true; });
  await Promise.resolve();
  assert.equal(ended, false);
  assert.equal(s.adapter.interrupted.length, 0);
  release();
  await Promise.all([launching, shutdown]);
  assert.equal(s.adapter.sent.length, 0, 'parada impede envio depois da criacao');
  assert.equal(s.adapter.interrupted.length, 1);
  s.store.paused = false;
  await s.scheduler.tick();
  assert.equal(s.adapter.created.length, 1, 'scheduler encerrado nao aceita outro ciclo');
});

test('falha tardia de create preserva cancelamento explicito em vez de pausa', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  let release!: () => void;
  s.adapter.createGate = new Promise<void>(resolve => { release = resolve; });
  s.adapter.createError = new Error('falha tardia');
  const launching = s.scheduler.tick();
  await waitFor('create em voo', () => s.adapter.created.length === 1);
  s.scheduler.stopTask(task.id);
  release();
  await launching;
  assert.equal(s.store.get(task.id).stopRequested, 'cancelled');
  s.adapter.snapshot = snap({ active: false });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'cancelled');
});

test('reinicio preserva cancelamento da validacao sem repetir comando ou interrupcao remota', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  s.store.update(task.id, { status: 'validating', stopRequested: 'cancelled' });
  s.scheduler.start();
  await s.scheduler.shutdown();
  assert.equal(s.store.get(task.id).status, 'cancelled');
  assert.equal(s.store.get(task.id).stopRequested, null);
  assert.equal(s.store.paused, true);
  assert.equal(s.adapter.inspected.length + s.adapter.interrupted.length + s.adapter.sent.length, 0);
});

test('restart com tarefa running: recupera checkpoint sem recriar nem reenviar', async t => {
  const s = await setup(t, { fileStore: true });
  const task = addTask(s.store);
  const launched = await launch(s);
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.sent.length, 1);
  s.store.close();
  const store2 = new Store(s.dbFile);
  const adapter2 = new FakeAdapter();
  adapter2.snapshot = snap({ active: true, activityKey: 'after-restart', tokens: 42 });
  const scheduler2 = new Scheduler(store2, adapter2, 'opencode', s.root);
  t.after(() => { try { store2.close(); } catch { /* idem */ } });
  const persisted = store2.get(task.id);
  assert.equal(persisted.status, 'running');
  assert.equal(persisted.dispatch, 'sent');
  assert.equal(persisted.sessionId, launched.sessionId);
  assert.equal(persisted.promptId, launched.promptId);
  assert.equal(persisted.attempt, 1);
  scheduler2.start();
  await waitFor('inspect pos-restart', () => store2.get(task.id).activityKey === 'after-restart');
  assert.equal(adapter2.created.length, 0, 'restart nao cria sessao nova');
  assert.equal(adapter2.sent.length, 0, 'restart nao reenvia o objetivo');
  assert.equal(adapter2.inspected[0].sessionId, launched.sessionId);
  assert.equal(adapter2.inspected[0].promptId, launched.promptId);
  assert.equal(store2.get(task.id).status, 'running');
  assert.equal(store2.get(task.id).tokens, 42);
  assert.ok(store2.events().some(e => e.message.includes('sem reenviar')));
  await scheduler2.shutdown();
  assert.equal(adapter2.created.length, 0);
  assert.equal(adapter2.sent.length, 0);
  store2.close(); // fechar antes do cleanup: t.after roda na ordem de registro
});

test('restart com tarefa validating: pausa sem repetir o comando de validacao', async t => {
  const s = await setup(t, { fileStore: true });
  const task = addTask(s.store, { autonomy: 'supervised', validationCommand: 'node -e ' + Q + 'process.exit(0)' + Q });
  s.store.update(task.id, { status: 'validating', attempt: 1, dispatch: 'sent', sessionId: 'ses_checkpoint', promptId: 'msg_checkpoint', startedAt: Date.now() });
  s.store.close();
  const store2 = new Store(s.dbFile);
  const adapter2 = new FakeAdapter();
  const scheduler2 = new Scheduler(store2, adapter2, 'opencode', s.root);
  t.after(() => { try { store2.close(); } catch { /* idem */ } });
  scheduler2.start();
  const recovered = store2.get(task.id);
  assert.equal(recovered.status, 'paused');
  assert.match(recovered.reason, /reinicializa/);
  assert.ok(store2.events().some(e => e.message.includes('repetido')));
  await scheduler2.shutdown();
  assert.equal(adapter2.created.length + adapter2.sent.length + adapter2.inspected.length, 0);
  store2.close(); // idem: liberar o SQLite antes do rm do cleanup
});

test('checkpoint sem confirmacao de entrega: bloqueia reenvio e pausa apos confirmar parada', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  s.store.update(task.id, { status: 'running', attempt: 1, dispatch: 'sending', sessionId: 'ses_sem_confirmacao', promptId: 'msg_sem_confirmacao', startedAt: Date.now(), lastActivityAt: Date.now() });
  s.adapter.snapshot = snap({ active: false, received: false });
  await s.scheduler.tick();
  let current = s.store.get(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.stopRequested, 'paused');
  assert.match(current.reason, /Reenvio/);
  assert.equal(s.adapter.created.length, 0);
  assert.equal(s.adapter.sent.length, 0);
  await s.scheduler.tick();
  current = s.store.get(task.id);
  assert.equal(current.status, 'paused');
  assert.equal(current.stopRequested, null);
  assert.equal(s.adapter.interrupted.length, 1);
  assert.equal(s.adapter.sent.length, 0, 'objetivo nunca e reenviado automaticamente');
});

test('falha no send: entrega nao confirmada, sem reenvio nos ticks seguintes', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  s.adapter.sendError = new Error('rede caiu no envio');
  await s.scheduler.tick();
  let current = s.store.get(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.dispatch, 'sending', 'dispatch nao vira sent sem confirmacao');
  assert.equal(current.stopRequested, 'paused');
  assert.match(current.reason, /reenviado/);
  assert.equal(s.adapter.sent.length, 1);
  s.adapter.snapshot = snap({ active: false, received: false });
  await s.scheduler.tick();
  current = s.store.get(task.id);
  assert.equal(current.status, 'paused');
  assert.equal(s.adapter.sent.length, 1, 'send nao se repete na reconciliacao');
  assert.equal(s.adapter.created.length, 1);
});

test('falha no create: send nem e tentado e a fila espera reconciliar', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  const queued = addTask(s.store, { title: 'Na fila' });
  s.adapter.createError = new Error('sessao nao criada');
  await s.scheduler.tick();
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.sent.length, 0);
  assert.equal(s.store.get(task.id).stopRequested, 'paused');
  assert.equal(s.store.get(queued.id).status, 'pending');
  s.adapter.snapshot = snap({ active: false, received: false });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'paused');
  assert.equal(s.store.get(queued.id).status, 'pending', 'so libera no proximo tick');
});

test('health indisponivel: histerese evita pisca-pisca; nada e lancado; quando volta, a fila anda', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  assert.equal(s.scheduler.connection.ok, false, 'nao declara conectado antes do primeiro health ok');
  s.store.paused = true;
  await s.scheduler.tick();
  assert.equal(s.scheduler.connection.ok, true, 'health ok declara conectado');
  assert.equal(s.adapter.created.length, 0, 'fila pausada nao lanca');
  s.store.paused = false;
  s.adapter.healthError = new Error('offline');
  await s.scheduler.tick();
  assert.equal(s.scheduler.connection.ok, true, 'primeira falha nao derruba o status'); 
  await s.scheduler.tick();
  await s.scheduler.tick();
  assert.equal(s.scheduler.connection.ok, false, 'falhas consecutivas declaram indisponivel');
  assert.equal(s.store.get(task.id).status, 'pending');
  assert.equal(s.store.get(task.id).attempt, 0);
  assert.equal(s.adapter.created.length, 0);
  s.adapter.healthError = null;
  const running = await launch(s);
  assert.equal(running.id, task.id);
  assert.equal(s.scheduler.connection.ok, true);
});
test('cancelamento de pendente e imediato e ela nunca executa', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  s.scheduler.stopTask(task.id);
  assert.equal(s.store.get(task.id).status, 'cancelled');
  await s.scheduler.tick();
  assert.equal(s.adapter.created.length, 0);
  assert.throws(() => s.scheduler.stopTask(task.id), /encerrada/);
});

test('cancelamento de running so confirma quando inspect mostra sessao inativa', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  await launch(s);
  s.scheduler.stopTask(task.id);
  let current = s.store.get(task.id);
  assert.equal(current.status, 'running', 'pedido de cancelamento nao e confirmacao');
  assert.equal(current.stopRequested, 'cancelled');
  s.adapter.snapshotQueue = [
    snap({ active: true, tokens: 10 }),
    snap({ active: false, outcome: 'interrupted', tokens: 25, costUsd: 0.1, result: 'parcial' }),
  ];
  await s.scheduler.tick();
  current = s.store.get(task.id);
  assert.equal(current.status, 'running', 'sessao ainda ativa: continua aguardando');
  assert.equal(current.stopRequested, 'cancelled');
  assert.equal(s.adapter.interrupted.length, 1);
  await s.scheduler.tick();
  current = s.store.get(task.id);
  assert.equal(current.status, 'cancelled');
  assert.equal(current.stopRequested, null);
  assert.equal(current.tokens, 25);
  assert.equal(current.costUsd, 0.1);
  assert.equal(current.result, 'parcial');
  assert.equal(s.adapter.interrupted.length, 2);
  assert.ok(s.store.events().some(e => e.message.includes('confirmada')));
});

test('falha ao interromper mantem stopRequested e bloqueia a fila', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  const queued = addTask(s.store, { title: 'Aguardando' });
  s.store.update(task.id, { createdAt: 1_000 });
  s.store.update(queued.id, { createdAt: 2_000 });
  await launch(s);
  s.scheduler.stopTask(task.id);
  s.adapter.interruptError = new Error('interrupt falhou');
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'running');
  assert.equal(s.store.get(task.id).stopRequested, 'cancelled');
  assert.equal(s.scheduler.connection.ok, false);
  assert.equal(s.store.get(queued.id).status, 'pending');
  assert.equal(s.adapter.created.length, 1, 'nenhuma tarefa nova enquanto nao reconcilia');
  s.adapter.interruptError = null;
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted' });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'cancelled');
});

test('pauseAll suspende a fila e pausa a ativa so apos confirmacao; resume libera pendentes', async t => {
  const s = await setup(t);
  const active = addTask(s.store, { title: 'Ativa' });
  const queued = addTask(s.store, { title: 'Na fila' });
  s.store.update(active.id, { createdAt: 1_000 });
  s.store.update(queued.id, { createdAt: 2_000 });
  await launch(s);
  s.scheduler.pauseAll();
  assert.equal(s.store.paused, true);
  assert.equal(s.store.get(active.id).stopRequested, 'paused');
  assert.equal(s.store.get(active.id).status, 'running');
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted' });
  await s.scheduler.tick();
  assert.equal(s.store.get(active.id).status, 'paused');
  await s.scheduler.tick();
  assert.equal(s.store.get(queued.id).status, 'pending', 'fila suspensa nao lanca');
  assert.equal(s.adapter.created.length, 1);
  s.scheduler.resumeQueue();
  assert.equal(s.store.paused, false);
  const running = await launch(s);
  assert.equal(running.id, queued.id, 'a pausada nao volta sozinha; entra a pendente');
  assert.equal(s.store.get(active.id).status, 'paused');
});
test('limite de tokens: observa, pede parada e pausa apos confirmacao', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxTokens: 100 });
  await launch(s);
  s.adapter.snapshot = snap({ active: true, tokens: 99, activityKey: 't99' });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).stopRequested, null, 'abaixo do limite nao para');
  s.adapter.snapshot = snap({ active: true, tokens: 100, activityKey: 't100' });
  await s.scheduler.tick();
  let current = s.store.get(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.stopRequested, 'paused');
  assert.match(current.reason, /tokens/);
  assert.equal(current.tokens, 100);
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted', tokens: 100 });
  await s.scheduler.tick();
  current = s.store.get(task.id);
  assert.equal(current.status, 'paused');
  assert.equal(s.adapter.interrupted.length, 1);
});

test('limite de custo: observa, pede parada e pausa apos confirmacao', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxCostUsd: 0.5 });
  await launch(s);
  s.adapter.snapshot = snap({ active: true, costUsd: 0.49, activityKey: 'c49' });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).stopRequested, null);
  s.adapter.snapshot = snap({ active: true, costUsd: 0.5, activityKey: 'c50' });
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.stopRequested, 'paused');
  assert.match(current.reason, /custo/);
  assert.equal(current.costUsd, 0.5);
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted', costUsd: 0.5 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'paused');
});

test('limite de tempo de execucao: interrompe e pausa com o motivo do limite', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxRuntimeMinutes: 30, idleTimeoutMinutes: 60 });
  await launch(s);
  s.store.update(task.id, { startedAt: Date.now() - 31 * 60_000, lastActivityAt: Date.now() });
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted' });
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.status, 'paused');
  assert.match(current.reason, /tempo/);
  assert.equal(s.adapter.interrupted.length, 1);
  assert.equal(s.adapter.sent.length, 1);
});

test('limite de inatividade: sem atividade nova, interrompe e pausa', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxRuntimeMinutes: 120, idleTimeoutMinutes: 10 });
  await launch(s);
  s.store.update(task.id, { startedAt: Date.now() - 20 * 60_000, lastActivityAt: Date.now() - 11 * 60_000 });
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted' });
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.status, 'paused');
  assert.match(current.reason, /inatividade/);
  assert.equal(s.adapter.interrupted.length, 1);
});

test('atividade nova renova lastActivityAt e evita falso idle', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { idleTimeoutMinutes: 10 });
  await launch(s);
  const old = Date.now() - 9 * 60_000;
  s.store.update(task.id, { lastActivityAt: old, activityKey: 'velha' });
  s.adapter.snapshot = snap({ active: true, activityKey: 'nova' });
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.activityKey, 'nova');
  assert.ok((current.lastActivityAt ?? 0) > old);
  assert.equal(current.stopRequested, null);
});
test('retry bounded: nova tentativa com sessao nova ate o limite, depois recusa', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxAttempts: 2, autonomy: 'supervised' });
  const firstRun = await launch(s);
  s.adapter.snapshot = snap({ active: false, outcome: 'failed', result: 'erro 1', tokens: 77, costUsd: 0.2 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'failed');
  assert.match(s.store.get(task.id).reason, /failed/);
  s.scheduler.retry(task.id);
  let current = s.store.get(task.id);
  assert.equal(current.status, 'pending');
  assert.equal(current.sessionId, null);
  assert.equal(current.promptId, null);
  assert.equal(current.dispatch, 'prepared');
  assert.equal(current.attempt, 1, 'attempt so incrementa no lancamento');
  assert.equal(current.tokens, 0);
  assert.equal(current.costUsd, 0);
  assert.equal(current.result, '');
  const archived = s.store.db.prepare('SELECT data FROM attempts WHERE task_id = ? AND attempt = 1').get(task.id) as { data: string } | undefined;
  assert.ok(archived, 'tentativa anterior arquivada');
  assert.equal(JSON.parse(archived.data).sessionId, firstRun.sessionId);
  const secondRun = await launch(s);
  assert.equal(secondRun.attempt, 2);
  assert.notEqual(secondRun.sessionId, firstRun.sessionId);
  assert.notEqual(secondRun.promptId, firstRun.promptId);
  s.adapter.snapshot = snap({ active: false, outcome: 'failed', result: 'erro 2' });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'failed');
  assert.throws(() => s.scheduler.retry(task.id), /tentativas/);
  assert.equal(s.adapter.created.length, 2, 'retry nao passa do maxAttempts');
  assert.equal(s.adapter.sent.length, 2);
});

test('retry recusado fora de failed/paused, com parada pendente ou em outro modo', async t => {
  const s = await setup(t);
  const pending = addTask(s.store);
  assert.throws(() => s.scheduler.retry(pending.id), /encerramento/);
  const running = await launch(s);
  assert.throws(() => s.scheduler.retry(running.id), /encerramento/);
  s.scheduler.stopTask(running.id, 'paused');
  assert.throws(() => s.scheduler.retry(running.id), /encerramento/, 'stopRequested pendente bloqueia retry');
  const otherMode = addTask(s.store, { title: 'Demo' }, 'demo');
  s.store.update(otherMode.id, { status: 'failed', attempt: 1 });
  assert.throws(() => s.scheduler.retry(otherMode.id), /outro modo/);
});

test('sessao aguardando intervencao: sinaliza uma vez e segue running', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { autonomy: 'supervised' });
  await launch(s);
  s.adapter.snapshot = snap({ active: true, awaitingInput: true, activityKey: 'wait-1' });
  await s.scheduler.tick();
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.status, 'running');
  assert.match(current.reason, /Aguardando/);
  const warnings = s.store.events().filter(e => e.message.includes('interven'));
  assert.equal(warnings.length, 1, 'aviso nao se repete a cada tick');
});

test('validacao aprovada conclui; validacao reprovada falha com a saida salva', async t => {
  const okSetup = await setup(t);
  const okTask = addTask(okSetup.store, { workspace: 'proj', validationCommand: 'node -e ' + Q + 'console.log(12345)' + Q });
  await launch(okSetup);
  await completeActive(okSetup, 'resultado ok');
  await waitFor('validacao aprovada', () => okSetup.store.get(okTask.id).status === 'completed');
  assert.match(okSetup.store.get(okTask.id).validationOutput, /12345/);
  assert.match(okSetup.store.get(okTask.id).reason, /aprovada/);
  const badSetup = await setup(t);
  const badTask = addTask(badSetup.store, { autonomy: 'supervised', workspace: join(badSetup.root, 'proj'), validationCommand: 'node -e ' + Q + 'process.exit(3)' + Q });
  await launch(badSetup);
  await completeActive(badSetup, 'resultado ruim');
  await waitFor('validacao reprovada', () => badSetup.store.get(badTask.id).status === 'failed');
  assert.match(badSetup.store.get(badTask.id).validationOutput, /3/);
  assert.match(badSetup.store.get(badTask.id).reason, /falhou/);
});

test('cancelamento durante a validacao aborta o comando e confirma cancelled', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { workspace: join(s.root, 'proj'), validationCommand: 'node -e ' + Q + 'setTimeout(() => {}, 10000)' + Q, maxRuntimeMinutes: 30 });
  await launch(s);
  await completeActive(s);
  await waitFor('entrando em validating', () => s.store.get(task.id).status === 'validating');
  s.scheduler.stopTask(task.id);
  assert.equal(s.store.get(task.id).status, 'validating');
  assert.equal(s.store.get(task.id).stopRequested, 'cancelled');
  await waitFor('cancelamento confirmado', () => s.store.get(task.id).status === 'cancelled', 8_000);
  assert.equal(s.store.get(task.id).stopRequested, null);
  assert.match(s.store.get(task.id).validationOutput, /interrompido/);
});

test('stopTask enquanto inspect esta suspenso: conclusao/validacao nao sobrescreve o cancelamento', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { workspace: join(s.root, 'proj'), validationCommand: 'node -e ' + Q + 'console.log(999)' + Q });
  await launch(s);
  // Snapshot que, sem o cancelamento, concluiria e dispararia a validacao.
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'nao deve concluir', activityKey: 'suspenso' });
  let releaseInspect!: () => void;
  s.adapter.inspectGate = new Promise<void>(resolve => { releaseInspect = resolve; });
  const ticking = s.scheduler.tick();
  await waitFor('inspect suspenso', () => s.adapter.inspected.length === 1);
  s.scheduler.stopTask(task.id);
  assert.equal(s.store.get(task.id).status, 'running');
  assert.equal(s.store.get(task.id).stopRequested, 'cancelled');
  s.adapter.inspectGate = null;
  releaseInspect();
  await ticking;
  let current = s.store.get(task.id);
  assert.equal(current.status, 'running', 'snapshot de sucesso nao conclui apos cancelamento');
  assert.equal(current.stopRequested, 'cancelled', 'cancelamento preservado apos o snapshot');
  assert.match(current.reason, /Interrupção solicitada/, 'motivo preservado apos o snapshot');
  assert.equal(current.validationOutput, '', 'validacao nao foi executada');
  assert.ok(!s.store.events().some(e => e.message.includes('Executando o comando')), 'comando de validacao nunca iniciou');
  // Proximo tick confirma a interrupcao normalmente.
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted', result: 'parcial' });
  await s.scheduler.tick();
  current = s.store.get(task.id);
  assert.equal(current.status, 'cancelled');
  assert.equal(current.reason, 'Cancelada pelo usuário.');
  assert.equal(current.stopRequested, null);
  assert.equal(current.validationOutput, '');
  assert.equal(s.adapter.interrupted.length, 1);
});

test('modo demo nao executa comando de validacao', async t => {
  const s = await setup(t, { mode: 'demo' });
  const task = addTask(s.store, { validationCommand: 'node -e ' + Q + 'process.exit(3)' + Q }, 'demo');
  await launch(s);
  await completeActive(s, 'simulado');
  const current = s.store.get(task.id);
  assert.equal(current.status, 'completed');
  assert.equal(current.validationOutput, '');
  assert.match(current.reason, /conclu/);
});

test('workspace fora da raiz ou inexistente: falha sem chamar create/send', async t => {
  const s = await setup(t);
  const escaping = addTask(s.store, { workspace: '..' });
  await s.scheduler.tick();
  assert.equal(s.store.get(escaping.id).status, 'failed');
  assert.match(s.store.get(escaping.id).reason, /Workspace/);
  assert.equal(s.adapter.created.length, 0);
  assert.equal(s.adapter.sent.length, 0);
  const missing = addTask(s.store, { workspace: 'nao-existe' });
  await s.scheduler.tick();
  assert.equal(s.store.get(missing.id).status, 'failed');
  assert.equal(s.adapter.created.length, 0);
});

test('sessao ativa de outro modo bloqueia a fila sem inspecionar nem lancar', async t => {
  const s = await setup(t, { mode: 'opencode' });
  const foreign = addTask(s.store, { title: 'Demo ativa' }, 'demo');
  s.store.update(foreign.id, { status: 'running', attempt: 1, dispatch: 'sent', sessionId: 'ses_demo', promptId: 'msg_demo', startedAt: Date.now(), lastActivityAt: Date.now() });
  const queued = addTask(s.store, { title: 'OpenCode na fila' });
  await s.scheduler.tick();
  assert.equal(s.scheduler.connection.ok, false);
  assert.match(s.scheduler.connection.message, /demo/);
  assert.equal(s.adapter.inspected.length, 0);
  assert.equal(s.adapter.created.length, 0);
  assert.equal(s.store.get(queued.id).status, 'pending');
});

test('inspect falhando preserva a sessao e nao conclui nem reenvia', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  const launched = await launch(s);
  s.adapter.inspectError = new Error('conexao caiu');
  await s.scheduler.tick();
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.sessionId, launched.sessionId);
  assert.equal(current.stopRequested, null);
  assert.equal(s.scheduler.connection.ok, false);
  assert.equal(s.adapter.sent.length, 1);
  const errors = s.store.events().filter(e => e.level === 'error');
  assert.equal(errors.length, 0, 'falha de leitura nao e erro fatal');
  const warnings = () => s.store.events().filter(e => e.level === 'warning' && /sess|OpenCode/i.test(e.message));
  assert.equal(warnings().length, 1, 'avisa uma vez sobre a leitura atrasada');
  await s.scheduler.tick();
  assert.equal(warnings().length, 2, 'instabilidade declarada sem inundar a auditoria');
  await s.scheduler.tick();
  assert.equal(warnings().length, 2, 'falhas seguintes nao adicionam eventos');
  s.adapter.inspectError = null;
  await completeActive(s, 'voltou e concluiu');
  assert.equal(s.store.get(task.id).status, 'completed');
});

