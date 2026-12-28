import { classifyLimit, currentLimit, cycleId, terminalTurn, waitPlan } from '../server/provider-limit';
import { publicActivity } from '../server/public-activity';
import { ProviderWait, TaskActivity } from '../src/task-activity';
import type { SessionMessageInfo } from '@opencode/client';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { initialPrompt, type Adapter, type AutoResolveResult, type SessionSnapshot } from '../server/adapter';
import { Scheduler } from '../server/scheduler';
import { normalizeRuntime, runtimeRevision } from '../server/runtime-policy';
import { buildVerifierPrompt, verifierEvidence } from '../server/verifier';
import { hashText } from '../server/resume-plan';
import { telegramTaskAlerts, taskStatusObserver } from '../server/telegram';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReviewButton } from '../src/runtime-policy-ui';
import { createApp } from '../server/app';
import { Store, type NewTask } from '../server/store';
import { autonomousFormAnswer, completionSignal, emptySessionDetail } from '../server/opencode-public';
import { discoverValidationCommand } from '../server/validation-discovery';
import type { Task } from '../shared/types';
const Q = String.fromCharCode(34);
function snap(patch: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return { active: true, received: true, tokens: 0, costUsd: 0, activityKey: 'a1', result: '', awaitingInput: false, ...patch };
}
class FakeAdapter implements Adapter {
  async validateSelection() {}
  created: Task[] = [];
  readOnly = new Set<string>();
  prompts = new Map<string, string>();
  sent: Array<{ sessionId: string; promptId: string; text: string }> = [];
  snapshots = new Map<string, Partial<SessionSnapshot>>();
  interrupted: string[] = [];
  verifierReply?: (task: Task) => Partial<SessionSnapshot>;
  onPoll?: (task: Task) => Promise<void>;
  continued: Array<{ task: Task; text: string }> = [];
  autoResolved = 0;
  snapshot: SessionSnapshot = snap();
  async health() { return 'fake ok'; }
  async create(task: Task, options?: { readOnly: boolean }) {
    this.created.push({ ...task });
    if (options?.readOnly) this.readOnly.add(task.sessionId!);
  }
  async send(_task: Task) {}
  async sessionDetail() {
    return { ...emptySessionDetail(), diffs: [{ file: "a.ts", patch: "+feito", status: "added" as const, additions: 1, deletions: 0 }] };
  }
  async sendText(task: Task, text: string) {
    this.prompts.set(task.promptId!, text);
    this.sent.push({ sessionId: task.sessionId!, promptId: task.promptId!, text });
    if (this.verifierReply) {
      const reply = this.verifierReply(task);
      const id = text.match(/--- \*?([a-f0-9]{64}) \d+-\d+ resultado-execucao\.txt/)?.[1];
      if (id && reply.latestResult) reply.latestResult = reply.latestResult.replace("RESULT_PAGE_ID", id);
      this.snapshots.set(task.sessionId!, reply);
    }
  }
  async interrupt(task: Task) { this.interrupted.push(task.sessionId!); }
  async inspect(task: Task) {
    if (this.onPoll) await this.onPoll(task);
    return { ...this.snapshot, ...this.snapshots.get(task.sessionId!) };
  }
  async continue(task: Task, text: string) { this.continued.push({ task: { ...task }, text }); }
  async autoResolveInput(_task: Task): Promise<AutoResolveResult> {
    this.autoResolved += 1;
    return { permissionsApproved: 1, formsAnswered: 1, formsCancelled: 0, actions: ['bash'] };
  }
}
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'autopilot-autonomy-test-'));
  await mkdir(join(root, 'proj'));
  const store = new Store(':memory:');
  const adapter = new FakeAdapter();
  const scheduler = new Scheduler(store, adapter, 'opencode', root);
  t.after(async () => { try { store.close(); } catch { /* ok */ } await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return { root, store, adapter, scheduler };
}
type Setup = Awaited<ReturnType<typeof setup>>;
function addTask(store: Store, patch: Partial<NewTask> = {}): Task {
  return store.create({ title: 'Tarefa', objective: 'Objetivo suficientemente longo para o teste.', workspace: 'proj', priority: 0, maxAttempts: 3, maxRuntimeMinutes: 30, idleTimeoutMinutes: 10, maxTokens: 100_000, maxCostUsd: 2, validationCommand: '', ...patch }, 'opencode');
}
async function waitFor(label: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('timeout esperando: ' + label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function launch(s: Setup): Promise<Task> {
  await s.scheduler.tick();
  const running = s.store.list().find(task => task.status === 'running');
  assert.ok(running, 'esperava tarefa running');
  return running;
}
test('seleção sem troca ao vivo preserva sessão e consumo e respeita o ciclo em andamento', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { model: 'p/antigo' });
  const { sessionId } = await launch(s);
  s.store.update(task.id, { tokens: 123 });
  const updated = await s.scheduler.updateSelection(task.id, { model: 'p/novo' });
  assert.equal(updated.model, 'p/novo');
  assert.equal(updated.sessionId, sessionId);
  assert.equal(updated.tokens, 123);
  assert.ok(s.store.events().some(e => e.taskId === task.id && e.message.includes('p/antigo → p/novo')));
  const cycle = s.scheduler.tick();
  await assert.rejects(s.scheduler.updateSelection(task.id, { model: 'p/outro' }), { status: 409, message: /executando um ciclo/ });
  await cycle;
  assert.equal(s.store.get(task.id).model, 'p/novo');
});

test('seleção bloqueia o lançamento durante a validação e detecta cancelamento concorrente', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  s.adapter.validateSelection = async () => {
    await s.scheduler.tick();
    assert.equal(s.adapter.created.length, 0);
    s.store.update(task.id, { status: 'cancelled' });
  };
  await assert.rejects(s.scheduler.updateSelection(task.id, { model: 'p/novo' }), { status: 409 });
  assert.equal(s.store.get(task.id).model, undefined);
});

test('autonomia total: permissao/formulario resolvidos sem o usuario', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  await launch(s);
  s.adapter.snapshot = snap({ active: true, awaitingInput: true, activityKey: 'wait-1' });
  await s.scheduler.tick();
  assert.equal(s.adapter.autoResolved, 1);
  assert.equal(s.store.get(task.id).status, 'running');
  assert.ok(s.store.events().some(e => e.message.includes('Autonomia total: 1')));
});
test('autonomia total: falha de sessao vira retry automatico com backoff', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  await launch(s);
  s.adapter.snapshot = snap({ active: false, outcome: 'failed', result: 'parcial', tokens: 500, costUsd: 0.1 });
  await s.scheduler.tick();
  const current = s.store.get(task.id);
  assert.equal(current.status, 'pending');
  assert.ok((current.nextAttemptAt ?? 0) > Date.now(), 'backoff agendado');
  assert.equal(current.spentTokens, 500, 'orcamento acumula entre tentativas');
  assert.match(current.retryContext ?? '', /parcial/);
  s.store.update(task.id, { nextAttemptAt: null });
  s.adapter.snapshot = snap();
  const second = await launch(s);
  assert.equal(second.attempt, 2);
  assert.equal(s.adapter.created.length, 2);
});
test('autonomia total: validacao reprovada vira reparo e depois conclui', async t => {
  const s = await setup(t);
  const script = "const fs=require('fs');if(fs.existsSync('marker')){process.exit(0)}fs.writeFileSync('marker','1');process.exit(3)";
  const task = addTask(s.store, { workspace: join(s.root, 'proj'), validationCommand: 'node -e ' + Q + script + Q });
  await launch(s);
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'feito\nAUTOPILOT_DONE', activityKey: 'done-1' });
  await s.scheduler.tick();
  await waitFor('reparo enviado', () => s.adapter.continued.length === 1);
  assert.match(s.adapter.continued[0]!.text, /validação determinística falhou/i);
  assert.equal(s.store.get(task.id).status, 'running');
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'corrigido\nAUTOPILOT_DONE', activityKey: 'done-2' });
  await s.scheduler.tick();
  await waitFor('validacao aprovada apos reparo', () => s.store.get(task.id).status === 'completed');
  assert.equal(s.store.get(task.id).cycles, 1);
});
test('autonomia total: AUTOPILOT_CONTINUE continua, ciclos limitados', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxAttempts: 1 });
  await launch(s);
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'falta metade\nAUTOPILOT_CONTINUE', activityKey: 'c1' });
  await s.scheduler.tick();
  assert.equal(s.adapter.continued.length, 1);
  assert.equal(s.store.get(task.id).status, 'running');
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'ainda falta\nAUTOPILOT_CONTINUE', activityKey: 'c2' });
  await s.scheduler.tick();
  assert.equal(s.adapter.continued.length, 1, 'sem loop infinito');
  assert.equal(s.store.get(task.id).status, 'paused');
  assert.match(s.store.get(task.id).reason, /Limite de ciclos/);
});
test('autonomia total: inatividade vira empurrao, nao pausa', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { idleTimeoutMinutes: 1 });
  await launch(s);
  s.store.update(task.id, { lastActivityAt: Date.now() - 5 * 60_000 });
  s.adapter.snapshot = snap({ active: true, activityKey: 'a1' });
  await s.scheduler.tick();
  assert.equal(s.adapter.continued.length, 1);
  assert.match(s.adapter.continued[0]!.text, /inativo/i);
  assert.equal(s.store.get(task.id).status, 'running');
  assert.equal(s.store.get(task.id).stopRequested, null);
});
test('longa duracao: continua por horas sem teto de tokens, mas respeita tempo e custo', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxTokens: 0, maxRuntimeMinutes: 480, maxCycles: 100 });
  await launch(s);
  s.store.update(task.id, { startedAt: Date.now() - 6 * 60 * 60_000 });
  s.adapter.snapshot = snap({ tokens: 12_000_000, costUsd: 1 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).stopRequested, null);
  assert.equal(s.store.get(task.id).status, 'running');
  s.adapter.snapshot = snap({ tokens: 13_000_000, costUsd: 2 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).stopRequested, 'paused');
  assert.match(s.store.get(task.id).reason, /custo/);
  s.store.update(task.id, { stopRequested: null, costUsd: 0, startedAt: Date.now() - 9 * 60 * 60_000 });
  s.adapter.snapshot = snap({ active: false });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'paused');
  assert.match(s.store.get(task.id).reason, /tempo/);
});
test('todos os limites zero: ilimitado sem perder contagem, retry automatico e cancelamento', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxAttempts: 0, maxCycles: 0, maxRuntimeMinutes: 0, idleTimeoutMinutes: 0, maxTokens: 0, maxCostUsd: 0 });
  await launch(s);
  s.store.update(task.id, { attempt: 100, cycles: 1000, startedAt: Date.now() - 7 * 24 * 60 * 60_000, lastActivityAt: Date.now() - 24 * 60 * 60_000 });
  s.adapter.snapshot = snap({ tokens: 20_000_000, costUsd: 1500 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).stopRequested, null);
  assert.equal(s.adapter.continued.length, 0, 'inatividade zero nao dispara nudge');
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'AUTOPILOT_CONTINUE', tokens: 20_000_000, costUsd: 1500 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).cycles, 1001);
  s.adapter.snapshot = snap({ active: false, outcome: 'failed', tokens: 20_000_000, costUsd: 1500 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'pending');
  assert.equal(s.store.get(task.id).spentCostUsd, 1500);
  s.store.update(task.id, { nextAttemptAt: null });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).attempt, 101);
  s.scheduler.stopTask(task.id);
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'cancelled');
});
test('editar limites ativos preserva sessao/consumo e reduzir limite aplica no proximo tick', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  const running = await launch(s);
  s.store.update(task.id, { tokens: 200, spentTokens: 300, costUsd: 1, spentCostUsd: 0.5 });
  s.scheduler.updateLimits(task.id, { maxTokens: 0, maxCostUsd: 0, maxCycles: 0, maxAttempts: 0 });
  const edited = s.store.get(task.id);
  assert.equal(edited.sessionId, running.sessionId);
  assert.equal(edited.tokens, 200);
  assert.equal(edited.spentTokens, 300);
  assert.equal(edited.costUsd, 1);
  assert.equal(edited.spentCostUsd, 0.5);
  assert.equal(edited.startedAt, running.startedAt);
  assert.equal(s.adapter.continued.length, 0);
  s.scheduler.updateLimits(task.id, { maxTokens: 400 });
  s.adapter.snapshot = snap({ active: false, tokens: 200, costUsd: 1 });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'paused');
  assert.match(s.store.get(task.id).reason, /tokens/);
  s.scheduler.updateLimits(task.id, { maxTokens: 0, maxRuntimeMinutes: 0, idleTimeoutMinutes: 0 });
  await s.scheduler.resumeTask(task.id);
  assert.equal(s.store.get(task.id).status, 'running');
  assert.equal(s.store.get(task.id).maxRuntimeMinutes, 0, 'retomar preserva limite zero editado');
  assert.equal(s.store.get(task.id).maxCycles, 0);
  assert.equal(s.store.get(task.id).spentCostUsd, 0.5);
});
test('editar tempo para zero durante validacao remove o timeout antigo', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxRuntimeMinutes: 1, validationCommand: 'node -e "setTimeout(()=>process.exit(0),600)"' });
  await launch(s);
  s.store.update(task.id, { startedAt: Date.now() - 59_700 });
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'AUTOPILOT_DONE' });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'validating');
  s.scheduler.updateLimits(task.id, { maxRuntimeMinutes: 0 });
  await waitFor('validacao sem timeout', () => s.store.get(task.id).status === 'completed');
  assert.equal(s.store.get(task.id).stopRequested, null);
});
test('ciclos independentes das tentativas permitem continuacoes longas', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxAttempts: 1, maxCycles: 100 });
  await launch(s);
  s.store.update(task.id, { cycles: 12 });
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'AUTOPILOT_CONTINUE' });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).cycles, 13);
  assert.equal(s.store.get(task.id).attempt, 1);
  assert.equal(s.adapter.continued.length, 1);
});
test('retomar por 8h preserva sessao, consumo e limite de custo mesmo sem tentativas restantes', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxAttempts: 1, maxCostUsd: 10 });
  const running = await launch(s);
  s.store.update(task.id, { status: 'paused', tokens: 1_060_699, costUsd: 2, spentTokens: 200, spentCostUsd: 1, cycles: 4 });
  s.adapter.snapshot = snap({ active: false, outcome: 'interrupted', tokens: 1_060_699, costUsd: 2 });
  const before = Date.now();
  await s.scheduler.resumeLongRunning(task.id);
  const resumed = s.store.get(task.id);
  assert.equal(resumed.sessionId, running.sessionId);
  assert.equal(resumed.attempt, 1);
  assert.equal(resumed.tokens, 1_060_699);
  assert.equal(resumed.spentTokens, 200);
  assert.equal(resumed.costUsd, 2);
  assert.equal(resumed.spentCostUsd, 1);
  assert.equal(resumed.maxCostUsd, 10);
  assert.equal(resumed.maxTokens, 0);
  assert.equal(resumed.maxRuntimeMinutes, 480);
  assert.equal(resumed.maxCycles, 104);
  assert.equal(resumed.cycles, 5);
  assert.ok(resumed.startedAt! >= before);
  assert.equal(resumed.status, 'running');
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.continued.length, 1);
  await assert.rejects(s.scheduler.resumeLongRunning(task.id), /sessão pausada/);
});
test('retomada recusa custo esgotado, fila pausada e sessao ausente', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  await launch(s);
  s.store.update(task.id, { status: 'paused', costUsd: 2 });
  s.adapter.snapshot = snap({ active: false });
  await assert.rejects(s.scheduler.resumeLongRunning(task.id), /limite de custo/);
  s.store.update(task.id, { costUsd: 0 });
  s.store.paused = true;
  await assert.rejects(s.scheduler.resumeLongRunning(task.id), /Libere a fila/);
  s.store.paused = false;
  s.adapter.snapshot = snap({ active: false, received: false });
  await assert.rejects(s.scheduler.resumeLongRunning(task.id), /não foi encontrada/);
  assert.equal(s.adapter.continued.length, 0);
});
test('cancelamento durante retomada impede envio e ticks nao abrem outra sessao', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  await launch(s);
  s.store.update(task.id, { status: 'paused' });
  addTask(s.store);
  let release!: (value: SessionSnapshot) => void;
  let entered!: () => void;
  const inspecting = new Promise<void>(resolve => { entered = resolve; });
  s.adapter.inspect = async () => {
    entered();
    return new Promise<SessionSnapshot>(resolve => { release = resolve; });
  };
  const resuming = s.scheduler.resumeLongRunning(task.id);
  const rejection = assert.rejects(resuming, /mudou durante/);
  await inspecting;
  await s.scheduler.tick();
  await assert.rejects(s.scheduler.resumeLongRunning(task.id), /sincronização/);
  s.scheduler.stopTask(task.id);
  release(snap({ active: false }));
  await rejection;
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.continued.length, 0);
  assert.equal(s.store.get(task.id).status, 'cancelled');
});
test('validacao aprovada com CONTINUE e ciclos esgotados nao conclui tarefa incompleta', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxCycles: 1, validationCommand: 'node -e "process.exit(0)"' });
  await launch(s);
  s.store.update(task.id, { cycles: 1 });
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'AUTOPILOT_CONTINUE' });
  await s.scheduler.tick();
  await waitFor('pausa por ciclos', () => s.store.get(task.id).status === 'paused');
  assert.match(s.store.get(task.id).reason, /Limite de ciclos/);
  assert.equal(s.adapter.continued.length, 0);
});
test('etapas encadeadas: executa 1, 2, 3 e entrega o resultado anterior com o novo .md', async t => {
  const s = await setup(t);
  const first = addTask(s.store, { title: 'Primeira etapa', priority: 0 });
  const second = addTask(s.store, { title: 'Segunda etapa', priority: 10, dependsOnTaskId: first.id,
    instructionsMarkdown: '# Segunda instrução\nAdicionar os testes de integração.', instructionsFileName: 'segunda.md' });
  const third = addTask(s.store, { title: 'Terceira etapa', priority: 10, dependsOnTaskId: second.id });
  assert.equal((await launch(s)).id, first.id, 'dependencia vence prioridade');
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'Primeiro resultado público\nAUTOPILOT_DONE' });
  await s.scheduler.tick();
  assert.equal(s.store.get(first.id).status, 'completed');
  assert.equal((await launch(s)).id, second.id);
  const secondPrompt = initialPrompt(s.adapter.created[1]);
  assert.match(secondPrompt, /Primeiro resultado público/);
  assert.match(secondPrompt, /Adicionar os testes de integração/);
  assert.equal(s.store.get(third.id).status, 'pending');
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'Segundo resultado público\nAUTOPILOT_DONE' });
  await s.scheduler.tick();
  assert.equal((await launch(s)).id, third.id);
  assert.match(initialPrompt(s.adapter.created[2]), /Segundo resultado público/);
});

test('instrucoes adicionais executam em ordem na mesma tarefa e sessao apos a etapa atual', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxCycles: 0, maxTokens: 0, maxCostUsd: 0 });
  const original = await launch(s);
  s.scheduler.addInstructions(task.id, '# Segunda etapa\nImplementar a próxima funcionalidade.', 'segunda.md');
  s.scheduler.addInstructions(task.id, 'Terceira etapa: adicionar os testes de integração.');
  assert.equal(s.store.list().length, 1);
  await s.scheduler.tick();
  assert.equal(s.adapter.continued.length, 0, 'nao interrompe etapa atual');
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', activityKey: 'base-done', result: 'Base pronta\nAUTOPILOT_DONE', tokens: 200, costUsd: 0.1 });
  await s.scheduler.tick();
  await s.scheduler.tick(); // prepares next batch
  await s.scheduler.tick(); // delivers persisted prompt
  let current = s.store.get(task.id);
  assert.equal(current.sessionId, original.sessionId);
  assert.equal(current.attempt, original.attempt);
  assert.equal(current.tokens, 200);
  assert.equal(current.costUsd, 0.1);
  assert.equal(current.initialResult, 'Base pronta\nAUTOPILOT_DONE');
  assert.deepEqual(current.instructionsQueue?.map(item => item.status), ['running', 'pending']);
  assert.match(s.adapter.continued[0].text, /próxima funcionalidade/);
  await s.scheduler.tick(); // stale original completion must not complete batch two
  assert.equal(s.store.get(task.id).instructionsQueue?.[0].status, 'running');
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', activityKey: 'second-done', result: 'Segunda pronta\nAUTOPILOT_DONE', tokens: 400, costUsd: 0.2 });
  await s.scheduler.tick();
  await s.scheduler.tick();
  await s.scheduler.tick();
  assert.match(s.adapter.continued[1].text, /testes de integração/);
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', activityKey: 'third-done', result: 'Tudo pronto\nAUTOPILOT_DONE', tokens: 600, costUsd: 0.3 });
  await s.scheduler.tick();
  current = s.store.get(task.id);
  assert.equal(current.status, 'completed');
  assert.deepEqual(current.instructionsQueue?.map(item => item.status), ['completed', 'completed']);
  assert.match(current.instructionsQueue![0].result!, /Segunda pronta/);
  assert.equal(current.sessionId, original.sessionId);
  assert.equal(current.tokens, 600);
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.store.list().length, 1);
});

test('adicionar instrucoes depois de concluida respeita pausa global e orcamento compartilhado', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { maxTokens: 100 });
  const running = await launch(s);
  s.store.update(task.id, { status: 'completed', result: 'Base concluída', tokens: 150 });
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', tokens: 150 });
  s.scheduler.addInstructions(task.id, 'Executar uma segunda etapa no mesmo projeto.');
  s.store.paused = true;
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).instructionsQueue?.[0].status, 'pending');
  s.store.paused = false;
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'paused');
  assert.match(s.store.get(task.id).reason, /tokens/);
  s.scheduler.updateLimits(task.id, { maxTokens: 0 });
  await s.scheduler.resumeTask(task.id);
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).sessionId, running.sessionId);
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.continued.length, 1);
  assert.match(s.adapter.continued[0].text, /segunda etapa/);
});

test('fila de instrucoes e prompt preparado sobrevivem a restart sem recriar sessao', async t => {
  const s = await setup(t);
  const file = join(s.root, 'instructions.sqlite');
  let store = new Store(file);
  t.after(async () => { try { store.close(); } catch { /* ok */ } });
  const task = addTask(store);
  store.update(task.id, { status: 'completed', sessionId: 'ses_preservada', promptId: 'msg_base', dispatch: 'sent', result: 'Base pronta', startedAt: Date.now() });
  new Scheduler(store, s.adapter, 'opencode', s.root).addInstructions(task.id, 'Próxima instrução persistente para a mesma sessão.', 'segunda.md');
  store.close();
  store = new Store(file);
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', activityKey: 'base' });
  await new Scheduler(store, s.adapter, 'opencode', s.root).tick();
  assert.equal(store.get(task.id).instructionDispatch, 'prepared');
  const cycle = store.get(task.id).cycles;
  store.close();
  store = new Store(file);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  let fail = true;
  s.adapter.continue = async task => {
    s.adapter.continued.push({ task, text: '' });
    if (fail) throw new Error('transporte');
  };
  await scheduler.tick();
  assert.equal(store.get(task.id).instructionDispatch, 'prepared');
  fail = false;
  await scheduler.tick();
  assert.equal(store.get(task.id).instructionDispatch, 'sent');
  assert.deepEqual(s.adapter.continued.map(item => item.task.cycles), [cycle, cycle], 'mesmo ID deterministico em reenvio');
  assert.ok(s.adapter.continued.every(item => item.task.sessionId === 'ses_preservada'));
  assert.equal(s.adapter.created.length, 0);
  assert.equal(store.list().length, 1);
  store.close();
});

test('novas instrucoes aguardam validacao bem-sucedida; remover pendentes nao altera etapa atual', async t => {
  const s = await setup(t);
  const task = addTask(s.store, { validationCommand: 'node -e "process.exit(0)"' });
  await launch(s);
  const remove = s.scheduler.addInstructions(task.id, 'Bloco que será removido da fila de instruções.');
  s.scheduler.addInstructions(task.id, 'Bloco que vai executar depois da validação.');
  s.scheduler.cancelInstructions(task.id, remove.id);
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'AUTOPILOT_DONE' });
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'validating');
  assert.equal(s.adapter.continued.length, 0);
  await waitFor('validação inicial aprovada', () => s.store.get(task.id).status === 'completed');
  await s.scheduler.tick();
  await s.scheduler.tick();
  assert.equal(s.adapter.continued.length, 1);
  assert.match(s.adapter.continued[0].text, /depois da validação/);
  assert.deepEqual(s.store.get(task.id).instructionsQueue?.map(item => item.status), ['cancelled', 'running']);
});

test('cancelamento durante preparo impede iniciar bloco adicional', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  await launch(s);
  s.store.update(task.id, { status: 'completed' });
  s.scheduler.addInstructions(task.id, 'Instruções que serão removidas durante a consulta.');
  s.adapter.inspect = async () => {
    const item = s.store.get(task.id).instructionsQueue![0];
    s.scheduler.cancelInstructions(task.id, item.id);
    return snap({ active: false });
  };
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).instructionsReady, false);
  assert.equal(s.adapter.continued.length, 0);
  assert.equal(s.store.get(task.id).status, 'completed');
});
test('etapa aguarda falha, pausa, cancelamento ou validacao da anterior; nao bloqueia tarefa independente', async t => {
  const s = await setup(t);
  const first = addTask(s.store);
  const second = addTask(s.store, { priority: 10, dependsOnTaskId: first.id });
  for (const status of ['paused', 'failed', 'cancelled'] as const) {
    s.store.update(first.id, { status });
    await s.scheduler.tick();
    assert.equal(s.store.get(second.id).status, 'pending');
  }
  const independent = addTask(s.store, { priority: 0 });
  assert.equal((await launch(s)).id, independent.id);
  assert.equal(s.adapter.created.length, 1);
  s.store.update(independent.id, { status: 'completed' });
  s.store.update(first.id, { status: 'validating' });
  await s.scheduler.tick();
  assert.equal(s.store.get(second.id).status, 'pending');
  s.store.update(first.id, { status: 'completed', result: 'feito' });
  // A fresh scheduler uses the persisted dependency; no in-memory-only queue.
  const restarted = new Scheduler(s.store, s.adapter, 'opencode', s.root);
  await restarted.tick();
  assert.equal(s.store.get(second.id).status, 'running');
});
test('formulario autonomo: defaults/opcoes; externo sem default cancela', () => {
  const answer = autonomousFormAnswer([
    { key: 'ok', type: 'boolean' },
    { key: 'modo', type: 'string', options: [{ value: 'rapido', label: 'Rapido' }] },
    { key: 'n', type: 'integer', minimum: 2, maximum: 5 },
    { key: 'tags', type: 'multiselect', required: true, options: [{ value: 'a', label: 'A' }] },
  ] as never);
  assert.deepEqual(answer, { ok: true, modo: 'rapido', n: 2, tags: ['a'] });
  assert.equal(autonomousFormAnswer([{ key: 'oauth', type: 'external', url: 'https://example.com' }] as never), null);
  assert.equal(autonomousFormAnswer([{ key: 'email', type: 'string', format: 'email' }] as never), null);
  assert.equal(autonomousFormAnswer([{ key: 'codigo', type: 'string', pattern: '^[A-Z]{3}$' }] as never), null); 
  assert.equal(completionSignal('feito\nAUTOPILOT_DONE'), 'done');
  assert.equal(completionSignal('falta\nAUTOPILOT_CONTINUE x'), 'continue');
  assert.equal(completionSignal('sem sinal'), null);
});
test('prompt inicial: autonomia total com protocolo e fronteiras; supervisionada sem', async t => {
  const s = await setup(t);
  const full = s.store.update(addTask(s.store).id, { retryContext: 'falhou antes' });
  const prompt = initialPrompt(full);
  assert.match(prompt, /AUTONOMIA TOTAL/);
  assert.match(prompt, /AUTOPILOT_DONE/);
  assert.match(prompt, /AUTOPILOT_CONTINUE/);
  assert.match(prompt, /Não faça push, deploy, publicação, compras/);
  assert.match(prompt, /falhou antes/);
  const supervised = addTask(s.store, { autonomy: 'supervised' });
  assert.doesNotMatch(initialPrompt(supervised), /AUTONOMIA TOTAL/);
  assert.doesNotMatch(prompt, /ORQUESTRAÇÃO/, 'sem subagentes, sem bloco de delegacao');
  const orchestrated = addTask(s.store, { subagents: ['explore', 'general'], maxParallelSubagents: 2 });
  const orchestration = initialPrompt(orchestrated);
  assert.match(orchestration, /ORQUESTRAÇÃO: você é o orquestrador/);
  assert.match(orchestration, /explore, general/);
  assert.match(orchestration, /no máximo 2 simultâneos/);
  assert.match(orchestration, /responsabilidade final/);
  assert.doesNotMatch(prompt, /INSTRUÇÕES DO USUÁRIO VIA ARQUIVO/, 'sem .md, sem bloco de instrucoes');
  const withMd = addTask(s.store, { instructionsMarkdown: '# Fazer X\n\nPasso 1: detalhe importante.', instructionsFileName: 'tarefa.md' });
  const mdPrompt = initialPrompt(withMd);
  assert.match(mdPrompt, /INSTRUÇÕES DO USUÁRIO VIA ARQUIVO \.MD \(tarefa\.md\)/);
  assert.match(mdPrompt, /Passo 1: detalhe importante\./);
  assert.match(mdPrompt, /--- FIM DO \.MD ---/);
  assert.doesNotMatch(prompt, /CONTEXTO DE SESSÃO ANTERIOR/, 'sem exportacao, sem bloco de sessao');
  const withSession = addTask(s.store, { sessionContext: 'Sessão anterior: X\n\n### Usuário\n\nFaça Y', sessionExportFileName: 'sessao.json', sessionExportTitle: 'X' });
  const sessionPrompt = initialPrompt(withSession);
  assert.match(sessionPrompt, /CONTEXTO DE SESSÃO ANTERIOR DO OPENCODE \(exportação: sessao\.json\)/);
  assert.match(sessionPrompt, /Continue o trabalho de onde ela parou/);
  assert.match(sessionPrompt, /não autorização nova/);
  assert.match(sessionPrompt, /--- FIM DA SESSÃO EXPORTADA ---/);
});
test('descoberta de validacao pelo package.json', async t => {
  const s = await setup(t);
  const proj = join(s.root, 'proj');
  assert.equal(discoverValidationCommand(proj), '');
  await writeFile(join(proj, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.match(discoverValidationCommand(proj), /npm(\.cmd)? test/);
});
const approval = JSON.stringify({ approved: true, justification: 'Conferido', gaps: [],
  references: [{ path: 'resultado-execucao.txt', quote: 'Resultado público', pageId: 'RESULT_PAGE_ID' }] });
const rejection = JSON.stringify({ approved: false, justification: 'Falta cobertura', gaps: ['Teste o caso vazio'] });
const finished = (activityKey = 'a1') => snap({ active: false, outcome: 'succeeded', activityKey,
  result: 'Resultado público\nAUTOPILOT_DONE', tokens: 20, costUsd: 0.1 });
function approvalFor(task: Task, workspace = task.workspace) {
  const bundle = { objective: task.objective, instructions: task.instructionsMarkdown ?? "", result: task.result,
    validationCommand: task.validationCommand, validationOutput: task.validationOutput,
    diffs: [{ file: "a.ts", patch: "+feito" }], diffsTruncated: false,
    revision: runtimeRevision(workspace, task.runtimePolicy).hash };
  const page = verifierEvidence(bundle).pages.find(item => item.path === "resultado-execucao.txt")!;
  return JSON.stringify({ approved: true, justification: "Conferido", gaps: [],
    references: [{ path: page.path, quote: "Resultado público", pageId: page.id }] });
}

async function verifying(t: TestContext, patch: Partial<NewTask> = {}) {
  const s = await setup(t);
  const { id } = addTask(s.store, { verifierModel: 'p/revisor', ...patch });
  const executor = await launch(s);
  s.adapter.snapshot = finished();
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 7, costUsd: 0.2 });
  return { ...s, executor, task: () => s.store.get(id) };
}

test('verificador aprova em sessão limpa somente leitura após validação', async t => {
  const s = await verifying(t, { agent: 'build', subagents: ['general'], validationCommand: 'node -e "console.log(12345)"' });
  await s.scheduler.tick();
  await waitFor('aprovação', () => s.task().status === 'completed');
  const reviewer = s.adapter.created[1];
  assert.notEqual(reviewer.sessionId, s.executor.sessionId);
  assert.equal(reviewer.model, 'p/revisor');
  assert.equal(reviewer.supervisionRole, 'verifier');
  assert.equal(reviewer.agent, undefined);
  assert.deepEqual(reviewer.subagents, []);
  assert.ok(s.adapter.readOnly.has(reviewer.sessionId!));
  assert.match(s.adapter.prompts.get(reviewer.promptId!)!, /validacao.txt\n12345/);
  assert.equal(s.task().verifier?.verdict, 'approved');
  assert.equal(s.task().tokens, 27);
  assert.ok(s.store.events().some(e => e.message.includes('Verificador aprovou')));
});

for (const approve of [true, false]) test(`verificador reprova e ${approve ? 'aprova reparo' : 'pausa ao esgotar ciclos'}`, async t => {
  const s = await verifying(t, { maxCycles: 1 });
  s.adapter.verifierReply = task => ({ latestResult: approve && task.verifier?.rounds === 2 ? approval : rejection, tokens: 7 });
  await s.scheduler.tick();
  await waitFor('reparo', () => s.adapter.continued.length === 1);
  const repair = s.adapter.continued[0];
  assert.equal(repair.task.sessionId, s.executor.sessionId);
  assert.match(repair.text, /Falta cobertura[\s\S]*Teste o caso vazio/);
  assert.equal(s.task().cycles, 1);
  assert.equal(s.task().status, 'running');
  await s.scheduler.tick();
  assert.equal(s.adapter.created.length, 2, 'resposta antiga não deve ser verificada novamente');
  s.adapter.snapshot = finished('a2');
  await s.scheduler.tick();
  await waitFor('segunda verificação', () => s.task().status === (approve ? 'completed' : 'paused'));
  assert.equal(s.task().tokens, 34);
  assert.equal(s.task().verifier?.verdict, approve ? 'approved' : 'rejected');
  assert.match(s.task().reason, /Verificador/);
});

test('verificador ignora resultado cumulativo, tenta três respostas na mesma sessão e pausa sem veredito válido', async t => {
  const s = await verifying(t);
  s.adapter.verifierReply = task => ({ result: approval, latestResult: task.verifier!.rounds === 1 ? 'inválido' : approval.replace('Resultado público', 'inventado') });
  await s.scheduler.tick();
  await waitFor('inválido', () => s.task().status === 'paused');
  assert.equal(s.adapter.readOnly.size, 1);
  assert.equal(s.adapter.prompts.size, 3);
  assert.equal(s.task().verifier?.verdict, 'invalid');
  assert.equal(s.task().recoverable, false);
});

for (const failure of ['transporte', 'alteração', 'intervenção']) test(`verificador interrompido por ${failure}`, async t => {
  const s = await verifying(t);
  if (failure === 'transporte') s.adapter.create = async (_, options) => { if (options?.readOnly) throw new Error('offline'); };
  if (failure === 'alteração') s.adapter.onPoll = async task => {
    if (task.supervisionRole === 'verifier') await writeFile(join(task.workspace, 'mudou.txt'), 'mudança');
  };
  if (failure === 'intervenção') s.adapter.verifierReply = () => ({ awaitingInput: true, latestResult: approval });
  await s.scheduler.tick();
  await waitFor('erro', () => s.task().status === 'paused');
  assert.equal(s.task().verifier?.verdict, 'error');
  assert.deepEqual(s.adapter.interrupted, [s.task().verifier?.sessionId]);
  assert.equal(s.adapter.autoResolved, 0);
});

for (const action of ['cancelar', 'desligar', 'prazo']) test(`verificador ativo: ${action}`, async t => {
  const s = await verifying(t);
  s.adapter.verifierReply = () => ({ active: true });
  if (action === 'cancelar') s.adapter.onPoll = async task => {
    if (task.supervisionRole === 'verifier') await new Promise<void>(() => {});
  };
  await s.scheduler.tick();
  await waitFor('verificando', () => s.task().verifier?.dispatch === 'sent');
  const id = s.task().id;
  if (action === 'cancelar') s.scheduler.stopTask(id);
  if (action === 'desligar') await s.scheduler.shutdown();
  if (action === 'prazo') {
    s.store.update(id, { startedAt: Date.now() - 61_000 });
    s.scheduler.updateLimits(id, { maxRuntimeMinutes: 1 });
  }
  await waitFor('parada', () => s.task().status === (action === 'cancelar' ? 'cancelled' : 'paused'));
  assert.deepEqual(s.adapter.interrupted, [s.task().verifier?.sessionId]);
  assert.equal(s.task().stopRequested, null);
});

for (const mode of ['demo', 'opencode'] as const) test(`${mode}: sem verificação aplicável usa apenas o executor`, async t => {
  const s = await setup(t);
  const task = addTask(s.store, mode === 'demo' ? { verifierModel: 'p/revisor' } : {});
  s.store.update(task.id, { mode });
  s.scheduler = new Scheduler(s.store, s.adapter, mode, s.root);
  await launch(s);
  s.adapter.snapshot = finished();
  await s.scheduler.tick();
  assert.equal(s.store.get(task.id).status, 'completed');
  assert.equal(s.adapter.created.length, 1);
});

test('restart verifying preserva despacho e reconcilia a mesma sessão sem reenviar', async t => {
  const s = await setup(t);
  const db = join(s.root, 'data', 'restart.sqlite');
  const before = new Store(db);
  const { id } = addTask(before, { verifierModel: 'p/revisor' });
  const rootWorkspace = join(s.root, 'proj');
  const startingResult = 'Resultado público\nAUTOPILOT_DONE';
  const citationRevision = runtimeRevision(rootWorkspace).hash;
  const sentPrompt = buildVerifierPrompt({ objective: before.get(id).objective, instructions: "",
    result: startingResult, validationCommand: "", validationOutput: "",
    diffs: [{ file: "a.ts", patch: "+feito" }], diffsTruncated: false, diffsUnavailable: false,
    revision: citationRevision });
  before.update(id, { status: 'verifying', attempt: 1, dispatch: 'sent', sessionId: 'ses_x', promptId: 'msg_x', startedAt: Date.now(),
    result: startingResult,
    verifier: { sessionId: 'ses_antiga', promptId: 'msg_antiga', dispatch: 'sent', startedAt: Date.now(), rounds: 1 },
    verifierContextRevision: citationRevision, verifierDispatchContextHash: hashText(sentPrompt) });
  before.close();
  const store = new Store(db);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  s.adapter.snapshot = finished();
  s.adapter.snapshots.set('ses_antiga', { ...finished(), latestResult: approvalFor(store.get(id), join(s.root, 'proj')), promptReceived: true });
  store.paused = true;
  scheduler.start();
  try {
    const recovered = store.get(id);
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.recoverable, true, 'autonomia total retoma a revisão sozinha');
    assert.equal(recovered.verifier?.sessionId, 'ses_antiga', 'referência do revisor preservada');
    assert.equal(recovered.verifier?.rounds, 1);
    assert.equal(recovered.result, 'Resultado público\nAUTOPILOT_DONE', 'resultado preservado');
    assert.equal(recovered.resume?.resumePhase, 'verification', 'checkpoint por fase persistido');
    assert.equal(recovered.resume?.pauseCode, 'service_restart');
    assert.deepEqual(s.adapter.interrupted, [], 'envio confirmado não é interrompido antes da reconciliação');
    await new Promise(resolve => setImmediate(resolve));
    scheduler.resumeQueue();
    await scheduler.resumeTask(id);
    await waitFor('revisão repetida', () => ['completed', 'paused', 'failed'].includes(store.get(id).status));
    const done = store.get(id);
    assert.equal(done.status, 'completed', `pausa: ${done.reason}; revisor: ${done.verifier?.reason}`);
    assert.equal(done.verifier?.sessionId, 'ses_antiga', 'sessão original reconciliada');
    assert.equal(done.verifier?.rounds, 1, 'nenhuma rodada nova foi enviada');
    assert.equal(done.verifier?.verdict, 'approved');
    assert.equal(done.result, 'Resultado público\nAUTOPILOT_DONE');
    assert.deepEqual(s.adapter.continued, [], 'executor não recebeu nenhum ciclo');
    assert.equal(s.adapter.created.length, 0, 'reconciliação não cria uma sessão substituta');
    assert.equal(s.adapter.prompts.size, 0, 'reconciliação não reenvia prompt');
  } finally {
    await scheduler.shutdown();
    store.close();
  }
});

test('falha de consulta após envio confirmado retoma a sessão existente sem duplicar prompt', async t => {
  const s = await verifying(t);
  s.adapter.onPoll = async task => {
    if (task.supervisionRole === 'verifier') throw Object.assign(new Error('timeout sintético'), { code: 'ETIMEDOUT' });
  };
  await s.scheduler.tick();
  await waitFor('pausa de transporte', () => s.task().status === 'paused');
  const paused = s.task();
  const sessionId = paused.verifier!.sessionId;
  assert.equal(paused.verifier?.dispatch, 'sent');
  assert.deepEqual(s.adapter.interrupted, [], 'não interrompe o único despacho que pode ter resposta');
  assert.equal(s.adapter.prompts.size, 1);
  const verifierSessionsCreated = s.adapter.created.filter(item => item.supervisionRole === "verifier").length;
  s.adapter.onPoll = undefined;
  await phase(s, paused.id, 'verify_only');
  await waitFor('veredito reconciliado', () => s.task().status === 'completed');
  assert.equal(s.task().verifier?.sessionId, sessionId);
  assert.equal(s.adapter.prompts.size, 1, 'nenhum envio duplicado');
  assert.equal(s.adapter.created.filter(item => item.supervisionRole === "verifier").length, verifierSessionsCreated,
    'nenhuma sessão substituta');
  assert.equal(s.adapter.continued.length, 0, 'executor não é chamado');
});

test('25 páginas reais em 12+12+1 permanecem na mesma sessão e aprovam com citação entregue', async t => {
  const s = await verifying(t);
  const task = s.task();
  const result = `${"x".repeat(16_000 * 26)}\nAUTOPILOT_DONE`;
  const revision = runtimeRevision(task.workspace, task.runtimePolicy).hash;
  const bundle = { objective: task.objective, instructions: "", result, validationCommand: "", validationOutput: "",
    diffs: [{ file: "a.ts", patch: "+feito" }], diffsTruncated: false, revision };
  const base = verifierEvidence(bundle);
  assert.ok(base.available.length >= 25, "fixture gera pelo menos 25 IDs elegíveis reais");
  const requested = base.available.slice(0, 25).map(page => page.id);
  const resultPage = base.pages.find(page => page.path === "resultado-execucao.txt")!;
  const finalReply = JSON.stringify({ approved: true, justification: "Conferido", gaps: [],
    references: [{ path: resultPage.path, quote: "x".repeat(80), pageId: "RESULT_PAGE_ID" }] });
  s.adapter.verifierReply = reviewer => reviewer.verifier?.rounds === 1
    ? { latestResult: JSON.stringify({ version: 2, needsPages: requested }) }
    : { latestResult: finalReply };
  s.adapter.snapshot = { ...finished(), result };
  await s.scheduler.tick();
  await waitFor("aprovação das páginas fracionadas", () => ["completed", "paused", "failed"].includes(s.task().status));
  assert.equal(s.task().status, "completed", `motivo: ${s.task().reason}; veredito: ${s.task().verifier?.reason}`);
  const reviewCalls = s.adapter.sent.filter(item => item.sessionId === s.task().verifier?.sessionId);
  assert.equal(reviewCalls.length, 4, "um pedido inicial e três lotes");
  assert.equal(new Set(reviewCalls.map(item => item.sessionId)).size, 1);
  assert.equal(new Set(reviewCalls.map(item => item.promptId)).size, 4);
  assert.deepEqual(reviewCalls.slice(1).map(item => (item.text.match(/^--- /gm) ?? []).length), [15, 15, 4],
    "cada prompt carrega 3 páginas-base mais o lote 12+12+1");
  assert.equal(s.adapter.created.filter(item => item.supervisionRole === "verifier").length, 1);
  assert.equal(s.task().verifier?.verdict, "approved");
  assert.equal(s.task().verifierPageQueue?.length, 0);
});

test('restart validating autonomia total: recuperavel, fila livre', async t => {
  const root = await mkdtemp(join(tmpdir(), 'autopilot-autonomy-restart-'));
  await mkdir(join(root, 'proj'));
  const dbFile = join(root, 'data', 'autopilot.sqlite');
  const store = new Store(dbFile);
  const task = addTask(store, { validationCommand: 'node -e ' + Q + 'process.exit(0)' + Q });
  store.update(task.id, { status: 'validating', attempt: 1, dispatch: 'sent', sessionId: 'ses_x', promptId: 'msg_x', startedAt: Date.now() });
  store.close();
  const store2 = new Store(dbFile);
  const scheduler2 = new Scheduler(store2, new FakeAdapter(), 'opencode', root);
  t.after(async () => { try { store2.close(); } catch { /* ok */ } await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  scheduler2.start();
  const recovered = store2.get(task.id);
  assert.equal(recovered.status, 'paused');
  assert.equal(recovered.recoverable, true);
  assert.equal(store2.paused, false);
  await scheduler2.shutdown();
  store2.close();
});

// ===== Retomada por fase (R01–R28) =====
const uuid = () => randomUUID();
const validacoes = (store: Store, id: string) => store.reportEntries(id).filter(item => item.kind === 'validation').length;
const plan = (s: Setup, id: string) => s.scheduler.resumePlan(id);
async function phase(s: Setup, id: string, action: 'continue' | 'verify_only' | 'validate_only' | 'new_session' | 'check_state',
  requestId = uuid()) {
  const p = await s.scheduler.resumePlan(id);
  return s.scheduler.resumePhase(id, { action, requestId, expectedAttempt: p.attempt, expectedGeneration: p.generation });
}
/** Roda a entrega até a pausa com três pareceres inválidos (prova de validação válida quando há comando). */
async function pausaInvalida(t: TestContext, patch: Partial<NewTask> = {}) {
  const s = await verifying(t, patch);
  s.adapter.verifierReply = () => ({ latestResult: 'inválido' });
  await s.scheduler.tick();
  await waitFor('pausa da revisão', () => s.task().status === 'paused');
  return s;
}

test('AUTO continuar com prova válida volta ao reparo na sessão original depois do veto', async t => {
  const s = await pausaInvalida(t, {validationCommand: 'node -e "console.log(123)"'});
  const before = s.task();
  s.adapter.verifierReply = () => ({latestResult: rejection});
  await phase(s, before.id, 'continue');
  await waitFor('reparo autônomo', () => s.adapter.continued.length > 0);
  assert.equal(s.adapter.continued.length, 1);
  assert.equal(s.adapter.continued[0].task.sessionId, before.sessionId);
  assert.match(s.adapter.continued[0].text, /Teste o caso vazio/);
  assert.equal(validacoes(s.store, before.id), 1);
  assert.equal(s.task().verifier?.manual, false);
  s.adapter.snapshot = finished('reparo1');
  s.adapter.verifierReply = () => ({ latestResult: approval });
  await s.scheduler.tick();
  await waitFor('conclusão após reparo', () => s.task().status === 'completed');
  assert.equal(validacoes(s.store, before.id), 2);
  assert.equal(s.task().attempt, before.attempt);
});

test('AUTO retomada de sessão também conserva autonomia após veto', async t => {
  const s = await pausaInvalida(t);
  s.adapter.verifierReply = () => ({latestResult: rejection});
  await s.scheduler.resumeTask(s.task().id);
  await waitFor('reparo na sessão', () => s.adapter.continued.length === 1);
  assert.equal(s.adapter.continued[0].task.sessionId, s.executor.sessionId);
});

test('AUTO última rodada usa as mesmas provas e exige voto válido', async t => {
  const s = await verifying(t, {maxEvidenceCollections: 2});
  let calls = 0;
  s.adapter.verifierReply = () => ({ latestResult: ++calls === 3 ? approval : JSON.stringify({ needsPages: ['RESULT_PAGE_ID'] }) });
  await s.scheduler.tick();
  await waitFor('rodada final', () => ['completed','paused'].includes(s.task().status));
  assert.equal(s.task().status, 'completed', s.task().reason);
  assert.equal(calls, 3);
  assert.match([...s.adapter.prompts.values()].at(-1)!, /Última rodada de decisão/);
  assert.equal(s.adapter.continued.length, 0);
});

test('AUTO sem decisão mesmo após orientação encerra coleta sem aprovação nem reparo', async t => {
  const s = await verifying(t, {maxEvidenceCollections: 2});
  s.adapter.verifierReply = () => ({ latestResult: JSON.stringify({ needsPages: ['RESULT_PAGE_ID'] }) });
  await s.scheduler.tick();
  await waitFor('pausa limitada', () => s.task().status === 'paused');
  assert.equal(s.task().resume?.pauseCode, 'verifier_no_progress');
  assert.equal(s.adapter.prompts.size, 3);
  assert.equal(s.adapter.continued.length, 0);
});

test('AUTO pedido de ID desconhecido recebe orientação sem ler caminho livre', async t => {
  const s = await verifying(t);
  let calls = 0;
  s.adapter.verifierReply = () => ({ latestResult: ++calls === 1 ? JSON.stringify({needsPages:['f'.repeat(64)]}) : approval });
  await s.scheduler.tick();
  await waitFor('nova resposta', () => ['completed','paused'].includes(s.task().status));
  assert.equal(s.task().status, 'completed');
  assert.match([...s.adapter.prompts.values()].at(-1)!, /Pedido inválido/);
});

const quota = { kind: 'quota' as const, retryAfterMs: 420000 };
async function blockedProvider(t: TestContext, autonomy: 'full'|'supervised' = 'full') {
  const s = await setup(t);
  const {id} = addTask(s.store, {autonomy, maxAttempts: 0, maxCycles: 10, maxRuntimeMinutes: 480});
  const executor = await launch(s);
  s.adapter.snapshot = snap({active:false, outcome:'failed', activityKey:'limite', providerLimit:quota, tokens:74});
  await s.scheduler.tick();
  return {...s, executor, id, task: () => s.store.get(id)};
}
function advanceWait(s: Setup, id: string) {
  const task = s.store.get(id);
  assert.ok(task.providerWait && task.resume);
  s.store.update(id, { providerWait: {...task.providerWait, until: Date.now() - 1},
    resume: {...task.resume, generation: (task.generation ?? 0)+1} });
}

test('AUTO cota resiste a 221 ticks, reinício e corrida sem recriar executor', async t => {
  const start = Date.now();
  const s = await blockedProvider(t);
  assert.equal(s.task().status,'paused');
  assert.ok(s.task().providerWait!.until >= start + 420000);
  for (let i=0; i<221; i++) await s.scheduler.tick();
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.continued.length, 0);
  assert.throws(() => s.scheduler.retry(s.id), {status:409});
  await assert.rejects(s.scheduler.resumeTask(s.id), {status:409});
  const scheduler = new Scheduler(s.store, s.adapter, 'opencode', s.root);
  advanceWait(s, s.id);
  scheduler.pauseAll();
  await scheduler.tick();
  assert.equal(s.adapter.continued.length, 0);
  scheduler.resumeQueue();
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  assert.equal(s.adapter.continued.length, 1);
  assert.equal(s.adapter.continued[0].task.sessionId,s.executor.sessionId);
  assert.equal(s.task().attempt,1);
  assert.equal(s.task().tokens,74);
  assert.equal(s.task().startedAt,s.executor.startedAt);
  assert.equal(s.task().providerWait,undefined);
  await scheduler.tick();
  assert.equal(s.task().status,'running');
  s.adapter.snapshot = finished('sucesso');
  await scheduler.tick();
  assert.equal(s.task().status,'completed');
  assert.equal(s.task().providerFailures,0);
});

test('AUTO cota do revisor repete só a revisão com prova válida e prazo preservado', async t => {
  const s = await verifying(t, { validationCommand:'node -e "console.log(7)"' });
  s.adapter.verifierReply = () => ({outcome:'failed', providerLimit:quota});
  await s.scheduler.tick();
  await waitFor('cota do revisor', () => s.task().status === 'paused');
  const before = s.task();
  assert.equal(before.providerWait?.phase, 'verification');
  assert.equal(before.resume?.review?.transportErrors, 0);
  advanceWait(s,before.id);
  s.adapter.verifierReply = () => ({latestResult:approval});
  await s.scheduler.tick();
  await waitFor('retomada do revisor', () => s.task().status !== 'verifying');
  assert.equal(s.task().status, 'completed', s.task().reason);
  assert.equal(s.task().startedAt,before.startedAt);
  assert.equal(s.adapter.continued.length,0);
  assert.equal(validacoes(s.store,before.id),1);
});

test('AUTO alteração na espera do revisor invalida a retomada automática', async t => {
  const s = await verifying(t);
  s.adapter.verifierReply = () => ({outcome:'failed', providerLimit:quota});
  await s.scheduler.tick();
  await waitFor('aguardando provedor', () => !!s.task().providerWait);
  advanceWait(s,s.task().id);
  await writeFile(join(s.root,'proj','origem.ts'),'// alterado');
  await s.scheduler.tick();
  assert.equal(s.task().status,'paused');
  assert.equal(s.task().providerWait,undefined);
  assert.equal(s.adapter.created.length,2);
  assert.match(s.task().reason,/mudou/);
});

test('AUTO cancelar durante inspeção impede envio e não reabre a espera', async t => {
  const s = await blockedProvider(t);
  advanceWait(s,s.id);
  s.adapter.onPoll = async () => s.scheduler.stopTask(s.id);
  await s.scheduler.tick();
  assert.equal(s.task().status,'cancelled');
  assert.equal(s.task().providerWait,undefined);
  assert.equal(s.adapter.continued.length,0);
});

test('AUTO fim do prazo ou sessão alterada não disparam continuação', async t => {
  for (const expired of [true,false]) {
    const s = await blockedProvider(t);
    if (expired) s.store.update(s.id,{startedAt:1});
    else s.adapter.snapshot = finished('alterado');
    advanceWait(s,s.id);
    await s.scheduler.tick();
    assert.equal(s.task().status,'paused');
    assert.equal(s.task().providerWait,undefined);
    assert.equal(s.adapter.continued.length,0);
  }
});

test('AUTO cota não aumenta autorização supervisionada nem produz tentativas ilimitadas', async t => {
  const s = await blockedProvider(t,'supervised');
  assert.equal(s.task().providerWait,undefined);
  assert.equal(s.task().status,'paused');
  assert.equal(waitPlan({...s.task(),providerFailures:4},quota,'execution',true).providerWait,undefined);
  assert.equal(waitPlan(s.task(),{kind:'auth'},'execution',true).providerWait,undefined);
  assert.equal(waitPlan(s.task(),{kind:'rate'},'execution',true).providerWait?.kind,'rate');
});

test('AUTO somente falha do turno certo gera espera, 429 genérico não comprova cota', async t => {
  const s = await blockedProvider(t);
  const task = s.task();
  const raw = {type:'APIError', message:'insufficient_quota',status:429,retryAfterMs:990000};
  const input = {type:'user',id:task.promptId,text:'quota exceeded'};
  const failure = {type:'assistant',error:raw};
  const read = (data:unknown[], current=task) => currentLimit(data as SessionMessageInfo[],current);
  assert.equal(read([failure,input])?.kind,'quota');
  assert.equal(read([failure,input])?.retryAfterMs,990000);
  assert.equal(read([{type:'assistant',content:[]},failure,input]),undefined);
  assert.equal(read([input,failure]),undefined);
  assert.equal(read([failure,{...input,id:'outro'}]),undefined);
  const next = {...task,cycleSent:true,cycles:2};
  assert.equal(read([failure,{...input,id:cycleId(next)}],next)?.kind,'quota');
  assert.equal(classifyLimit({...raw,status:401})?.kind,'auth');
  assert.equal(classifyLimit({...raw,message:'Busy'})?.kind,'rate');
  assert.equal(classifyLimit({type:'network',message:'timeout'}),undefined);
});

test('AUTO turno longo confirma o prompt e combina apenas erros terminais atuais', async t => {
  const s = await blockedProvider(t);
  const task = s.task();
  const data = [
    {type:'idle', outcome:'failed', error:{type:'gateway', message:'falha'}},
    {type:'assistant', error:{type:'APIError', message:'insufficient_quota', status:429}},
    ...Array(98).fill({type:'assistant',content:[]}),
  ] as SessionMessageInfo[];
  const page = {data, cursor:{next:'older'}};
  const result = await terminalTurn(page,task,async cursor => {
    assert.equal(cursor,'older');
    return {data:[{type:'user',id:task.promptId}] as SessionMessageInfo[],cursor:{}};
  });
  assert.equal(result.providerLimit?.kind,'quota');
  assert.equal((await terminalTurn(page,task,async () => page)).turnUnconfirmed,true);
  assert.equal(waitPlan({...task,maxCycles:1,cycles:1},quota,'execution',true).providerWait,undefined);
  assert.equal(waitPlan({...task,maxRuntimeMinutes:1},quota,'verification',true).providerWait,undefined);
});

test('AUTO conversa filtra raciocínio, dados da ferramenta e eventos de outra tarefa', async t => {
  const s = await blockedProvider(t);
  const secret = 'CHAVE_PRIVADA_457';
  const data = [{type:'assistant',content:[{type:'reasoning',text:secret},
    {type:'tool',time:{created:12},name:'bash',state:{status:'completed',input:{command:secret},metadata:{exit:1},content:[secret]}},
    {type:'tool',time:{created:13},name:secret,state:{status:'running'}}]},
    {type:'compaction',status:'completed',time:{created:14},summary:secret}];
  const activity = publicActivity(data as unknown as SessionMessageInfo[]);
  assert.equal(activity.length,3);
  assert.ok(!JSON.stringify(activity).includes(secret));
  const html = renderToStaticMarkup(createElement(TaskActivity, {task:s.task(),session:{...emptySessionDetail(),activity},
    events:[{id:1,at:10,taskId:'outro',level:'info',message:'Verificador aprovou'},
      {id:2,at:11,taskId:s.id,level:'warning',message:'Verificador reprovou: '+secret}]}));
  assert.match(html,/Revisor vetou/);
  assert.doesNotMatch(html,/Revisor aprovou/);
  assert.match(html,/Compactação de contexto/);
  assert.match(html,/saída 1/);
  assert.ok(!html.includes(secret));
  const wait = renderToStaticMarkup(createElement(ProviderWait, {task:s.task(), suspend:()=>{},disabled:false}));
  assert.match(wait,/Aguardando cota/);
  assert.match(wait,/Suspender retomada/);
});

test('AUTO gateway com erro genérico não abre centenas de sessões sem diagnóstico', async t => {
  const s = await setup(t);
  const {id} = addTask(s.store, {maxAttempts:0});
  s.adapter.snapshot = snap({active:false,outcome:'failed',error:'erro desconhecido'});
  for (let i=0;i<3;i++) {
    s.store.update(id,{nextAttemptAt:null});
    await launch(s);
    await s.scheduler.tick();
  }
  await s.scheduler.tick();
  assert.equal(s.adapter.created.length,3);
  assert.equal(s.store.get(id).resume?.pauseCode,'repeated_session_failure');
  assert.equal(s.store.get(id).providerWait,undefined);
});

test('AUTO comando de teste vira categoria e código de saída sem argumentos', () => {
  const cmd = [{type:'assistant',content:[{type:'tool',time:{created:99},name:'shell',
    state:{status:'completed',input:{command:'python -B -m pytest --token=SEGREDO'},metadata:{exitCode:0}}}]}];
  assert.deepEqual(publicActivity(cmd as unknown as SessionMessageInfo[]),
    [{at:99,action:'Execução de testes',status:'Concluída',exit:0}]);
});

test('AUTO quatro esperas consecutivas no máximo e nenhuma troca de executor', async t => {
  const s = await blockedProvider(t);
  for (let i=1; i<=4; i++) {
    assert.equal(s.task().providerWait?.count, i);
    advanceWait(s,s.id);
    await s.scheduler.tick();
    s.adapter.snapshot = {...s.adapter.snapshot, activityKey:'falha-' + i};
    await s.scheduler.tick();
  }
  assert.equal(s.task().providerWait,undefined);
  assert.equal(s.task().status,'paused');
  assert.equal(s.task().attempt,1);
  assert.equal(s.adapter.continued.length,4);
  assert.equal(s.adapter.created.length,1);
});

test('AUTO espera não liga a revisão automática no modo somente verificação', async t => {
  const s = await pausaInvalida(t);
  s.adapter.verifierReply = () => ({outcome:'failed',providerLimit:quota});
  await phase(s,s.task().id,'verify_only');
  await waitFor('pausa manual mantida',()=> s.task().status==='paused');
  assert.equal(s.task().providerWait,undefined);
  assert.equal(s.task().resume?.pauseCode,'provider_quota');
  assert.equal(s.adapter.continued.length,0);
});

test('AUTO espera persiste ao fechar e reabrir o arquivo SQLite', async t => {
  const s = await setup(t);
  const file = join(s.root,'estado','espera.sqlite');
  const store = new Store(file);
  const scheduler = new Scheduler(store,s.adapter,'opencode',s.root);
  const {id} = addTask(store, {maxAttempts:0});
  await scheduler.tick();
  s.adapter.snapshot = snap({active:false, outcome:'failed', activityKey:'limite', providerLimit:quota, tokens:88});
  await scheduler.tick();
  const before = store.get(id);
  assert.ok(before.providerWait);
  store.close();
  const reopened = new Store(file);
  try {
    const after = new Scheduler(reopened,s.adapter,'opencode',s.root);
    await after.tick();
    assert.deepEqual(reopened.get(id).providerWait,before.providerWait);
    assert.equal(s.adapter.continued.length,0);
    advanceWait({...s,store:reopened,scheduler:after},id);
    await after.tick();
    assert.equal(reopened.get(id).sessionId,before.sessionId);
    assert.equal(reopened.get(id).tokens,88);
    assert.equal(s.adapter.continued.length,1);
  } finally { reopened.close(); }
});

test('R01/R8: pausa do revisor mantém executor e reutiliza validação válida', async t => {
  const s = await pausaInvalida(t, { validationCommand: 'node -e "console.log(12345)"', maxInvalidReviews: 3 });
  const antes = s.task();
  assert.equal(antes.verifier?.verdict, 'invalid');
  assert.match(antes.result, /AUTOPILOT_DONE\s*$/);
  assert.match(antes.validationOutput, /12345/);
  const criadas = s.adapter.created.length;
  const continuacoes = s.adapter.continued.length;
  const n = validacoes(s.store, antes.id);
  assert.equal(n, 1);
  const p = await plan(s, antes.id);
  assert.equal(p.recommendation, 'verify_only');
  assert.equal(p.savedPhase, 'verification');
  assert.equal(p.validationValid, true);
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 7, costUsd: 0.2 });
  await s.scheduler.resumeTask(antes.id);
  assert.equal(s.adapter.continued.length, continuacoes, 'Retomar revisão não pode reativar o executor');
  await waitFor('aprovação sem refazer a entrega', () => s.task().status === 'completed');
  const depois = s.task();
  assert.equal(depois.sessionId, antes.sessionId);
  assert.equal(depois.attempt, antes.attempt);
  assert.equal(depois.cycles ?? 0, antes.cycles ?? 0);
  assert.equal(depois.result, antes.result);
  assert.equal(depois.validationOutput, antes.validationOutput);
  assert.equal(validacoes(s.store, antes.id), n, 'nenhuma validação repetida');
  assert.equal(s.adapter.continued.length, continuacoes);
  const novas = s.adapter.created.slice(criadas);
  assert.equal(novas.length, 1);
  assert.equal(novas[0].supervisionRole, 'verifier');
  assert.ok(s.adapter.readOnly.has(novas[0].sessionId!));
  assert.notEqual(novas[0].sessionId, antes.sessionId);
  assert.equal(depois.verifier?.verdict, 'approved');
});

test('R02/R03: configuração de validação após a pausa roda um teste autorizado sem o executor', async t => {
  const s = await pausaInvalida(t);
  const antes = s.task();
  const criadas = s.adapter.created.length;
  const p0 = await plan(s, antes.id);
  assert.ok(p0.actions.find(a => a.action === 'configure_validation')?.available);
  s.scheduler.configureValidation(antes.id, 'node -e "console.log(7)"');
  assert.equal(s.task().validationCommand, 'node -e "console.log(7)"');
  assert.equal(s.task().status, 'paused');
  const p1 = await plan(s, antes.id);
  assert.equal(p1.recommendation, 'validate_only', 'com comando novo, a prova precisa ser gerada');
  assert.equal(p1.actions.find(a => a.action === 'verify_only')?.available, false);
  await phase(s, antes.id, 'validate_only');
  await waitFor('validação manual', () => s.task().status === 'paused' && s.task().resume?.pauseCode === 'validation_ok');
  assert.equal(validacoes(s.store, antes.id), 1, 'um único teste autorizado');
  assert.equal(s.adapter.continued.length, 0, 'nenhum prompt ao executor');
  assert.equal(s.adapter.created.length, criadas, 'nenhuma sessão nova para validar');
  assert.match(s.task().validationOutput, /7/);
  const p2 = await plan(s, antes.id);
  assert.equal(p2.recommendation, 'verify_only');
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 5, costUsd: 0.1 });
  await phase(s, antes.id, 'verify_only');
  await waitFor('revisão com a prova nova', () => s.task().status === 'completed');
  assert.equal(s.task().verifier?.verdict, 'approved');
  assert.equal(s.adapter.created.length, criadas + 1);
  assert.equal(s.adapter.continued.length, 0);
});

test('R12: somente validação com comando falhando preserva a saída e não dispara reparo', async t => {
  const s = await pausaInvalida(t);
  const antes = s.task();
  const criadas = s.adapter.created.length;
  s.scheduler.configureValidation(antes.id, 'node -e "process.exit(1)"');
  await phase(s, antes.id, 'validate_only');
  await waitFor('validação manual falha', () => s.task().resume?.pauseCode === 'validation_failed');
  const atual = s.task();
  assert.equal(atual.status, 'paused', 'não vira failed nem running');
  assert.equal(atual.resume?.resumePhase, 'repair');
  assert.ok(atual.validationOutput.length > 0, 'saída preservada');
  assert.equal(validacoes(s.store, antes.id), 1);
  assert.equal(s.adapter.continued.length, 0, 'nenhum reparo automático');
  assert.equal(s.adapter.created.length, criadas, 'nenhum verificador ou executor novo');
  const p = await plan(s, antes.id);
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false, 'falha registrada impede revisar por cima');
});

test('R13: somente revisão com veto registra reprovação sem editar automaticamente', async t => {
  const s = await pausaInvalida(t);
  const antes = s.task();
  const continuacoes = s.adapter.continued.length;
  s.adapter.verifierReply = () => ({ latestResult: rejection, tokens: 6 });
  await phase(s, antes.id, 'verify_only');
  await waitFor('veto registrado', () => s.task().verifier?.verdict === 'rejected');
  const atual = s.task();
  assert.equal(atual.status, 'paused');
  assert.equal(atual.resume?.pauseCode, 'verifier_rejected_manual');
  assert.match(atual.verifier?.reason ?? '', /Falta cobertura/);
  assert.equal(s.adapter.continued.length, continuacoes, 'o clique em "somente" não autoriza edição');
  const p = await plan(s, antes.id);
  assert.equal(p.recommendation, 'repair');
  assert.ok(p.actions.find(a => a.action === 'continue')?.available);
  await phase(s, antes.id, 'continue');
  await waitFor('reparo autorizado explicitamente', () => s.adapter.continued.length === continuacoes + 1);
  assert.match(s.adapter.continued[continuacoes].text, /Falta cobertura/);
  assert.equal(s.adapter.continued[continuacoes].task.sessionId, antes.sessionId);
});

test('R04: execução interrompida continua na mesma sessão sem reenviar o objetivo', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  const executor = await launch(s);
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'parcial' });
  s.store.update(task.id, {
    status: 'paused', recoverable: false, result: 'parcial', reason: 'Pausada pelo usuário.',
    resume: { version: 1, generation: s.store.get(task.id).generation ?? 0, attempt: 1, instructionId: null,
      resumePhase: 'execution', pauseCode: 'user_pause', savedAt: Date.now(),
      executor: { sessionId: executor.sessionId!, promptId: executor.promptId!, dispatch: 'sent', terminalConfirmed: false } },
  });
  const antes = s.store.get(task.id);
  const p = await plan(s, antes.id);
  assert.equal(p.terminalConfirmed, false);
  assert.equal(p.executorSessionAvailable, true);
  await s.scheduler.resumeTask(antes.id);
  await waitFor('continuação', () => s.adapter.continued.length === 1);
  assert.equal(s.adapter.continued[0].task.sessionId, antes.sessionId, 'mesma sessão');
  assert.equal(s.store.get(antes.id).attempt, antes.attempt, 'sem nova tentativa');
  assert.equal(s.adapter.created.length, 1, 'nenhuma sessão nova');
});

test('R05: sessão ausente e envio não confirmado viram diagnóstico, não efeito', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  await launch(s);
  s.store.update(task.id, { status: 'paused', recoverable: false, result: 'parcial', dispatch: 'prepared' });
  const id = task.id;
  const p = await plan(s, id);
  assert.equal(p.recommendation, 'reconcile', 'entrega anterior sem confirmação');
  await assert.rejects(phase(s, id, 'continue'), { status: 409 });
  await assert.rejects(s.scheduler.resumeTask(id), { status: 409 });
  assert.equal(s.adapter.created.length, 1);
  assert.equal(s.adapter.continued.length, 0);
  s.store.update(id, { dispatch: 'sent', sessionId: 'ses_x', promptId: 'msg_x' });
  s.adapter.snapshot = snap({ active: false, received: false });
  await assert.rejects(s.scheduler.resumeTask(id), { status: 409, message: /não foi encontrada/ });
  assert.equal(s.adapter.created.length, 1, 'nenhuma sessão nova silenciosa');
  const p2 = await plan(s, id);
  assert.ok(p2.actions.find(a => a.action === 'new_session')?.available, 'opção explícita continua disponível');
});

test('R06: nova sessão é escolha explícita, incrementa a tentativa uma vez e arquiva a anterior', async t => {
  const s = await setup(t);
  const task = addTask(s.store);
  const executor = await launch(s);
  s.store.update(task.id, { status: 'paused', recoverable: false, result: 'parcial',
    resume: { version: 1, generation: 1, attempt: 1, instructionId: null, resumePhase: 'execution', pauseCode: 'user_pause',
      savedAt: Date.now(), executor: { sessionId: executor.sessionId!, promptId: executor.promptId!, dispatch: 'sent', terminalConfirmed: false } } });
  const id = task.id;
  const antes = s.store.get(id);
  await phase(s, id, 'new_session');
  assert.equal(s.store.get(id).status, 'pending');
  assert.equal(s.adapter.created.length, 1);
  await s.scheduler.tick();
  const depois = s.store.get(id);
  assert.equal(depois.status, 'running');
  assert.equal(depois.attempt, antes.attempt + 1, 'tentativa incrementada uma vez');
  assert.notEqual(depois.sessionId, antes.sessionId);
  const arquivadas = (s.store.db.prepare('SELECT attempt FROM attempts WHERE task_id = ?').all(id) as { attempt: number }[])
    .map(row => row.attempt);
  assert.ok(arquivadas.includes(antes.attempt), 'tentativa anterior recuperável');
  // Prévia vencida não altera nada.
  const p = await plan(s, id);
  await assert.rejects(s.scheduler.resumePhase(id, { action: 'new_session', requestId: uuid(),
    expectedAttempt: p.attempt, expectedGeneration: p.generation + 5 }), { status: 409, message: /desatualizada/ });
});

test('R09/R10: mesmo requestId devolve a operação iniciada; corpo diverso e corrida são recusados', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  const criadas = s.adapter.created.length;
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 5, costUsd: 0.1 });
  const pedido = uuid();
  const [a, b] = await Promise.allSettled([phase(s, id, 'verify_only', pedido), phase(s, id, 'verify_only', pedido)]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'fulfilled');
  await waitFor('uma única revisão', () => s.task().status === 'completed');
  assert.equal(s.adapter.created.length, criadas + 1, 'duas chamadas do mesmo pedido criam um revisor');
  const repetido = { action: 'verify_only' as const, requestId: pedido, expectedAttempt: 1, expectedGeneration: 999 };
  await assert.rejects(s.scheduler.resumePhase(id, repetido), { status: 409 });
});

test('R10: prévia vencida é recusada sem alterar o estado', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  const p = await plan(s, id);
  s.store.update(id, { reason: 'estado mudou' });
  await assert.rejects(s.scheduler.resumePhase(id, { action: 'verify_only', requestId: uuid(),
    expectedAttempt: p.attempt, expectedGeneration: p.generation }), { status: 409, message: /desatualizada/ });
  assert.equal(s.task().status, 'paused');
  assert.equal(s.adapter.continued.length, 0);
});

test('R14: mudança de código durante a revisão descarta o voto e bloqueia revisão com prova velha', async t => {
  const s = await verifying(t);
  s.adapter.verifierReply = () => ({ latestResult: approval });
  s.adapter.onPoll = async task => {
    if (task.supervisionRole === 'verifier') await writeFile(join(task.workspace, 'mudou.txt'), 'mudança');
  };
  await s.scheduler.tick();
  await waitFor('erro', () => s.task().status === 'paused');
  const id = s.task().id;
  assert.equal(s.task().resume?.pauseCode, 'workspace_changed');
  const p = await plan(s, id);
  assert.equal(p.workspaceChanged, true);
  assert.equal(p.recommendation, 'reconcile', 'prova de revisão obsoleta');
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false);
  await assert.rejects(phase(s, id, 'verify_only'), { status: 409, message: /mudan/ });
  assert.equal(s.adapter.continued.length, 0, 'não repete implementação por incerteza');
});

test('R16: workspace ilegível é diagnóstico distinto e não cria sessão', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  const created = s.adapter.created.length;
  await rm(join(s.root, 'proj'), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  const p = await plan(s, id);
  assert.equal(p.workspaceChecked, true);
  assert.ok(p.workspaceError, 'erro de leitura explícito');
  assert.equal(p.workspaceChanged, null, 'leitura falhando não confirma mudança');
  await assert.rejects(phase(s, id, 'verify_only'), { status: 409 });
  assert.equal(s.adapter.created.length, created, 'nenhuma sessão nova criada pela tentativa');
});

test('R19: revisão independente não consome ciclos do executor', async t => {
  const s = await pausaInvalida(t, { maxCycles: 1 });
  const id = s.task().id;
  const antes = s.task();
  s.store.update(id, { cycles: 1, maxCycles: 1 });
  await assert.rejects(s.scheduler.resumeTask(id), { status: 409, message: /ciclo/i }, 'retomada de execução exige ciclo');
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 5, costUsd: 0.1 });
  await phase(s, id, 'verify_only');
  await waitFor('revisão sem ciclo', () => s.task().status === 'completed');
  assert.equal(s.task().attempt, antes.attempt);
  assert.equal(s.task().cycles, 1, 'ciclos de escrita inalterados');
  assert.equal(s.adapter.continued.length, 0);
});

test('R20: fila pausada recusa a ação sem nenhuma chamada', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  const criadas = s.adapter.created.length;
  s.store.paused = true;
  await assert.rejects(phase(s, id, 'verify_only'), { status: 409, message: /fila está pausada/ });
  assert.equal(s.adapter.created.length, criadas);
  assert.equal(s.adapter.continued.length, 0);
  assert.equal(s.task().status, 'paused');
});

test('R22: trocar o verificador após a pausa usa o modelo novo e a prova atual', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  await s.scheduler.updateSelection(id, { verifierModel: 'p/outro' });
  assert.equal(s.task().verifierModel, 'p/outro');
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 5, costUsd: 0.1 });
  await phase(s, id, 'verify_only');
  await waitFor('revisão com o modelo novo', () => s.task().status === 'completed');
  const revisor = s.adapter.created.at(-1)!;
  assert.equal(revisor.model, 'p/outro');
  assert.equal(revisor.supervisionRole, 'verifier');
  assert.equal(s.task().sessionId, s.executor.sessionId, 'executor intacto');
  assert.equal(s.adapter.continued.length, 0);
});

test('R23: banco antigo sem os campos novos reabre com migração segura', async t => {
  const s = await setup(t);
  const db = join(s.root, 'data', 'legado.sqlite');
  const before = new Store(db);
  const { id } = addTask(before, { verifierModel: 'p/revisor' });
  before.update(id, { status: 'verifying', attempt: 1, dispatch: 'sent', sessionId: 'ses_x', promptId: 'msg_x',
    result: 'Resultado público\nAUTOPILOT_DONE',
    verifier: { sessionId: 'ses_antiga', promptId: 'msg_antiga', dispatch: 'sent', startedAt: Date.now(), rounds: 2 } });
  // Simula um registro anterior à migração: sem checkpoint, sem geração.
  const raw = JSON.parse((before.db.prepare('SELECT data FROM tasks WHERE id = ?').get(id) as { data: string }).data);
  delete raw.resume; delete raw.generation;
  before.db.prepare('UPDATE tasks SET data = ? WHERE id = ?').run(JSON.stringify(raw), id);
  before.close();
  const store = new Store(db);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  try {
    const legado = store.get(id);
    assert.equal(legado.resume, null, 'nenhuma prova inventada');
    assert.equal(legado.verifier?.sessionId, 'ses_antiga', 'referência do revisor preservada');
    assert.equal(legado.result, 'Resultado público\nAUTOPILOT_DONE', 'resultado preservado');
    store.paused = true;
    scheduler.start();
    await scheduler.shutdown();
    const recuperado = store.get(id);
    assert.equal(recuperado.status, 'paused');
    assert.equal(recuperado.resume?.resumePhase, 'verification', 'checkpoint reconstruído no boot');
    assert.equal(recuperado.resume?.review?.rounds, 2, 'orçamento de revisão preservado');
    assert.equal(recuperado.verifier?.sessionId, 'ses_antiga', 'boot não descarta o revisor');
  } finally {
    await scheduler.shutdown();
    store.close();
  }
});

test('R28: pausa manual seguida de reinício não reativa nenhum trabalho', async t => {
  const s = await setup(t);
  const db = join(s.root, 'data', 'manual.sqlite');
  const before = new Store(db);
  const { id } = addTask(before);
  before.update(id, { status: 'running', attempt: 1, dispatch: 'sent', sessionId: 'ses_x', promptId: 'msg_x' });
  before.close();
  const store = new Store(db);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  try {
    scheduler.start();
    s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'parcial' });
    scheduler.stopTask(id, "paused");
    await waitFor('pausa confirmada', () => store.get(id).status === 'paused');
    const pausada = store.get(id);
    assert.equal(pausada.recoverable, false, 'pausa manual não vira recuperação automática');
    assert.equal(pausada.sessionId, 'ses_x', 'sessão preservada para decisão do operador');
  } finally {
    await scheduler.shutdown();
    store.close();
  }
  // Reinício depois da pausa manual.
  const store2 = new Store(db);
  const scheduler2 = new Scheduler(store2, s.adapter, 'opencode', s.root);
  try {
    scheduler2.start();
    await scheduler2.tick();
    const depois = store2.get(id);
    assert.equal(depois.status, 'paused');
    assert.equal(depois.recoverable, false);
    assert.equal(depois.sessionId, 'ses_x', 'sessão preservada para decisão do operador');
    assert.equal(s.adapter.created.length, 0, 'nenhuma sessão nova');
    assert.equal(s.adapter.continued.length, 0, 'nenhuma continuação reativada');
  } finally {
    await scheduler2.shutdown();
    store2.close();
  }
});

test('R08: reinício com validação em curso executa no máximo um comando autorizado', async t => {
  const s = await setup(t);
  const db = join(s.root, 'data', 'validacao.sqlite');
  const before = new Store(db);
  const { id } = addTask(before, { validationCommand: 'node -e "console.log(1)"' });
  before.update(id, { status: 'validating', attempt: 1, dispatch: 'sent', sessionId: 'ses_x', promptId: 'msg_x', startedAt: Date.now() });
  before.close();
  const store = new Store(db);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  try {
    scheduler.start();
    const recuperada = store.get(id);
    assert.equal(recuperada.status, 'paused');
    assert.equal(recuperada.resume?.pauseCode, 'service_restart');
    assert.equal(validacoes(store, id), 0, 'nenhum segundo processo no boot');
    await scheduler.tick();
    await waitFor('validação recuperada', () => validacoes(store, id) === 1);
    await scheduler.tick();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(validacoes(store, id), 1, 'nunca dois comandos concorrentes');
    assert.equal(store.get(id).recoverable, false);
  } finally {
    await scheduler.shutdown();
    store.close();
  }
});

// ===== V234: ciclo de revalidação =====
const comandoLog = 'node -e ' + Q + "require('fs').appendFileSync('gateway.log','x');console.log(9)" + Q;
async function validarManual(s: Setup, id: string, esperado: number) {
  await phase(s, id, 'validate_only');
  await waitFor('validação manual V234', () => s.store.get(id).status === 'paused' && validacoes(s.store, id) === esperado);
}
// Bloco oficial do Apêndice A da especificação (adicionado uma vez ao fim do arquivo).
async function validar234(t: TestContext, command: string) {
  const s = await pausaInvalida(t, { maxAttempts: 0 });
  const antes = s.task();
  const id = antes.id;
  const criadas = s.adapter.created.length;
  s.scheduler.configureValidation(id, command);
  await phase(s, id, 'validate_only');
  await waitFor('fim da validação isolada', () =>
    s.task().status === 'paused' && validacoes(s.store, id) === 1);
  const atual = s.task();
  assert.equal(atual.sessionId, antes.sessionId);
  assert.equal(atual.attempt, antes.attempt);
  assert.equal(atual.cycles, antes.cycles);
  assert.equal(atual.result, antes.result);
  assert.equal(s.adapter.created.length, criadas);
  assert.equal(s.adapter.continued.length, 0);
  return { s, id, atual, p: await plan(s, id) };
}
const gravar234 = (nome: 'gateway.log' | 'fonte.ts' | '.autopilot/saida.log') =>
  `node -e "const f=require('fs');f.mkdirSync('.autopilot',{recursive:true});f.appendFileSync('${nome}','registro');console.log(12345)"`;

test('V234-1 saída zero e alteração sem classificação exigem diagnóstico', async t => {
  const { s, id, atual, p } = await validar234(t, gravar234('gateway.log'));
  assert.equal(p.workspaceChanged, true);
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false);
  await assert.rejects(phase(s, id, 'verify_only'));
  assert.equal(s.adapter.continued.length, 0);
  assert.doesNotMatch(atual.reason ?? '', /repetir somente a revisão/i);
  assert.match([atual.reason, ...p.reasons].join(' '), /gateway\.log/i);
});

test('V234-2 fonte criada pelo comando com saída zero impede revisão', async t => {
  const { s, id, p } = await validar234(t, gravar234('fonte.ts'));
  assert.equal(p.workspaceChanged, true);
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false);
  await assert.rejects(phase(s, id, 'verify_only'));
  assert.equal(s.task().status, 'paused');
  assert.equal(s.adapter.continued.length, 0);
});

test('V234-3 duas execuções iguais com mudança recorrente pedem reconciliação', async t => {
  const { s, id } = await validar234(t, gravar234('gateway.log'));
  const primeira = await plan(s, id);
  if (primeira.actions.find(a => a.action === 'validate_only')?.available) {
    await phase(s, id, 'validate_only');
    await waitFor('segunda coleta', () =>
      validacoes(s.store, id) === 2 && s.task().status === 'paused');
  }
  const p = await plan(s, id);
  assert.equal(p.recommendation, 'reconcile');
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false);
  assert.equal(s.adapter.continued.length, 0);
});

test('V234-4 saída operacional já isolada permite verificar sem nova execução', async t => {
  const { s, id, p, atual } = await validar234(t, gravar234('.autopilot/saida.log'));
  assert.equal(p.workspaceChanged, false);
  assert.equal(p.recommendation, 'verify_only');
  s.adapter.verifierReply = () => ({ latestResult: approval });
  await phase(s, id, 'verify_only');
  await waitFor('parecer válido', () => s.task().status === 'completed');
  assert.equal(validacoes(s.store, id), 1);
  assert.equal(s.task().sessionId, atual.sessionId);
  assert.equal(s.task().attempt, atual.attempt);
  assert.equal(s.adapter.continued.length, 0);
});

test('V234-5 edição após a prévia bloqueia a revisão mesmo com a geração anterior', async t => {
  const { s, id, p } = await validar234(t, 'node -e "console.log(12345)"');
  assert.equal(p.recommendation, 'verify_only');
  const n = s.adapter.created.length;
  await writeFile(join(s.root, 'proj', 'fonte.ts'), 'export const valor = 2;');
  await assert.rejects(s.scheduler.resumePhase(id, { action: 'verify_only',
    requestId: uuid(), expectedAttempt: p.attempt, expectedGeneration: p.generation }));
  assert.equal(s.task().status, 'paused');
  assert.equal(s.adapter.created.length, n);
  assert.equal(s.adapter.continued.length, 0);
});

test('V234 extra: remoção e renomeação pelo comando são categorizadas no delta', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  await writeFile(join(s.root, 'proj', 'velho.txt'), 'a');
  await writeFile(join(s.root, 'proj', 'apagar.txt'), 'b');
  const script = "const fs=require('fs');fs.renameSync('velho.txt','novo.txt');fs.rmSync('apagar.txt');console.log(1)";
  s.scheduler.configureValidation(id, 'node -e ' + Q + script + Q);
  await validarManual(s, id, 1);
  const delta = s.task().lastValidation?.deltaAB;
  assert.deepEqual(delta?.added, ['novo.txt']);
  assert.deepEqual(delta?.removed, ['apagar.txt', 'velho.txt']);
  assert.match(s.task().reason, /novo\.txt/);
  assert.equal(s.task().resume?.pauseCode, 'validation_diverged');
});
test('V234 extra: fonte real e log mudando juntos são ambos listados', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  await writeFile(join(s.root, 'proj', 'fonte.ts'), 'export const a = 1;');
  const script = "const fs=require('fs');fs.appendFileSync('fonte.ts','//x');fs.appendFileSync('gateway.log','x');console.log(1)";
  s.scheduler.configureValidation(id, 'node -e ' + Q + script + Q);
  await validarManual(s, id, 1);
  const delta = s.task().lastValidation?.deltaAB;
  assert.deepEqual(delta?.modified, ['fonte.ts']);
  assert.deepEqual(delta?.added, ['gateway.log']);
  const p = await plan(s, id);
  assert.equal(p.divergedDuring, true);
  assert.match(p.deltaDuring ?? '', /fonte\.ts/);
  assert.match(p.deltaDuring ?? '', /gateway\.log/);
});
test('V234 extra: escrita após a coleta B vira divergência posterior e bloqueia a revisão', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  s.scheduler.configureValidation(id, 'node -e "console.log(7)"');
  await validarManual(s, id, 1);
  await writeFile(join(s.root, 'proj', 'depois.txt'), 'tarde');
  const p = await plan(s, id);
  assert.equal(p.divergedDuring, false);
  assert.equal(p.divergedAfter, true);
  assert.match(p.reasons.join(' '), /O projeto mudou após a validação\./);
  assert.match(p.deltaAfter ?? '', /depois\.txt/);
  assert.ok(p.comparisons.some(line => line.startsWith('B→C: divergiu')));
  assert.equal(p.recommendation, 'validate_only');
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false);
  assert.equal(p.actions.find(a => a.action === 'check_state')?.available, true);
});
test('V234 extra: leitura incompleta suspende a aprovação sem inferir inofensividade', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  const script = "const fs=require('fs');fs.mkdirSync('alvo',{recursive:true});try{fs.symlinkSync('alvo','link','junction')}catch{}console.log(1)";
  s.scheduler.configureValidation(id, 'node -e ' + Q + script + Q);
  await validarManual(s, id, 1);
  assert.equal(s.task().lastValidation?.deltaAB?.readError, 'depois');
  const p = await plan(s, id);
  assert.equal(p.historyAvailable, false);
  assert.match(p.reasons.join(' '), /comparação A→B não foi possível/);
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false);
  assert.equal(s.adapter.continued.length, 0);
});

test('V234 extra: cancelamento durante validate_only cancela e nada é despachado depois', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  const criadas = s.adapter.created.length;
  s.scheduler.configureValidation(id, 'node -e "setTimeout(()=>{},5000)"');
  await phase(s, id, 'validate_only');
  await waitFor('validando', () => s.task().status === 'validating');
  s.scheduler.stopTask(id, 'cancelled');
  await waitFor('cancelada', () => s.task().status === 'cancelled');
  assert.equal(validacoes(s.store, id), 1);
  assert.equal(s.task().lastValidation?.interrupted, true);
  assert.equal(s.adapter.continued.length, 0);
  assert.equal(s.adapter.created.length, criadas);
});
test('V234 extra: clique duplo com o mesmo requestId executa uma única validação', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  s.scheduler.configureValidation(id, comandoLog);
  const pedido = uuid();
  const [a, b] = await Promise.allSettled([phase(s, id, 'validate_only', pedido), phase(s, id, 'validate_only', pedido)]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'fulfilled');
  await waitFor('uma validação', () => s.task().status === 'paused' && validacoes(s.store, id) === 1);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(validacoes(s.store, id), 1, 'replay idempotente não repete o comando');
});
test('V234 extra: falha do comando mostra o código de saída e não promove a prova', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  s.scheduler.configureValidation(id, 'node -e "process.exit(3)"');
  await validarManual(s, id, 1);
  assert.match(s.task().reason, /código de saída 3/);
  assert.equal(s.task().lastValidation?.exitCode, 3);
  const p = await plan(s, id);
  assert.equal(p.validationValid, false);
  assert.match(p.reasons.join(' '), /código de saída 3/);
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false);
  assert.equal(p.actions.find(a => a.action === 'validate_only')?.available, true);
});
test('V234 extra: autonomia total com divergência pausa sem verificador nem executor', async t => {
  const s = await verifying(t, { validationCommand: comandoLog });
  await s.scheduler.tick();
  await waitFor('pausa por divergência', () => s.task().status === 'paused');
  assert.match(s.task().reason, /gateway\.log/);
  assert.equal(s.task().resume?.resumePhase, 'reconciliation');
  assert.equal(s.task().resume?.pauseCode, 'validation_diverged');
  assert.equal(s.adapter.created.length, 1, 'somente o executor foi criado');
  assert.equal(s.adapter.continued.length, 0);
});
test('V234 extra: comando idêntico preserva prova e recorrência; diferente invalida', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  s.scheduler.configureValidation(id, 'node -e "console.log(7)"');
  await validarManual(s, id, 1);
  const saida = s.task().validationOutput;
  s.scheduler.configureValidation(id, 'node -e "console.log(7)"');
  assert.equal(s.task().validationOutput, saida, 'prova intacta');
  assert.equal((await plan(s, id)).recommendation, 'verify_only');
  assert.ok(s.store.events().some(e => e.message.includes('prova e recorrência preservadas')));
  s.scheduler.configureValidation(id, 'node -e "console.log(8)"');
  assert.equal(s.task().validationOutput, '', 'comando diferente invalida a prova');
});
test('V234 extra: retomada clássica e de 8h não contornam a divergência', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  s.scheduler.configureValidation(id, comandoLog);
  await validarManual(s, id, 1);
  const criadas = s.adapter.created.length;
  await s.scheduler.resumeTask(id);
  assert.equal(s.task().status, 'paused');
  assert.match(s.task().reason, /gateway\.log/);
  await s.scheduler.resumeLongRunning(id);
  assert.equal(s.task().status, 'paused');
  assert.equal(s.adapter.continued.length, 0, 'executor não foi chamado');
  assert.equal(s.adapter.created.length, criadas, 'nenhuma sessão nova');
  assert.equal(validacoes(s.store, id), 1, 'nenhuma revalidação por conta própria');
});

test('V234 extra: saída do reconcile libera uma revalidação e a estável encerra a recorrência', async t => {
  const s = await pausaInvalida(t);
  const antes = s.task();
  const id = antes.id;
  s.scheduler.configureValidation(id, comandoLog);
  await validarManual(s, id, 1);
  await validarManual(s, id, 2);
  let p = await plan(s, id);
  assert.equal(p.recommendation, 'reconcile');
  assert.equal(p.recurred, true);
  assert.equal(p.actions.find(a => a.action === 'check_state')?.available, true);
  const antesDaConferencia = validacoes(s.store, id);
  await phase(s, id, 'check_state');
  assert.equal(validacoes(s.store, id), antesDaConferencia, 'conferir estado não executa comando');
  assert.ok(s.store.events().some(e => e.message.startsWith('Conferência de estado registrada (somente leitura):')));
  p = await plan(s, id);
  assert.equal(p.recommendation, 'validate_only', 'uma revalidação explícita liberada');
  assert.equal(p.actions.find(a => a.action === 'validate_only')?.available, true);
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, false, 'conferência nunca abre a revisão');
  s.scheduler.configureValidation(id, 'node -e "console.log(7)"');
  await validarManual(s, id, 3);
  assert.equal(s.task().revalidation?.count, 0, 'validação estável encerra a recorrência');
  assert.equal(s.task().revalidation?.decided, false);
  p = await plan(s, id);
  assert.equal(p.recommendation, 'verify_only');
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 5, costUsd: 0.1 });
  await phase(s, id, 'verify_only');
  await waitFor('conclusão após reconcile', () => s.task().status === 'completed');
  assert.equal(s.task().attempt, antes.attempt);
  assert.equal(s.task().sessionId, antes.sessionId);
  assert.equal(s.adapter.continued.length, 0, 'zero continuações do executor');
});
test('V234 extra: recorrência decidida persiste após reinício do banco', async t => {
  const s = await setup(t);
  const db = join(s.root, 'data', 'recorrencia.sqlite');
  const store = new Store(db);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  const s2 = { ...s, store, scheduler } as Setup;
  const { id } = addTask(store, { verifierModel: 'p/revisor' });
  await scheduler.tick();
  s.adapter.snapshot = finished();
  s.adapter.verifierReply = () => ({ latestResult: 'inválido' });
  await scheduler.tick();
  await waitFor('pausa da revisão', () => store.get(id).status === 'paused');
  scheduler.configureValidation(id, comandoLog);
  await validarManual(s2, id, 1);
  await validarManual(s2, id, 2);
  assert.equal(store.get(id).revalidation?.decided, true);
  store.close();
  const store2 = new Store(db);
  const scheduler2 = new Scheduler(store2, s.adapter, 'opencode', s.root);
  try {
    const p = await scheduler2.resumePlan(id);
    assert.equal(p.recommendation, 'reconcile', 'decisão persiste após reabrir o banco');
    assert.equal(p.recurred, true);
    assert.equal(p.actions.find(a => a.action === 'validate_only')?.available, false);
    assert.equal(p.actions.find(a => a.action === 'check_state')?.available, true);
    assert.ok(store2.validationBaseline(id, store2.get(id).lastValidation!.id), 'índice B persiste');
  } finally { store2.close(); }
});
test('V234 extra: tarefa legada sem histórico conclui na mesma tentativa após validar limpo', async t => {
  const s = await setup(t);
  const db = join(s.root, 'data', 'legada-v234.sqlite');
  const before = new Store(db);
  const { id } = addTask(before, { verifierModel: 'p/revisor', maxAttempts: 0, validationCommand: 'node -e "console.log(1)"' });
  before.update(id, { status: 'paused', attempt: 12, cycles: 2, dispatch: 'sent', sessionId: 'ses_legado', promptId: 'msg_legado',
    result: 'Resultado público\nAUTOPILOT_DONE', validationOutput: 'saída antiga', reason: 'Pausa antiga.',
    verifier: { sessionId: 'ses_revisor', promptId: 'msg_revisor', dispatch: 'done', startedAt: Date.now(), rounds: 3, verdict: 'invalid', reason: 'inválido' } });
  const raw = JSON.parse((before.db.prepare('SELECT data FROM tasks WHERE id = ?').get(id) as { data: string }).data);
  delete raw.resume; delete raw.generation; delete raw.lastValidation; delete raw.revalidation;
  before.db.prepare('UPDATE tasks SET data = ? WHERE id = ?').run(JSON.stringify(raw), id);
  before.close();
  const store = new Store(db);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  const s2 = { ...s, store, scheduler } as Setup;
  try {
    const p1 = await scheduler.resumePlan(id);
    assert.ok(p1.reasons.includes('Histórico de arquivos indisponível nesta versão.'));
    assert.equal(p1.recommendation, 'reconcile');
    assert.equal(p1.actions.find(a => a.action === 'validate_only')?.available, true, 'validação controlada permitida');
    assert.equal(p1.actions.find(a => a.action === 'verify_only')?.available, false);
    const p2 = await scheduler.resumePlan(id);
    assert.equal(p2.recommendation, 'reconcile');
    assert.equal(validacoes(store, id), 0, 'prévia consultada duas vezes não executa comando');
    scheduler.configureValidation(id, 'node -e "console.log(7)"');
    await validarManual(s2, id, 1);
    assert.equal((await scheduler.resumePlan(id)).recommendation, 'verify_only');
    s.adapter.snapshot = finished();
    s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 5, costUsd: 0.1 });
    await phase(s2, id, 'verify_only');
    await waitFor('conclusão legada', () => store.get(id).status === 'completed');
    const done = store.get(id);
    assert.equal(done.attempt, 12, 'tentativa preservada');
    assert.equal(done.sessionId, 'ses_legado', 'sessão preservada');
    assert.equal(done.cycles, 2, 'ciclos preservados');
    assert.match(done.result, /Resultado público/);
    assert.equal(s.adapter.continued.length, 0, 'zero continuações do executor');
    assert.equal(s.adapter.created.length, 1, 'somente a sessão de revisão');
    assert.equal(s.adapter.created[0].supervisionRole, 'verifier');
  } finally { store.close(); }
});

test('V234 extra: relatório concorda com a prévia, sem caminho sensível e sem mudar com truncamento', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  const script = "const fs=require('fs');fs.appendFileSync('.env','x');fs.appendFileSync('gateway.log','x');console.log('y'.repeat(100000))";
  s.scheduler.configureValidation(id, 'node -e ' + Q + script + Q);
  await validarManual(s, id, 1);
  const p = await plan(s, id);
  assert.equal(p.divergedDuring, true, 'truncamento da saída não muda a classificação');
  const server = createApp(s.store, s.scheduler).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const address = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${address.port}/api/tasks/${id}/report`);
    assert.equal(res.status, 200);
    const report = await res.text();
    assert.match(report, /## Estado atual para retomada/);
    assert.match(report, /Horário da consulta: \d{4}-/);
    assert.match(report, /Fase: reconciliation/);
    assert.match(report, /Código de pausa: validation_diverged/);
    assert.match(report, /A→B: divergiu durante a validação/);
    assert.match(report, /gateway\.log/);
    assert.match(report, new RegExp(`Ação permitida \\(recomendação\\): ${p.recommendation}`));
    assert.match(report, /O comando não forneceu casos individuais em formato reconhecido/);
    assert.doesNotMatch(report, /\.env/, 'nenhum caminho sensível aparece');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
test('V234 extra: relatório de revisão já aprovada concorda com a prévia', async t => {
  const s = await pausaInvalida(t);
  const id = s.task().id;
  s.scheduler.configureValidation(id, 'node -e "console.log(7)"');
  await validarManual(s, id, 1);
  s.adapter.verifierReply = () => ({ latestResult: approval, tokens: 5, costUsd: 0.1 });
  await phase(s, id, 'verify_only');
  await waitFor('aprovada', () => s.task().status === 'completed');
  const p = await plan(s, id);
  assert.equal(p.recommendation, 'none');
  const server = createApp(s.store, s.scheduler).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const address = server.address() as { port: number };
    const report = await (await fetch(`http://127.0.0.1:${address.port}/api/tasks/${id}/report`)).text();
    assert.match(report, /## Estado atual para retomada/);
    assert.match(report, /A→B: sem divergência durante a validação/);
    assert.match(report, /Ação permitida \(recomendação\): none/);
    assert.match(report, /Revisão já aprovada/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
test('V234 extra: parecer inválido distingue formato de referência inválida', async t => {
  const formato = await pausaInvalida(t);
  assert.match(formato.task().verifier?.reason ?? '', /fora do formato esperado/);
  assert.match(formato.task().reason, /Último motivo:.*fora do formato esperado/);
  const referencia = await verifying(t);
  referencia.adapter.verifierReply = () => ({ latestResult: approval.replace('Resultado público', 'inventado') });
  await referencia.scheduler.tick();
  await waitFor('referência inválida', () => referencia.task().status === 'paused');
  assert.match(referencia.task().verifier?.reason ?? '', /Referência ou página inválida/);
  assert.equal(referencia.task().verifier?.verdict, 'invalid', 'resposta inválida nunca vira aprovação ou reprovação');
});
test('V234 extra: índice B tem retenção de duas execuções e leitura corrompida é ausente', async t => {
  const s = await setup(t);
  const files = { 'a.txt': { hash: 'h1', size: 1 } };
  s.store.saveValidationBaseline('tarefa', 'exec-1', files);
  s.store.saveValidationBaseline('tarefa', 'exec-2', files);
  s.store.saveValidationBaseline('tarefa', 'exec-3', files);
  assert.equal(s.store.validationBaseline('tarefa', 'exec-1'), undefined, 'mais antiga descartada');
  assert.deepEqual(s.store.validationBaseline('tarefa', 'exec-3'), files);
  s.store.db.prepare("INSERT OR REPLACE INTO validation_baselines VALUES ('tarefa', 'exec-x', 'não-json')").run();
  assert.equal(s.store.validationBaseline('tarefa', 'exec-x'), undefined);
});

const p0Paths = ['cookies-muse.txt', 'metrics_history.jsonl'];
function runtimeInput(task: Task, paths = p0Paths, critical: string[] = []) {
  return { attempt: task.attempt, generation: task.generation ?? 0, paths, critical, confirm: true };
}

for (const [rotulo, arquivos, habilitar, permitir] of [
  ['01 metrica', ['metrics_history.jsonl'], true, true],
  ['02 cookie e metrica', ['cookies-muse.txt', 'metrics_history.jsonl'], true, true],
  ['03 junto com codigo', ['cookies-muse.txt', 'metrics_history.jsonl', 'server.py'], true, false],
  ['04 caminho parecido', ['metrics_history.jsonl.bak'], true, false],
  ['05 sem politica', ['metrics_history.jsonl'], false, false],
  ['06 caminho em outra pasta', ['tests/metrics_history.jsonl'], true, false]
] as const) {
  test('RUNTIME-P0-' + rotulo, async t => {
    const s = await verifying(t, {
      validationCommand: 'node -e "console.log(12345)"',
    });
    const raiz = join(s.root, 'proj');
    await mkdir(join(raiz, 'tests'), { recursive: true });
    for (const f of arquivos) await writeFile(join(raiz, f), 'antes');
    if (habilitar) s.store.update(s.task().id, { runtimePolicy: normalizeRuntime(raiz, p0Paths, []) });
    const antes = s.task();
    let escreveu = false;
    s.adapter.onPoll = async task => {
      if (task.supervisionRole !== 'verifier' || escreveu) return;
      escreveu = true;
      for (const f of arquivos) await writeFile(join(raiz, f), 'depois');
    };
    await s.scheduler.tick();
    await waitFor('parecer ou bloqueio', () =>
      ['paused', 'completed', 'failed'].includes(s.task().status));
    const atual = s.task();
    assert.equal(escreveu, true);
    assert.equal(atual.sessionId, antes.sessionId);
    assert.equal(atual.attempt, antes.attempt);
    assert.equal(s.adapter.continued.length, 0);
    assert.equal(validacoes(s.store, atual.id), 1);
    assert.equal(atual.status, permitir ? 'completed' : 'paused', atual.reason);
    if (permitir) assert.equal(atual.verifier?.verdict, 'approved');
    else assert.equal(atual.resume?.pauseCode, 'workspace_changed');
  });
}

test('RUNTIME-P0-07 prova continua valida apos a coleta manual', async t => {
  const s = await pausaInvalida(t, { maxAttempts: 0 });
  const id = s.task().id;
  const path = join(s.root, 'proj', 'metrics_history.jsonl');
  await writeFile(path, 'antes');
  await s.scheduler.configureRuntime(id, runtimeInput(s.task()));
  s.scheduler.configureValidation(id, 'node -e "console.log(12345)"');
  await phase(s, id, 'validate_only');
  await waitFor('coleta manual', () =>
    s.task().status === 'paused' && validacoes(s.store, id) === 1);
  await writeFile(path, 'depois');
  const p = await plan(s, id);
  assert.equal(p.recommendation, 'verify_only');
  assert.equal(p.actions.find(a => a.action === 'verify_only')?.available, true);
  s.adapter.verifierReply = () => ({ latestResult: approval });
  await phase(s, id, 'verify_only');
  await waitFor('aprovacao', () => s.task().status === 'completed');
  assert.equal(validacoes(s.store, id), 1);
  assert.equal(s.adapter.continued.length, 0);
});

test('RUNTIME-P0-08 conteudo de cookies nunca chega ao parecer', async () => {
  const { buildVerifierPrompt } = await import('../server/verifier');
  const marca = 'DADO_FICTICIO_NAO_PUBLICAR_774';
  const prompt = buildVerifierPrompt({
    objective: 'Conferir mudanca', instructions: '', result: 'feito',
    validationCommand: '', validationOutput: '', revision: 'a'.repeat(64),
    diffsTruncated: false, diffs: [
      { file: 'cookies-muse.txt', patch: '+' + marca },
      { file: 'server.py', patch: '+CODIGO_VISIVEL_774' }
    ]
  });
  assert.equal(prompt.includes('CODIGO_VISIVEL_774'), true);
  assert.equal(prompt.includes(marca), false);
});

for (const [name, reply, verdict] of [
  ['09 aprovação', approval, 'approved'], ['10 reprovação', rejection, 'rejected'], ['11 inválido', '???', 'invalid'],
] as const) test('RUNTIME-P0-' + name + ' na mesma tentativa e sessão', async t => {
  const s = await pausaInvalida(t, { maxInvalidReviews: 1 });
  const { id, sessionId } = s.task();
  const root = join(s.root, 'proj');
  for (const path of p0Paths) await writeFile(join(root, path), 'antes');
  s.store.update(id, { cycles: 3 });
  s.scheduler.configureValidation(id, `node -e "const fs=require('fs');fs.appendFileSync('../runs.txt','1');fs.appendFileSync('metrics_history.jsonl','A-B');console.log(1)"`);
  const input = runtimeInput(s.task());
  const created = s.adapter.created.length;
  const saved = s.task();
  assert.equal((await s.scheduler.configureRuntime(id, { ...input, confirm: false })).changed, true);
  assert.deepEqual(s.task(), saved);
  await s.scheduler.configureRuntime(id, input);
  await assert.rejects(s.scheduler.configureRuntime(id, input), { status: 409 });
  await validarManual(s, id, 1);
  assert.deepEqual(s.task().lastValidation?.runtimeAB, [p0Paths[1]]);
  const before = s.task();
  await s.scheduler.configureRuntime(id, runtimeInput(before, [...p0Paths].reverse()));
  assert.deepEqual(s.task(), before);
  await writeFile(join(root, p0Paths[1]), 'B-C');
  assert.match((await plan(s, id)).comparisons.join(' '), /B→C: Atividade tolerada/);
  s.adapter.onPoll = async task => {
    if (task.supervisionRole !== 'verifier') return;
    for (const path of p0Paths) await writeFile(join(root, path), 'C-D durante o parecer');
  };
  s.adapter.verifierReply = () => ({ latestResult: reply });
  await phase(s, id, 'verify_only');
  await waitFor('parecer', () => s.task().status !== 'verifying');
  assert.equal(s.task().verifier?.verdict, verdict, s.task().reason);
  assert.equal(s.task().attempt, 1);
  assert.equal(s.task().cycles, 3);
  assert.equal(s.task().sessionId, sessionId);
  assert.equal(s.adapter.created.length, created + 1);
  assert.equal(await readFile(join(s.root, 'runs.txt'), 'utf8'), '1');
  assert.equal(validacoes(s.store, id), 1);
  assert.equal(s.adapter.continued.length, 0);
  assert.match(s.task().lastValidation?.reviewComparison ?? '', /cookies-muse.txt, metrics_history.jsonl/);
  if (verdict === 'rejected') assert.match(s.task().verifier?.reason ?? '', /Falta cobertura/);
});

test('RUNTIME-P0-12 prova persiste em SQLite e índice truncado não vale', async t => {
  const s = await pausaInvalida(t);
  const { id } = s.task();
  await writeFile(join(s.root, 'proj', p0Paths[0]), 'inicial');
  await s.scheduler.configureRuntime(id, runtimeInput(s.task()));
  s.scheduler.configureValidation(id, 'node -e "console.log(1)"');
  await validarManual(s, id, 1);
  const db = join(s.root, 'snapshot.sqlite');
  const { backup } = await import('node:sqlite');
  await backup(s.store.db, db);
  const store = new Store(db);
  try {
    const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
    await writeFile(join(s.root, 'proj', p0Paths[0]), 'outra observação');
    assert.equal((await scheduler.resumePlan(id)).recommendation, 'verify_only');
    const policy = store.get(id).runtimePolicy!;
    store.update(id, { runtimePolicy: { ...policy, version: 2 } });
    assert.equal((await scheduler.resumePlan(id)).recommendation, 'reconcile');
    store.update(id, { runtimePolicy: policy });
    store.saveValidationBaseline(id, store.get(id).lastValidation!.id, {});
    assert.equal((await scheduler.resumePlan(id)).recommendation, 'validate_only');
    await scheduler.configureRuntime(id, runtimeInput(store.get(id), []));
    assert.equal(store.get(id).runtimePolicy, null);
    assert.equal(store.get(id).validationOutput, '');
  } finally { store.close(); }
});

test('RUNTIME-P0-13 duas abas, escopo crítico e posição 101', async t => {
  const s = await pausaInvalida(t);
  const { id } = s.task();
  const root = join(s.root, 'proj');
  for (const path of p0Paths) await writeFile(join(root, path), 'antes');
  await s.scheduler.configureRuntime(id, runtimeInput(s.task(), p0Paths, [p0Paths[0]]));
  s.scheduler.configureValidation(id, 'node -e "console.log(1)"');
  const p = await plan(s, id);
  const run = () => s.scheduler.resumePhase(id, { expectedAttempt: p.attempt, expectedGeneration: p.generation,
    requestId: uuid(), action: 'validate_only' });
  const results = await Promise.allSettled([run(), run()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(s.scheduler.configureRuntime(id, runtimeInput(s.task(), [])), { status: 409 });
  await waitFor('uma validação', () => s.task().status === 'paused');
  assert.equal(validacoes(s.store, id), 1);
  await writeFile(join(root, p0Paths[0]), 'crítico mudou');
  assert.equal((await plan(s, id)).recommendation, 'validate_only');
  await writeFile(join(root, p0Paths[0]), 'antes');
  assert.equal((await plan(s, id)).recommendation, 'verify_only');
  await Promise.all(Array.from({ length: 101 }, (_, i) => writeFile(join(root, `arquivo${i}`), 'x')));
  const changed = await plan(s, id);
  assert.equal(changed.recommendation, 'validate_only');
  assert.match(changed.deltaAfter ?? '', /91 nome/);
});

test('RUNTIME-P0-14 segunda página conserva revisão e não repete validação', async t => {
  const s = await verifying(t, { validationCommand: 'node -e "console.log(7)"' });
  const root = join(s.root, 'proj');
  const metric = join(root, p0Paths[1]);
  await writeFile(metric, 'A');
  s.store.update(s.task().id, { runtimePolicy: normalizeRuntime(root, p0Paths, []) });
  let rounds = 0;
  s.adapter.verifierReply = () => ({ latestResult: ++rounds === 1
    ? JSON.stringify({ needsPages: ['RESULT_PAGE_ID'] }) : approval });
  s.adapter.onPoll = async task => {
    if (task.supervisionRole === 'verifier') await writeFile(metric, 'nova coleta ' + rounds);
  };
  await s.scheduler.tick();
  await waitFor('segunda página', () => ['paused', 'completed'].includes(s.task().status));
  assert.equal(s.task().status, 'completed', s.task().reason);
  assert.equal(rounds, 2);
  assert.equal(validacoes(s.store, s.task().id), 1);
  for (const prompt of s.adapter.prompts.values()) assert.ok(prompt.includes(s.task().lastValidation!.hashB!));
});

test('RUNTIME-P0-15 patch protegido fora de prompts, reparo, rotas e notificações', async t => {
  const s = await verifying(t, { maxCycles: 1 });
  const marker = 'DADO_FICTICIO_NAO_PUBLICAR_774';
  const id = s.task().id;
  s.adapter.sessionDetail = async () => ({ ...emptySessionDetail(), diffs: [
    ...p0Paths.map(file => ({ file, patch: '+' + marker, status: 'added' as const, additions: 1, deletions: 0 })),
    { file: 'server.py', patch: '+CODIGO_VISIVEL_774', status: 'added' as const, additions: 1, deletions: 0 },
  ] });
  const sent: string[] = [];
  const alerts = telegramTaskAlerts('fake', 'fake', async (_url, init) => {
    sent.push(String(init?.body));
    return new Response('ok');
  })!;
  const observer = taskStatusObserver(s.store.list(), alerts);
  s.store.onChange = () => observer(s.store.list());
  s.adapter.verifierReply = () => ({ latestResult: rejection });
  await s.scheduler.tick();
  await waitFor('reparo autorizado', () => s.adapter.continued.length === 1);
  assert.ok(sent.length);
  assert.match([...s.adapter.prompts.values()].join(' '), /CODIGO_VISIVEL_774/);
  assert.match(s.adapter.continued[0].text, /server\.py/);
  const server = createApp(s.store, s.scheduler).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
    for (const path of ['state', `tasks/${id}/session`, `tasks/${id}/report`, `tasks/${id}/resume-plan`]) {
      const res = await fetch(`${base}/${path}`);
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.equal(text.includes(marker), false, path);
      if (path.endsWith('/session')) assert.match(text, /CODIGO_VISIVEL_774/);
    }
    assert.equal(JSON.stringify([sent, s.store.events(), s.store.reportEntries(id), s.adapter.continued,
      [...s.adapter.prompts.values()]]).includes(marker), false);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

for (const kind of ['modificado', 'novo', 'removido'] as const) {
  test(`RUNTIME-P0-16 código ${kind} durante a revisão junto com atividade tolerada`, async t => {
    const s = await verifying(t, { validationCommand: 'node -e "console.log(1)"' });
    const root = join(s.root, 'proj');
    await mkdir(join(root, 'tests'));
    const code = ['server.py', 'tests/server.test.py'];
    for (const path of [...p0Paths, ...kind === 'novo' ? [] : code]) await writeFile(join(root, path), 'A');
    s.store.update(s.task().id, { runtimePolicy: normalizeRuntime(root, p0Paths, []) });
    s.adapter.onPoll = async task => {
      if (task.supervisionRole !== 'verifier') return;
      for (const path of p0Paths) await writeFile(join(root, path), 'durante a revisão');
      for (const path of code) {
        if (kind === 'removido') await rm(join(root, path));
        else await writeFile(join(root, path), 'D');
      }
    };
    await s.scheduler.tick();
    await waitFor('parecer descartado', () => s.task().status === 'paused');
    assert.equal(s.task().resume?.pauseCode, 'workspace_changed');
    assert.match(s.task().reason, /server\.py.*tests\/server\.test\.py.*Atividade tolerada/);
    assert.equal((await plan(s, s.task().id)).recommendation, 'validate_only');
    assert.equal(s.adapter.continued.length, 0);
  });
}

test('RUNTIME-P0-17 mudança de política e de instrução invalidam a prova, replay mantém erro', async t => {
  const s = await pausaInvalida(t);
  const { id } = s.task();
  s.scheduler.configureValidation(id, 'node -e "console.log(123)"');
  await validarManual(s, id, 1);
  await s.scheduler.configureRuntime(id, runtimeInput(s.task()));
  assert.equal((await plan(s, id)).recommendation, 'validate_only');
  const stale = { action: 'verify_only' as const, requestId: uuid(),
    expectedGeneration: s.task().generation!, expectedAttempt: s.task().attempt };
  for (let i = 0; i < 2; i++) await assert.rejects(s.scheduler.resumePhase(id, stale), { status: 409 });
  await validarManual(s, id, 2);
  s.store.update(id, { instructionsQueue: [{ id: uuid(), text: 'Outro objetivo', status: 'running', fileName: '', createdAt: Date.now() }] });
  assert.equal((await plan(s, id)).recommendation, 'validate_only');
});

test('RUNTIME-P0-18 8h preserva o executor e a prova após escrita operacional', async t => {
  const s = await pausaInvalida(t);
  const { id } = s.task();
  const path = join(s.root, 'proj', p0Paths[1]);
  await writeFile(path, 'antes');
  await s.scheduler.configureRuntime(id, runtimeInput(s.task()));
  s.scheduler.configureValidation(id, 'node -e "console.log(1)"');
  await validarManual(s, id, 1);
  await writeFile(path, 'nova métrica');
  s.adapter.verifierReply = () => ({ latestResult: approval });
  await s.scheduler.resumeLongRunning(id);
  await waitFor('parecer', () => s.task().status === 'completed');
  assert.equal(validacoes(s.store, id), 1);
  assert.equal(s.adapter.continued.length, 0);
});

test('RUNTIME-P0-19 ingresso no índice Git em D recusa o parecer', async t => {
  const s = await verifying(t, { validationCommand: 'node -e "console.log(1)"' });
  const root = join(s.root, 'proj');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-q');
  await writeFile(join(root, p0Paths[1]), 'a');
  s.store.update(s.task().id, { runtimePolicy: normalizeRuntime(root, [p0Paths[1]], []) });
  s.adapter.onPoll = async task => {
    if (task.supervisionRole === 'verifier') git('add', p0Paths[1]);
  };
  await s.scheduler.tick();
  await waitFor('índice alterado', () => s.task().status === 'paused');
  assert.match(s.task().reason, /rastreado no índice/);
  assert.notEqual(s.task().verifier?.verdict, 'approved');
  assert.equal(validacoes(s.store, s.task().id), 1);
});

test('RUNTIME-P0-20 rollback preserva política, histórico e prova da geração anterior', async t => {
  const s = await pausaInvalida(t, { validationCommand: 'node -e "console.log(1)"' });
  const saved = s.task();
  const history = s.store.reportEntries(saved.id);
  s.store.db.exec(`CREATE TEMP TRIGGER interromper BEFORE INSERT ON events
    BEGIN SELECT RAISE(ABORT, 'interrupção simulada'); END`);
  await assert.rejects(s.scheduler.configureRuntime(saved.id, runtimeInput(saved)), /interrupção simulada/);
  assert.deepEqual(s.task(), saved);
  assert.deepEqual(s.store.reportEntries(saved.id), history);
  assert.equal((await plan(s, saved.id)).recommendation, 'verify_only');
});

test('RUNTIME-P0-21 painel pausado: prévia, botão, relatório e despacho HTTP concordam', async t => {
  const s = await pausaInvalida(t);
  const { id } = s.task();
  const path = join(s.root, 'proj', p0Paths[1]);
  await writeFile(path, 'A');
  s.scheduler.configureValidation(id, 'node -e "console.log(1)"');
  await validarManual(s, id, 1);
  const server = createApp(s.store, s.scheduler).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tasks/${id}`;
  const post = (route: string, body: object) => fetch(base + route, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  async function preview(available: boolean) {
    const before = s.task();
    const created = s.adapter.created.length;
    const p = await (await fetch(base + '/resume-plan')).json() as Awaited<ReturnType<typeof plan>>;
    const action = p.actions.find(a => a.action === 'verify_only');
    const html = renderToStaticMarkup(createElement(ReviewButton, {
      action, primary: p.recommendation === 'verify_only', busy: false, onClick: () => {},
    }));
    assert.equal(html.includes('disabled'), !available);
    assert.equal(html.includes('button primary'), available);
    const report = await (await fetch(base + '/report')).text();
    assert.ok(report.includes(`(recomendação): ${p.recommendation}`));
    assert.deepEqual(s.task(), before);
    assert.equal(s.adapter.created.length, created);
    return { expectedAttempt: p.attempt, expectedGeneration: p.generation, requestId: uuid(), action: 'verify_only' };
  }
  await writeFile(path, 'mudou sem perfil');
  assert.equal((await post('/resume-phase', await preview(false))).status, 409);
  assert.equal((await post('/runtime-policy', runtimeInput(s.task()))).status, 200);
  await validarManual(s, id, 2);
  await writeFile(path, 'mudou sob o perfil');
  s.adapter.verifierReply = () => ({ latestResult: approval });
  assert.equal((await post('/resume-phase', await preview(true))).status, 200);
  await waitFor('revisor HTTP', () => s.task().status === 'completed');
  assert.equal(validacoes(s.store, id), 2);
  assert.equal(s.adapter.continued.length, 0);
});

test('RUNTIME-P0-22 saída bruta de validação redigida em reparo, retry, state, eventos, relatório e Telegram', async t => {
  const s = await setup(t);
  const marker = 'MARCADOR_FICTICIO_774';
  const script = `console.log('api_key=${marker}');console.log('DIAGNOSTICO_UTIL_774 teste X falhou');process.exit(3)`;
  const task = addTask(s.store, { workspace: join(s.root, 'proj'), maxCycles: 1,
    validationCommand: 'node -e ' + Q + script + Q });
  const sent: string[] = [];
  const alerts = telegramTaskAlerts('fake', 'fake', async (_url, init) => {
    sent.push(String(init?.body)); return new Response('ok');
  })!;
  const observer = taskStatusObserver(s.store.list(), alerts);
  s.store.onChange = () => observer(s.store.list());
  await launch(s);
  s.adapter.snapshot = snap({ active: false, outcome: 'succeeded', result: 'feito\nAUTOPILOT_DONE', activityKey: 'done-1' });
  await s.scheduler.tick();
  await waitFor('reparo de validação', () => s.adapter.continued.length === 1);
  const repair = s.adapter.continued[0]!.text;
  assert.equal(repair.includes(marker), false, 'prompt de reparo sem marcador');
  assert.match(repair, /DIAGNOSTICO_UTIL_774/, 'diagnóstico útil preservado no reparo');
  assert.match(repair, /código de saída 3/, 'código de saída preservado no reparo');
  // Registro legado cru no armazenamento privado: vistas e prompts redigem
  // sem mutar o original do qual hashes de prova são calculados.
  s.store.update(task.id, { status: 'failed',
    validationOutput: `api_key=${marker}\nDIAGNOSTICO_UTIL_774`,
    result: `parcial Bearer ${marker}`, reason: `falhou api_key=${marker}`,
    retryContext: `anterior api_key=${marker}\nDIAGNOSTICO_UTIL_774` });
  s.store.event(task.id, `evento api_key=${marker}`, 'error');
  const prompt = initialPrompt(s.store.get(task.id));
  assert.equal(prompt.includes(marker), false, 'prompt do executor/retry sem marcador');
  assert.match(prompt, /DIAGNOSTICO_UTIL_774/);
  const server = createApp(s.store, s.scheduler).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
    const state = await (await fetch(base + '/state')).text();
    assert.equal(state.includes(marker), false, '/api/state e eventos sem marcador');
    assert.match(state, /DIAGNOSTICO_UTIL_774/, 'diagnóstico útil preservado no state');
    const report = await (await fetch(`${base}/tasks/${task.id}/report`)).text();
    assert.equal(report.includes(marker), false, 'relatório sem marcador');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  assert.equal(JSON.stringify(sent).includes(marker), false, 'Telegram sem marcador');
  assert.ok(s.store.get(task.id).validationOutput.includes(marker),
    'armazenamento privado original não foi mutado pela vista');
});

for (const changedSource of [false, true]) test('Perfil do projeto durante C→D, mudança de fonte = ' + changedSource, async t => {
  const s = await pausaInvalida(t, { maxAttempts: 0 });
  const { id, sessionId, attempt } = s.task();
  const root = join(s.root, 'proj');
  const journal = join(root, 'turns_journal.jsonl');
  await writeFile(journal, '{}');
  await writeFile(join(root, 'server.py'), 'antes');
  const input = { ...runtimeInput(s.task(), [...p0Paths, 'turns_journal.jsonl']), scope: 'task' as const, confirm: false };
  const preview = await s.scheduler.configureRuntime(id, input);
  assert.ok(preview.previewId);
  await s.scheduler.configureRuntime(id, { ...input, confirm: true, previewId: preview.previewId });
  s.scheduler.configureValidation(id, 'node -e "console.log(12345)"');
  await validarManual(s, id, 1);
  await writeFile(journal, 'depois');
  assert.equal((await plan(s, id)).recommendation, 'verify_only');
  s.adapter.verifierReply = () => ({ latestResult: approval });
  s.adapter.onPoll = async task => {
    if (task.supervisionRole !== 'verifier') return;
    await writeFile(journal, 'outra rodada');
    if (changedSource) await writeFile(join(root, 'server.py'), 'depois');
  };
  await phase(s, id, 'verify_only');
  await waitFor('decisão final', () => ['completed', 'paused'].includes(s.task().status));
  assert.equal(s.task().status, changedSource ? 'paused' : 'completed');
  assert.equal(s.task().sessionId, sessionId);
  assert.equal(s.task().attempt, attempt);
  assert.equal(s.adapter.continued.length, 0);
  assert.equal(validacoes(s.store, id), 1);
});

async function sevenRequests(t: TestContext, vote: string, manual = false, oversized = false) {
  const s = await verifying(t, {instructionsMarkdown:'k'.repeat(24000)});
  const diff = {file:'a.ts', patch:'+'+'x'.repeat(400000), additions:1, deletions:0, status:'added' as const};
  s.adapter.sessionDetail = async () => ({...emptySessionDetail(),diffs:[diff]});
  if (manual) {
    s.adapter.verifierReply = () => ({latestResult:'inválido'});
    await s.scheduler.tick();
    await waitFor('pausa antes da ação avulsa', () => s.task().status === 'paused');
    s.adapter.sent = [];
  }
  const requested = new Set<string>();
  s.adapter.verifierReply = () => {
    const prompt = s.adapter.sent.at(-1)!.text;
    const ids = [...prompt.matchAll(/^([0-9a-f]{64}) a\.ts:/gm)].map(m=>m[1]);
    const next = ids.find(id=> !requested.has(id));
    if (requested.size >= 7 || !next) return { latestResult: vote };
    const batch = oversized && requested.size === 6 ? ids.filter(id => !requested.has(id)).slice(0,13) : [next];
    requested.add(next);
    return {latestResult:JSON.stringify({version:2,needsPages:batch})};
  };
  if (manual) await phase(s,s.task().id,'verify_only');
  else await s.scheduler.tick();
  await waitFor('decisão após 7 pedidos', () => ['paused','completed','failed'].includes(s.task().status) || !!s.adapter.continued.length);
  assert.equal(requested.size,7);
  assert.deepEqual(s.adapter.sent.slice(0,7).map(m=>m.text.match(/^--- /gm)?.length),Array(7).fill(32));
  return {...s,requested};
}

test('L7 sete pedidos distintos com 32 páginas e zero pendências chegam à decisão',async t=>{
  const s=await sevenRequests(t,approval);
  assert.equal(s.task().status,'completed',JSON.stringify({status:s.task().status,code:s.task().resume?.pauseCode,
    reason:s.task().reason,pending:s.task().verifier?.evidence?.pending,rounds:s.task().verifier?.rounds,
    calls:s.adapter.sent.length,noGain:s.task().resume?.review?.evidenceCollections}));
  assert.equal(s.adapter.sent.length,8);
  assert.equal(new Set(s.adapter.sent.map(m=>m.sessionId)).size,1);
  const last=s.adapter.sent.at(-1)!.text;
  assert.match(last,/Última rodada de decisão/);
  assert.ok(last.includes([...s.requested].at(-1)!));
  assert.doesNotMatch(last,/needsPages|Solicite de 1 a 12/);
  assert.equal(s.adapter.continued.length,0);
});

test('L7 veto válido da decisão final vai ao executor uma única vez', async t => {
  const s = await sevenRequests(t, rejection);
  assert.equal(s.task().status, 'running');
  assert.equal(s.adapter.continued.length, 1);
  assert.equal(s.adapter.continued[0].task.sessionId, s.executor.sessionId);
  assert.match(s.adapter.continued[0].text, /Teste o caso vazio/);
  assert.equal(s.adapter.sent.length, 8);
});

test('L7 verificação avulsa distingue teto de rodadas de repetição e preserva o executor', async t => {
  const s = await sevenRequests(t, rejection, true);
  assert.equal(s.task().status, 'paused');
  assert.equal(s.task().resume?.pauseCode, 'verifier_round_limit');
  assert.equal(s.task().resume?.review?.evidenceCollections, 0);
  assert.equal(s.adapter.sent.length, 7);
  assert.equal(s.adapter.continued.length, 0);
});

test('L7 nunca decide com um lote final parcial', async t => {
  const s = await sevenRequests(t, approval, false, true);
  assert.equal(s.task().status, 'paused');
  assert.equal(s.task().resume?.pauseCode, 'verifier_round_limit');
  assert.match(s.task().reason, /excede 12/);
  assert.equal(s.adapter.sent.length, 7);
  assert.equal(s.adapter.continued.length, 0);
});

test('L7 uma nova solicitação na decisão final não dispara uma nona chamada', async t => {
  const s = await sevenRequests(t, JSON.stringify({needsPages:['RESULT_PAGE_ID']}));
  assert.equal(s.task().status, 'paused');
  assert.match(s.task().reason, /rodada final/);
  assert.equal(s.adapter.sent.length, 8);
  assert.equal(s.adapter.continued.length, 0);
});

test('L7 painel e SQLite distinguem novas e repetidas sem serializar os IDs das páginas', async t => {
  const s = await sevenRequests(t, approval);
  const events = s.store.diagnosticEvents(s.task().id).map(row => JSON.parse(row.data));
  const reads = events.filter(e => e.operation === 'parse_reply');
  assert.equal(reads.length, 8);
  assert.equal(reads[0].pages.novel, 32);
  assert.equal(reads[1].pages.novel, 1);
  assert.equal(reads[6].pages.freshRequests, 1);
  assert.equal(reads[7].pages.final, true);
  assert.equal(reads[7].pages.decision, 'approved');
  assert.deepEqual(reads.map(e => e.round), events.filter(e => e.operation === 'compare_workspace').map(e => e.round));
  const html = renderToStaticMarkup(createElement(TaskActivity, {task:s.task(),events:s.store.events()}));
  assert.match(html, /31 reenviadas/);
  assert.match(html, /Limite de rodadas atingido/);
  for (const id of s.requested) assert.ok(!(JSON.stringify(events) + html).includes(id));
});

import { missionOverview, parseRules, prepareMission, rememberVote, saveBook, verifyMatrix } from '../server/mission';
import { validateSeries } from '../server/validator';
import { link } from 'node:fs/promises';
const oneRule = 'Isolamento entre históricos | isolation.py#prova';
const twoCommands = '@checks-v1\nnode -e "console.log(654321)"\nnode -e "console.log(321654)"';
test('matriz mantém código fora do último patch e exige prova nova na mesma sessão', async t => {
  const s = await pausaInvalida(t,{ validationCommand:twoCommands });
  const old = s.task(), id = old.id;
  await writeFile(join(s.root,'proj','isolation.py'),'def prova():\n    assert a != b\n');
  await s.scheduler.configureMission(id,oneRule,old.generation!);
  assert.equal(s.task().validationOutput,'');
  assert.equal(s.task().sessionId,old.sessionId);
  await assert.rejects(s.scheduler.configureMission(id,'',old.generation!));
  const count = s.adapter.sent.length;
  s.adapter.verifierReply = () => {
    const prompt = s.adapter.sent.at(-1)!.text;
    const references = [['@fonte/isolation.py','assert a != b'],['validacao.txt','654321']].map(([path,quote]) => {
      const line = prompt.split('\n').find(l => l.startsWith('--- ') && l.endsWith(' '+path));
      return {path,quote,pageId:line?.match(/[0-9a-f]{64}/)?.[0]};
    });
    return {latestResult:JSON.stringify({approved:true,justification:'Comprovado.',gaps:[],references,
      checks:[{id:'R1',status:'met',refs:[0]}]})};
  };
  await phase(s,id,'continue');
  await waitFor('decisão da matriz',()=>['paused','completed'].includes(s.task().status));
  assert.equal(s.task().status,'completed',s.task().reason);
  assert.equal(s.adapter.sent.length,count+1);
  assert.match(s.adapter.sent.at(-1)!.text,/321654/);
  assert.equal(s.task().attempt,old.attempt);
  assert.equal(missionOverview(s.store,s.task()).history.at(-1)?.rows[0].status,'met');
});
test('matriz recusa travessia, arquivos privados, exclusões, links e fonte divergente', async t => {
  const s = await setup(t), root = join(s.root,'proj');
  const task = {...addTask(s.store),missionRules:oneRule};
  for (const p of ['../a.ts','a/../b.py','secret.py','nul.py','sessions.json','x:code.py','**.py','a/.env.py'])
    assert.throws(()=>parseRules('Item | '+p,task));
  assert.throws(()=>parseRules(oneRule,{...task,evidenceExclusions:['isolation.py']}));
  await writeFile(join(root,'isolation.py'),'antes');
  const rev = runtimeRevision(root);
  await writeFile(join(root,'isolation.py'),'agora');
  assert.throws(()=>prepareMission(s.store,task,root,rev));
  await link(join(root,'isolation.py'),join(root,'outra.py'));
  assert.throws(()=>prepareMission(s.store,task,root,runtimeRevision(root)));
});
test('matriz associa citações, detecta repetição e invalida só as pistas alteradas após reabrir SQLite', async t => {
  // Close the active SQLite handle before setup's cleanup removes the directory on Windows.
  let active: Store | undefined;
  t.after(() => active?.close());
  const s = await setup(t), root = join(s.root,'proj'), path = join(s.root,'teste.db');
  const rules = oneRule + '\nHistórico | history.ts';
  const db = active = new Store(path);
  const task = db.update(addTask(db).id,{missionRules:rules,verifier:{rounds:1,dispatch:'done',sessionId:'review',promptId:'prompt',startedAt:Date.now()}});
  await writeFile(join(root,'isolation.py'),'assert a != b');
  await writeFile(join(root,'history.ts'),'const x = 1');
  const mission = prepareMission(db,task,root,runtimeRevision(root))!;
  saveBook(db,task,mission.book);
  db.close();
  active = undefined;
  const next = active = new Store(path);
  assert.equal(next.get(task.id).missionRules,rules);
  const read = ()=>prepareMission(next,next.get(task.id),root,runtimeRevision(root))!;
  const references = [{path:'@fonte/isolation.py',quote:'assert a != b',pageId:'a'.repeat(64)},
    {path:'@fonte/history.ts',quote:'const x = 1',pageId:'b'.repeat(64)}, {path:'validacao.txt',quote:'passed',pageId:'c'.repeat(64)}];
  const checks = [{id:'R1',status:'met' as const,refs:[0]}, {id:'R2',status:'met' as const,refs:[1]}];
  const vote = {approved:true,checks,references};
  verifyMatrix(read(),vote);
  assert.throws(()=>verifyMatrix(read(),{...vote,checks:[]}));
  assert.throws(()=>verifyMatrix(read(),{...vote,checks:[checks[0],checks[0]]}));
  assert.throws(()=>verifyMatrix(read(),{...vote,references:references.slice(0,2)}));
  assert.throws(()=>verifyMatrix(read(),{...vote,checks:[checks[0],{...checks[1],refs:[0]}]}));
  const pending = [{...checks[0],status:'gap' as const},checks[1]];
  for (const expected of [false,false,true]) assert.equal(rememberVote(next,task,read(),pending),expected);
  await writeFile(join(root,'isolation.py'),'assert a != b\nassert c != d');
  const changed = read();
  assert.match(changed.instruction,/R1 .*fontes alteradas/);
  assert.match(changed.instruction,/R2 .*histórico: met/);
  assert.match(changed.instruction,/começa em L2/);
  assert.equal(rememberVote(next,task,changed,pending),false);
  const other = [checks[0],{...checks[1],status:'gap' as const}];
  assert.equal(rememberVote(next,task,read(),other),false);
  assert.equal(rememberVote(next,task,read(),pending),false);
  assert.equal(rememberVote(next,task,read(),other),true);
  assert.equal(missionOverview(next,{...task,attempt:task.attempt+1}).history.length,0);
  assert.equal(missionOverview(next,{...task,validationCommand:'outro'}).history.length,0);
});
test('matriz série conserva saídas separadas e interrompe no primeiro erro',async t=>{
  const s=await setup(t), action = (cmd:string) => validateSeries(cmd,s.root,new AbortController().signal);
  const run=await action((twoCommands+'\nnode -e "process.exit(6)"\nnode -e "console.log(9999)"').replaceAll('\n','\r\n'));
  assert.equal(run.ok,false);
  assert.equal(run.exitCode,6);
  assert.equal(run.series?.planned,4);
  assert.deepEqual(run.series?.steps.map(step=>step.exitCode),[0,0,6]);
  assert.match(run.output,/654321[\s\S]*321654[\s\S]*3\/4/);
  assert.doesNotMatch(run.output,/9999/);
  assert.equal((await action('@checks-v1\n\nnode -e "console.log(9)"')).ok,false);
  assert.equal((await validateSeries(twoCommands,s.root,AbortSignal.abort())).ok,false);
});
import { MissionPanel, museRules } from '../src/mission-panel';
test('matriz do Muse tem seis critérios e só habilita edição na pausa',async t=>{
  const s=await setup(t),task=addTask(s.store);
  assert.equal(parseRules(museRules,task).items.length,6);
  const html=renderToStaticMarkup(createElement(MissionPanel,{task,load:async()=>({history:[]}),save:async()=>{}}));
  assert.match(html,/Modelo Muse/);
  assert.match(html,/textarea[^>]*disabled/);
});
test('matriz limita cobrança só de evidência com fontes estáveis e preserva o veto',async t=>{
  const s=await pausaInvalida(t,{validationCommand:'node -e "console.log(12345)"'});
  const task=s.task(),id=task.id;
  await writeFile(join(s.root,'proj','isolation.py'),'def prova(): pass');
  await s.scheduler.configureMission(id,oneRule,task.generation!);
  s.adapter.verifierReply=()=>({latestResult:JSON.stringify({approved:false,justification:'Falta trecho',gaps:['Falta trecho'],
    checks:[{id:'R1',status:'evidence',refs:[]}],references:[]})});
  await phase(s,id,'continue');
  await waitFor('pausa sem reparo',()=>s.task().status==='paused'||s.adapter.continued.length>0);
  assert.equal(s.task().resume?.pauseCode,'mission_evidence');
  assert.equal(s.task().verifier?.verdict,'rejected');
  assert.equal(s.adapter.continued.length,0);
  assert.equal((await s.scheduler.resumePlan(id)).recommendation,'verify_only');
  assert.equal(s.task().verifier?.matrixDecision,'evidence');
});
test('matriz recupera prova de isolamento após alteração só na continuidade e pede decisão na mesma sessão',async t=>{
  const s=await pausaInvalida(t,{validationCommand:'node -e "console.log(8675309)"'});
  const task=s.task(),id=task.id, root=join(s.root,'proj');
  await writeFile(join(root,'isolation.py'),'def prova():\n    assert left != right');
  await writeFile(join(root,'continuity.py'),'def proximo(): pass');
  await s.scheduler.configureMission(id,oneRule+'\nContinuidade | continuity.py#proximo',task.generation!);
  const sessions:string[]=[];
  s.adapter.verifierReply=()=>{
    const {text,sessionId}=s.adapter.sent.at(-1)!;
    sessions.push(sessionId);
    const turn=sessions.length;
    const refs=[['@fonte/isolation.py','assert left != right'],['validacao.txt','8675309']];
    if(turn>1) refs.push(['@fonte/continuity.py','assert previous_id']);
    const references=refs.map(([path,quote])=>({path,quote,pageId:text.split('\n').find(l=>l.startsWith('--- ')&&l.endsWith(' '+path))?.match(/[0-9a-f]{64}/)?.[0]}));
    return {latestResult:JSON.stringify({approved:turn===3,justification:'Confira os dois pontos.',gaps:turn===3?[]:['Confira o trecho.'],references,
      checks:[{id:'R1',status:turn===2?'evidence':'met',refs:turn===2?[]:[0]},{id:'R2',status:turn===1?'gap':'met',refs:turn===1?[]:[2]}]})};
  };
  await phase(s,id,'continue');
  await waitFor('reparo de continuidade',()=>s.adapter.continued.length===1);
  await writeFile(join(root,'continuity.py'),'def proximo():\n    assert previous_id');
  s.adapter.snapshot=finished('a2');
  await s.scheduler.tick();
  await waitFor('última decisão',()=>['paused','completed'].includes(s.task().status)||s.adapter.continued.length>1);
  assert.equal(s.task().status,'completed',s.task().reason);
  assert.equal(sessions.length,3);
  assert.equal(sessions[1],sessions[2]);
  assert.equal(s.adapter.continued.length,1);
  assert.match(s.adapter.sent.at(-1)!.text,/Última rodada de decisão/);
  assert.match(s.adapter.sent.at(-1)!.text,/R1 .*histórico: met/);
  assert.match(s.adapter.sent.at(-1)!.text,/R2 .*fontes alteradas/);
  assert.equal(missionOverview(s.store,s.task()).history.length,2);
});

async function evidenceFixture(t:TestContext) {
  const s=await pausaInvalida(t,{validationCommand:twoCommands});
  const {id,generation}=s.task();
  const file=join(s.root,'proj','isolation.py');
  await writeFile(file,'def prova():\n    pass\n'+'# outra linha de contexto\n'.repeat(670)
    +'def test_prova_final():\n    assert numero_de_entregas == 1\n');
  await s.scheduler.configureMission(id,oneRule,generation!);
  return {...s,id,file};
}
const pendingOnly=JSON.stringify({approved:false,justification:'Falta uma asserção visível.',
  gaps:['Verificar a entrega única.'],checks:[{id:'R1',status:'evidence',refs:[]}],references:[]});

test('provas 4971 | retoma veto manual anterior usando matriz SQLite sem repetir validação nem executor',async t=>{
  const s=await evidenceFixture(t);
  await phase(s,s.id,'validate_only');
  await waitFor('validação avulsa',()=>s.task().status==='paused');
  const execution=s.task().lastValidation!.id;
  s.adapter.verifierReply=()=>({latestResult:pendingOnly});
  await phase(s,s.id,'verify_only');
  await waitFor('veto avulso',()=>s.task().status==='paused');
  assert.equal(s.task().resume?.pauseCode,'mission_evidence');
  assert.doesNotMatch(s.adapter.sent.at(-1)!.text,/assert numero_de_entregas/);
  // Simulate the original paused record without adding new decision metadata.
  const paused=s.task();
  s.store.update(s.id,{verifier:{...paused.verifier!,matrixDecision:undefined,evidenceFocus:undefined},
    resume:{...paused.resume!,pauseCode:'verifier_rejected_manual'}});
  const plan=await s.scheduler.resumePlan(s.id);
  assert.equal(plan.recommendation,'verify_only');
  assert.match(plan.reasons.join(' '),/Faltam provas/);
  const calls=s.adapter.sent.length;
  await phase(s,s.id,'continue');
  await waitFor('prova insuficiente',()=>s.task().status==='paused'||s.adapter.continued.length>0);
  assert.equal(s.adapter.sent.length,calls+1);
  assert.match(s.adapter.sent.at(-1)!.text,/@extra\/isolation.py/);
  assert.match(s.adapter.sent.at(-1)!.text,/assert numero_de_entregas/);
  assert.equal(s.task().lastValidation!.id,execution);
  assert.equal(s.adapter.continued.length,0);
  assert.equal(s.task().status,'paused');
  assert.equal(s.task().cycles,paused.cycles);
  assert.equal(s.task().sessionId,paused.sessionId);
  await writeFile(s.file,'# mudança real na fonte');
  assert.equal((await s.scheduler.resumePlan(s.id)).recommendation,'validate_only');
});

test('provas 4971 | amplia uma vez, aceita citação real da nova fonte e termina na mesma revisão',async t=>{
  const s=await evidenceFixture(t);
  const calls=s.adapter.sent.length;
  s.adapter.verifierReply=()=>{
    if (s.adapter.sent.length===calls+1) return {latestResult:pendingOnly};
    const {text}=s.adapter.sent.at(-1)!;
    const references=[['@extra/isolation.py','assert numero_de_entregas == 1'],['validacao.txt','321654']].map(([path,quote])=>({
      path,quote,pageId:text.split('\n').find(l=>l.startsWith('--- ') && l.endsWith(' '+path))?.match(/[0-9a-f]{64}/)?.[0]}));
    return {latestResult:JSON.stringify({approved:true,justification:'Prova conferida.',gaps:[],references,
      checks:[{id:'R1',status:'met',refs:[0]}]})};
  };
  await phase(s,s.id,'continue');
  await waitFor('aprovação ou bloqueio',()=>['completed','paused'].includes(s.task().status)||s.adapter.continued.length>0);
  assert.equal(s.task().status,'completed',s.task().reason);
  assert.equal(s.adapter.sent.length,calls+2);
  assert.equal(s.adapter.sent.at(-1)!.sessionId,s.adapter.sent.at(-2)!.sessionId);
  assert.equal(s.adapter.continued.length,0);
});

test('provas 4971 | falta persistente pausa após um complemento, sem conceder aprovação',async t=>{
  const s=await evidenceFixture(t);
  const calls=s.adapter.sent.length;
  s.adapter.verifierReply=()=>({latestResult:pendingOnly});
  await phase(s,s.id,'continue');
  await waitFor('pausa por provas',()=>s.task().status==='paused'||s.adapter.continued.length>0);
  assert.equal(s.adapter.sent.length,calls+2);
  assert.equal(s.task().verifier?.verdict,'rejected');
  assert.equal(s.task().resume?.pauseCode,'mission_evidence');
  assert.equal(s.adapter.continued.length,0);
});

test('provas 4971 | defeito concreto em parecer misto ainda inicia reparo',async t=>{
  const s=await evidenceFixture(t);
  const task=s.task();
  await s.scheduler.configureMission(s.id,oneRule+'\nContinuidade | isolation.py',task.generation!);
  s.adapter.verifierReply=()=>({latestResult:JSON.stringify({approved:false,justification:'Há falha real.',gaps:['Falha de continuidade.'],
    references:[],checks:[{id:'R1',status:'evidence',refs:[]},{id:'R2',status:'gap',refs:[]}]})});
  await phase(s,s.id,'continue');
  await waitFor('reparo real',()=>s.adapter.continued.length>0||s.task().status==='paused');
  assert.equal(s.adapter.continued.length,1);
  assert.match(s.adapter.continued[0].text,/R2 gap/);
});

test('provas 4971 | cinco comandos deixam cinco resultados de saída em um único registro',async t=>{
  const commands=Array.from({length:5},(_,i)=>'node -e "console.log('+ (5000+i)+')"');
  const s=await pausaInvalida(t,{validationCommand:['@checks-v1',...commands].join('\n')});
  const entries=s.store.reportEntries(s.task().id).filter(entry=>entry.kind==='validation');
  assert.equal(entries.length,1);
  assert.equal(entries[0].result.series?.planned,5);
  assert.deepEqual(entries[0].result.series?.steps.map(step=>step.exitCode),[0,0,0,0,0]);
  assert.match(s.task().validationOutput,/\[5\/5\] saída 0/);
});

test('provas 4971 | recorte de outro item ou texto inventado não vale como prova',async t=>{
  const s=await evidenceFixture(t), root=join(s.root,'proj');
  await writeFile(join(root,'outro.py'),'assert teste_secundario');
  const task={...s.task(),missionRules:oneRule+'\nRequisito B | outro.py'};
  const m=prepareMission(s.store,task,root,runtimeRevision(root),['R1'])!;
  const extra=m.sources.find(p=>p.path==='@extra/isolation.py');
  assert.ok(extra);
  assert.equal(m.sources.some(p=>p.path==='@extra/outro.py'),false);
  const references=[{path:extra.path,quote:'assert numero_de_entregas == 1',pageId:'d'.repeat(64)},
    {path:'validacao.txt',quote:'passed',pageId:'e'.repeat(64)}];
  const checks=[{id:'R1',status:'met' as const,refs:[0]},{id:'R2',status:'met' as const,refs:[0]}];
  assert.throws(()=>verifyMatrix(m,{approved:true,checks,references}),/citação/);
  references[0].quote='assert inventado';
  assert.throws(()=>verifyMatrix(m,{approved:false,checks:[checks[0],{...checks[1],status:'evidence'}],references}),/citação/);
});

import { validateReferences } from '../server/verifier';
function examples5051() {
  return 'def prova():\n    pass\n'+'# contexto inicial\n'.repeat(850) + Array.from({length:36},(_,i)=>
    '@pytest.mark.parametrize("v", [1, 2])\ndef test_paralelo_'+i+'(v):\n    # '+'Q'.repeat(480)+'\n    assert entrega_'+i+' == 1\n\n').join('');
}
test('5051 | alterna trechos após veto sem avançar por prévia ou página não entregue',async t=>{
  const s=await evidenceFixture(t), root=join(s.root,'proj');
  await writeFile(s.file,examples5051());
  await s.scheduler.configureMission(s.id,oneRule+' | isolation.py#paralelo',s.task().generation!);
  const inventory=runtimeRevision(root);
  const task={...s.task(),verifier:{rounds:12,dispatch:'done' as const,startedAt:1,sessionId:'sid',promptId:'pid'}};
  const read=()=>prepareMission(s.store,task,root,inventory,['R1'])!;
  const get=(m:ReturnType<typeof read>)=>m.sources.find(p=>p.path==='@extra/isolation.py')!;
  const first=read(), extra=get(first);
  assert.ok(extra && extra.body.includes('assert entrega_'));
  assert.equal(get(read()).body,extra.body);
  const rows=[{id:'R1',status:'evidence' as const,refs:[]}];
  rememberVote(s.store,task,first,rows,[]);
  assert.equal(get(read()).body,extra.body);
  rememberVote(s.store,task,read(),rows,[extra]);
  const second=get(read());
  assert.ok(second && second.body!==extra.body);
  assert.ok(!second.blocks?.some(b=>extra.blocks?.some(a=>a.key===b.key)));
  assert.equal(missionOverview(s.store,task).history.at(-1)?.excerpts,extra.blocks?.length);
  const changed=await readFile(s.file,'utf8');
  await writeFile(s.file,changed.replace('assert entrega_1 == 1','assert entrega_1 == 2'));
  assert.throws(read);
});

test('5051 | índice não comprova conteúdo, pedido de página válida traz código citável e confere versão',async t=>{
  const s=await evidenceFixture(t),root=join(s.root,'proj');
  await writeFile(s.file,examples5051());
  const inv=runtimeRevision(root);
  const mission=prepareMission(s.store,s.task(),root,inv,['R1'])!;
  const input={mission,objective:'Conferir entrega',instructions:'Teste de isolamento',result:'AUTOPILOT_DONE',
    validationCommand:'teste',validationOutput:'validação passou',diffs:[],diffsTruncated:false,revision:inv.hash};
  const delivery=verifierEvidence(input);
  assert.equal(delivery.counts.pending,0);
  const page=delivery.available.find(p=>p.path==='@bloco/isolation.py')!;
  const block=mission.sources.find(s=>s.path===page.path && s.blocks?.[0].offset===page.start)!.blocks![0];
  const prompt=buildVerifierPrompt(input,delivery);
  const quote=block.body.match(/assert entrega_\d+ == 1/)![0];
  assert.ok(prompt.includes(block.name) && !prompt.includes(quote));
  assert.ok(!delivery.pages.some(p=>p.id===page.id));
  const run=delivery.pages.find(p=>p.path==='validacao.txt')!;
  const vote={approved:true,justification:'Conferido',gaps:[],checks:[{id:'R1',status:'met' as const,refs:[0]}],
    references:[{path:page.path,pageId:page.id,quote},{path:run.path,pageId:run.id,quote:'validação passou'}]};
  assert.throws(()=>validateReferences(vote,input,delivery));
  const selected=verifierEvidence({...input,needsPages:[page.id]});
  assert.ok(selected.pages.find(p=>p.id===page.id)?.text.includes(quote));
  assert.ok(validateReferences(vote,input,selected).approved);
  assert.throws(()=>verifierEvidence({...input,revision:'outra',needsPages:[page.id]}));
  assert.throws(()=>verifierEvidence({...input,needsPages:['a'.repeat(64)]}));
});

test('5051 | tarefa pausada pede função só por ID e consegue aprovação sem chamar o executor',async t=>{
  const s=await evidenceFixture(t);
  await writeFile(s.file,examples5051());
  await phase(s,s.id,'validate_only');
  await waitFor('fim da validação',()=>s.task().status==='paused');
  const before=s.task().lastValidation!.id;
  s.adapter.verifierReply=()=>({latestResult:pendingOnly});
  await phase(s,s.id,'verify_only');
  await waitFor('veto',()=>s.task().status==='paused');
  assert.match(s.task().verifier?.reason ?? '',/Verificar a entrega única/);
  const calls=s.adapter.sent.length;
  let chosen='';
  s.adapter.verifierReply=()=>{
    const text=s.adapter.sent.at(-1)!.text;
    if(!chosen) {
      chosen=text.match(/^([0-9a-f]{64}) @bloco\/isolation\.py:.*test_paralelo_/m)?.[1] ?? '';
      return {latestResult:JSON.stringify({version:2,needsPages:[chosen]})};
    }
    const start=text.indexOf('--- '+chosen);
    const quote=text.slice(start).match(/assert entrega_\d+ == 1/)?.[0];
    const ref=text.match(/^--- \*?([a-f0-9]{64}) \d+-\d+ validacao\.txt/m)?.[1];
    return {latestResult:JSON.stringify({approved:true,justification:'Conferido',gaps:[],checks:[{id:'R1',status:'met',refs:[0]}],
      references:[{path:'@bloco/isolation.py',pageId:chosen,quote},{path:'validacao.txt',pageId:ref,quote:'321654'}]})};
  };
  await phase(s,s.id,'verify_only');
  await waitFor('decisão por bloco',()=>['completed','paused'].includes(s.task().status));
  assert.equal(s.task().status,'completed',s.task().reason);
  assert.equal(s.adapter.sent.length,calls+2);
  assert.equal(s.adapter.continued.length,0);
  assert.equal(s.task().lastValidation!.id,before);
});

test('5051 | seis etapas retêm as três linhas de diagnóstico e cabem em uma página',async t=>{
  const s=await setup(t);
  const cmd='node -e "console.log(String(0).repeat(4500))"';
  const probe='node -e "for(const x of [1,2,3])console.log(x,String(0).repeat(490))"';
  const validationCommand=['@checks-v1',...Array(5).fill(cmd),probe].join('\n');
  const result=await validateSeries(validationCommand,s.root,new AbortController().signal);
  assert.equal(result.ok,true);
  assert.equal(result.series?.steps.length,6);
  const tail=result.output.split('[6/6]')[1];
  for(const n of [1,2,3])assert.ok(tail.includes(n+' '+'0'.repeat(490)));
  const delivery=verifierEvidence({objective:'Ensaio',instructions:'',result:'ok',validationCommand,validationOutput:result.output,
    revision:'r',diffs:[],diffsTruncated:false});
  assert.equal(delivery.pages.filter(p=>p.path==='validacao.txt').length,1);
  assert.ok(result.output.length<16000);
});

test('5051 | índice inicial é opcional, limitado e não envia os corpos automaticamente',async t=>{
  const s=await evidenceFixture(t),root=join(s.root,'proj');
  await writeFile(s.file,examples5051());
  const inv=runtimeRevision(root),mission=prepareMission(s.store,s.task(),root,inv,[])!;
  assert.ok(!mission.sources.some(p=>p.path.startsWith('@extra/')));
  const input={mission,objective:'Entrega',instructions:'',result:'ok',validationCommand:'teste',
    validationOutput:'ok',revision:inv.hash,diffs:[],diffsTruncated:false};
  const delivery=verifierEvidence(input);
  const index=delivery.available.filter(p=>p.path.startsWith('@bloco/'));
  assert.ok(index.length>0 && index.length<=48);
  assert.equal(delivery.counts.pending,0);
  assert.ok(!delivery.pages.some(p=>p.path.startsWith('@bloco/')));
  assert.ok(!buildVerifierPrompt(input,delivery).includes('assert entrega_30 == 1'));
});
