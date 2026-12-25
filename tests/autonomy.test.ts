import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { initialPrompt, type Adapter, type AutoResolveResult, type SessionSnapshot } from '../server/adapter';
import { Scheduler } from '../server/scheduler';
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

test('verificador ignora resultado cumulativo, tenta três sessões e pausa sem veredito válido', async t => {
  const s = await verifying(t);
  s.adapter.verifierReply = task => ({ result: approval, latestResult: task.verifier!.rounds === 1 ? 'inválido' : approval.replace('Resultado público', 'inventado') });
  await s.scheduler.tick();
  await waitFor('inválido', () => s.task().status === 'paused');
  assert.equal(s.adapter.readOnly.size, 3);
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

test('restart verifying preserva verificador e provas e repete somente a revisão', async t => {
  const s = await setup(t);
  const db = join(s.root, 'data', 'restart.sqlite');
  const before = new Store(db);
  const { id } = addTask(before, { verifierModel: 'p/revisor' });
  before.update(id, { status: 'verifying', attempt: 1, dispatch: 'sent', sessionId: 'ses_x', promptId: 'msg_x', startedAt: Date.now(),
    result: 'Resultado público\nAUTOPILOT_DONE',
    verifier: { sessionId: 'ses_antiga', promptId: 'msg_antiga', dispatch: 'sent', startedAt: Date.now(), rounds: 1 } });
  before.close();
  const store = new Store(db);
  const scheduler = new Scheduler(store, s.adapter, 'opencode', s.root);
  s.adapter.snapshot = finished();
  s.adapter.verifierReply = () => ({ latestResult: approval });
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
    assert.deepEqual(s.adapter.interrupted, ['ses_antiga']);
    await new Promise(resolve => setImmediate(resolve));
    scheduler.resumeQueue();
    await scheduler.resumeTask(id);
    await waitFor('revisão repetida', () => store.get(id).status === 'completed');
    const done = store.get(id);
    assert.notEqual(done.verifier?.sessionId, 'ses_antiga', 'nova sessão de revisão');
    assert.equal(done.verifier?.rounds, 2, 'orçamento de rodadas preservado e incrementado');
    assert.equal(done.verifier?.verdict, 'approved');
    assert.equal(done.result, 'Resultado público\nAUTOPILOT_DONE');
    assert.deepEqual(s.adapter.continued, [], 'executor não recebeu nenhum ciclo');
    assert.equal(s.adapter.created.length, 1, 'somente a sessão de revisão foi criada');
    assert.equal(s.adapter.created[0].supervisionRole, 'verifier');
    assert.ok(s.adapter.readOnly.has(s.adapter.created[0].sessionId!));
  } finally {
    await scheduler.shutdown();
    store.close();
  }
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
async function phase(s: Setup, id: string, action: 'continue' | 'verify_only' | 'validate_only' | 'new_session',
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
  await rm(join(s.root, 'proj'), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  const p = await plan(s, id);
  assert.equal(p.workspaceChecked, true);
  assert.ok(p.workspaceError, 'erro de leitura explícito');
  assert.equal(p.workspaceChanged, null, 'leitura falhando não confirma mudança');
  await assert.rejects(phase(s, id, 'verify_only'), { status: 409 });
  assert.equal(s.adapter.created.length, 4, 'nenhuma sessão nova criada pela tentativa');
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
