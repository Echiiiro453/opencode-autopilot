import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OpenCodeAdapter, type Adapter, type SessionSnapshot } from '../server/adapter';
import type { OpenCodeOptions } from '../shared/types';
import { ConfigurationError } from '../server/errors';
import { Scheduler } from '../server/scheduler';
import { Store } from '../server/store';
import type { Task } from '../shared/types';

class FakeAdapter implements Adapter {
  created: Task[] = [];
  interrupted: Task[] = [];
  createError: Error | null = null;
  snapshot: SessionSnapshot = { active: true, received: true, tokens: 0, costUsd: 0, activityKey: 'a1', result: '', awaitingInput: false };
  async health(): Promise<string> { return 'fake ok'; }
  async create(task: Task): Promise<void> { this.created.push({ ...task }); if (this.createError) throw this.createError; }
  async send(): Promise<void> {}
  async inspect(): Promise<SessionSnapshot> { return this.snapshot; }
  async interrupt(task: Task): Promise<void> { this.interrupted.push({ ...task }); }
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'autopilot-regressions-scheduler-'));
  await mkdir(join(root, 'proj'));
  const store = new Store(':memory:');
  const adapter = new FakeAdapter();
  const scheduler = new Scheduler(store, adapter, 'opencode', root);
  t.after(async () => { try { store.close(); } catch { /* fechado */ } await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return { root, store, adapter, scheduler };
}

function addTask(store: Store, patch: Record<string, unknown> = {}): Task {
  return store.create({ title: 'Tarefa', objective: 'Objetivo longo o bastante.', workspace: 'proj', priority: 0, maxAttempts: 2, maxRuntimeMinutes: 30, idleTimeoutMinutes: 10, maxTokens: 100000, maxCostUsd: 2, validationCommand: '', ...patch } as never, 'opencode');
}

test('shutdown normal pausa so a ativa, sem persistir pausa global da fila', async t => {
  const s = await setup(t);
  const active = addTask(s.store, { title: 'Ativa' });
  const queued = addTask(s.store, { title: 'Na fila' });
  s.store.update(active.id, { createdAt: 1000 });
  s.store.update(queued.id, { createdAt: 2000 });
  await s.scheduler.tick();
  assert.equal(s.store.get(active.id).status, 'running');
  await s.scheduler.shutdown();
  assert.equal(s.store.paused, false, 'restart nao deve encontrar fila pausada pelo shutdown');
  assert.equal(s.store.get(active.id).stopRequested, 'paused');
  assert.equal(s.store.get(queued.id).status, 'pending');
  assert.equal(s.adapter.interrupted.length, 1);
});

test('aguardando autorizacao nao conta como inatividade', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { idleTimeoutMinutes: 1 });
  await s.scheduler.tick();
  const old = Date.now() - 10 * 60_000;
  s.store.update(task.id, { lastActivityAt: old, activityKey: 'a1', reason: 'Aguardando autorização ou resposta no OpenCode.' });
  s.adapter.snapshot = { active: true, received: true, tokens: 0, costUsd: 0, activityKey: 'a1', result: '', awaitingInput: true };
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.stopRequested, null);
  assert.match(current.reason, /Aguardando autorização/);
  assert.ok((current.lastActivityAt ?? 0) > old, 'relogio de inatividade renovado');
  // Segunda leitura ja com reason de espera e relogio velho tambem nao interrompe no inicio do follow.
  s.store.update(task.id, { lastActivityAt: old });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).stopRequested, null);
});

test('modelo/agente desconhecido falha com motivo especifico, sem entrega nao confirmada', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { model: 'provider/modelo-inexistente' });
  s.adapter.createError = new ConfigurationError('Modelo não encontrado no catálogo: provider/modelo-inexistente.');
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.status, 'failed');
  assert.equal(current.stopRequested, null);
  assert.match(current.reason, /Modelo não encontrado/);
  assert.doesNotMatch(current.reason, /Entrega não confirmada/);
});

test('catalogo em aquecimento: modelo ausente na primeira leitura e aceito apos nova consulta', async t => {
  // Workspace recem-criado pode responder model.list com catalogo incompleto;
  // validateSelection precisa repetir a leitura antes de falhar.
  const adapter = Object.create(OpenCodeAdapter.prototype) as OpenCodeAdapter;
  const catalog: OpenCodeOptions = {
    models: [{ id: 'zcode-proxy/glm-5.4', name: 'GLM-5.4', provider: 'zcode-proxy' }],
    agents: [], subagents: [], defaultModel: 'zcode-proxy/glm-5.4',
  };
  let reads = 0;
  (adapter as unknown as { options: (root: string) => Promise<OpenCodeOptions | null> }).options = async () => {
    reads += 1;
    return reads === 1 ? { ...catalog, models: [] } : catalog;
  };
  await adapter.validateSelection({ model: 'zcode-proxy/glm-5.4' }, 'E:/qualquer/projeto');
  assert.equal(reads, 2, 'segunda leitura do catalogo feita antes de aceitar');
});

test('modelo realmente ausente segue falhando mesmo apos nova leitura do catalogo', async t => {
  const adapter = Object.create(OpenCodeAdapter.prototype) as OpenCodeAdapter;
  let reads = 0;
  (adapter as unknown as { options: (root: string) => Promise<OpenCodeOptions | null> }).options = async () => {
    reads += 1;
    return { models: [], agents: [], subagents: [], defaultModel: null };
  };
  await assert.rejects(
    () => adapter.validateSelection({ model: 'provider/modelo-inexistente' }, 'E:/qualquer/projeto'),
    /Modelo não disponível no OpenCode: provider\/modelo-inexistente/,
  );
  assert.equal(reads, 2, 'uma repeticao antes de falhar');
});

test('catalogo inacessivel nao bloqueia enfileiramento e agente ausente segue falhando', async t => {
  const adapter = Object.create(OpenCodeAdapter.prototype) as OpenCodeAdapter;
  (adapter as unknown as { options: (root: string) => Promise<OpenCodeOptions | null> }).options = async () => null;
  await adapter.validateSelection({ model: 'zcode-proxy/glm-5.4' }, 'E:/qualquer/projeto');
  (adapter as unknown as { options: (root: string) => Promise<OpenCodeOptions | null> }).options = async () => ({
    models: [{ id: 'p/m', name: 'M', provider: 'p' }], agents: [], subagents: [], defaultModel: null,
  });
  await assert.rejects(
    () => adapter.validateSelection({ model: 'p/m', agent: 'agente-inexistente' }, 'E:/qualquer/projeto'),
    /Agente não disponível no OpenCode: agente-inexistente/,
  );
});
