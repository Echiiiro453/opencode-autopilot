import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Store } from "../server/store";
import { Supervisor } from "../server/supervisor";
import { SupervisedStore, digest } from "../server/supervised-store";
import { auditSources, backupProject, contained, restoreFile, revision } from "../server/supervised-files";
import { changeSet, selectForReview } from "../server/etapas-evidence";
import { parseCases, decideAudit, addRequirements, parseReply, planSchema } from "../server/supervised-protocol";
import { telegramAlerts } from "../server/telegram";
import { defaultSupervisedLimits, strategyMetrics, reportedUsage, type SupervisedQueue, type Requirement, type Evidence } from "../shared/supervised";
import type { Adapter, SessionSnapshot } from "../server/adapter";
import type { Task } from "../shared/types";
import { Scheduler } from "../server/scheduler";
import { createApp } from "../server/app";

const content = "Corrija o timeout e faça testes sintéticos de sucesso, timeout e resposta inválida. Rode também os testes de regressão.";
const proposal = { source: "Corrija o timeout", kind: "obligation" as const, acceptance: "Timeout segue o contrato", verification: "review" as const, caseNames: [] };
class Fake implements Adapter {
  created: { task: Task; readOnly: boolean }[] = [];
  prompts: { task: Task; text: string }[] = [];
  outputs = new Map<string, string>();
  sessions = new Set<string>();
  interrupted: string[] = [];
  hold = false;
  extra: Partial<SessionSnapshot> = {};
  reply: (task: Task, text: string) => string = () => "";
  async health() { return "fake"; }
  async create(task: Task, options?: { readOnly: boolean }) {
    assert.ok(!this.sessions.has(task.sessionId!), "sessao criada duas vezes");
    this.sessions.add(task.sessionId!); this.created.push({ task, readOnly: !!options?.readOnly });
  }
  async send(_task: Task) {}
  async sendText(task: Task, text: string) {
    if (this.outputs.has(task.promptId!)) return;
    this.prompts.push({ task, text }); this.outputs.set(task.promptId!, this.reply(task, text));
  }
  async inspect(task: Task): Promise<SessionSnapshot> {
    const exists = this.sessions.has(task.sessionId!);
    const received = this.outputs.has(task.promptId!);
    return {
      exists, active: exists && this.hold, received, promptReceived: received, outcome: received ? "succeeded" : undefined,
      tokens: this.prompts.filter(p => p.task.sessionId === task.sessionId).length * 50, costUsd: 0.01,
      activityKey: task.promptId ?? "", result: "", latestResult: this.outputs.get(task.promptId!) ?? "",
      awaitingInput: false, completedTurnIds: received ? [task.promptId!] : [], ...this.extra,
    };
  }
  async interrupt(task: Task) { this.interrupted.push(task.sessionId!); this.hold = false; }
}
async function setup(t: TestContext, count = 1, realTests = false) {
  const root = await mkdtemp(join(tmpdir(), "autopilot-supervised-"));
  const workspace = join(root, "gateway");
  await mkdir(workspace);
  await writeFile(join(workspace, "gateway.js"), 'export const timeout = "TIMEOUT";\n');
  const file = join(root, "state.sqlite");
  const store = new Store(file);
  const fake = new Fake();
  const engine = new Supervisor(store, fake, root, false, true, join(root, "backups"));
  const q: SupervisedQueue = {
    id: randomUUID(), name: "Gateway", workspace, status: "running", commands: [],
    limits: { ...defaultSupervisedLimits, maxCorrections: 0, maxNoProgress: 0 },
    objectiveLimits: { ...defaultSupervisedLimits }, createdAt: Date.now(), startedAt: Date.now(), reason: "",
  };
  if (realTests) {
    await writeFile(join(workspace, "gateway.test.mjs"), `import{test}from'node:test';import assert from'node:assert/strict';import{timeout}from'./gateway.js';test('timeout sintetico',()=>assert.equal(timeout,'TIMEOUT'));`);
    q.commands = [{ id: "synthetic", parser: "tap", command: `"${process.execPath}" --test --test-reporter=tap gateway.test.mjs` }];
  }
  engine.db.saveQueue(q);
  const objectives = engine.db.add(q, Array.from({ length: count }, (_, i) => ({ path: `${String.fromCharCode(65 + i)}.md`, content, watchSource: false })));
  fake.reply = task => {
    const o = engine.db.objective(task.id);
    if (task.supervisionRole === "planning") return JSON.stringify({ requirements: [proposal], ambiguity: "" });
    if (task.supervisionRole === "coverage") return JSON.stringify({ omissions: [], ambiguity: "", verdicts: [] });
    if (task.supervisionRole === "executing") return "Timeout corrigido.\nAUTOPILOT_AUDIT";
    return JSON.stringify({ omissions: [], ambiguity: "", verdicts: o.requirements.map(r => ({
      requirementId: r.id, approved: true, justification: "Contrato verificado no arquivo.", evidenceIds: o.evidence.filter(e => e.valid).map(e => e.id),
      references: [{ path: "gateway.js", quote: 'export const timeout = "TIMEOUT";',
        pageId: engine.db.delivery(task.promptId!).pages.find(p => p.path === "gateway.js")!.id }],
    })) });
  };
  t.after(async () => {
    await engine.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, workspace, file, store, fake, engine, q, objectives };
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function until(s: Setup, check: () => boolean, max = 120) {
  for (let i = 0; i < max; i++) {
    if (check()) return;
    await s.engine.tick();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail("Condição não atingida: " + JSON.stringify(s.engine.db.state().objectives.map(o => ({ status: o.status, phase: o.phase, reason: o.reason, evidence: o.evidence.at(-1), audit: o.audits.at(-1) }))));
}
const done = (s: Setup, index = 0) => s.engine.db.objective(s.objectives[index].id);

test("supervisionado: A/B/C, D adicionado durante A; sessões únicas, ordem e contexto anterior", async t => {
  const s = await setup(t, 3);
  await s.engine.tick();
  s.engine.db.add(s.q, [{ path: "D.md", content, watchSource: false }]);
  await until(s, () => s.engine.db.state().objectives.every(o => o.status === "completed"));
  const executions = s.fake.prompts.filter(p => p.task.supervisionRole === "executing");
  assert.deepEqual(executions.map(p => p.task.title.split(" · ")[0]), ["A.md", "B.md", "C.md", "D.md"]);
  assert.equal(new Set(executions.map(p => p.task.sessionId)).size, 4);
  assert.match(executions[1].text, /Estado: completed/);
  assert.ok(s.fake.created.filter(c => c.task.supervisionRole !== "executing").every(c => c.readOnly));
  assert.ok(s.fake.created.filter(c => c.task.supervisionRole === "executing").every(c => !c.readOnly));
  assert.equal(s.store.list().length, 0, "nenhuma tarefa clássica criada");
  await s.engine.tick();
  assert.equal(s.engine.db.queue(s.q.id).status, "waiting");
});

test("supervisionado: segunda leitura recupera pedido em prosa sem permitir remoção do requisito inicial", async t => {
  const s = await setup(t);
  const original = s.fake.reply;
  s.fake.reply = (task, text) => {
    if (task.supervisionRole === "coverage" && done(s).requirements.length === 1) return JSON.stringify({
      omissions: [{ ...proposal, source: "Rode também os testes de regressão.", acceptance: "Revisar contrato de regressão" }], ambiguity: "", verdicts: [],
    });
    return original(task, text);
  };
  await until(s, () => done(s).status === "completed");
  assert.equal(done(s).requirements.length, 2);
  assert.equal(done(s).requirements[0].id, "R001");
  assert.equal(s.fake.prompts.filter(p => p.task.supervisionRole === "coverage").length, 2);
});

test("supervisionado: sucesso sem sintéticos mantém A aberta e B aguardando mesmo com auditora otimista", async t => {
  const s = await setup(t, 2);
  s.engine.db.saveQueue({ ...s.q, commands: [{ id: "synthetic", command: `"${process.execPath}" -e "process.exit(0)"`, parser: "tap" }] });
  const original = s.fake.reply;
  s.fake.reply = (task, text) => task.supervisionRole === "planning" ? JSON.stringify({
    requirements: [{ ...proposal, verification: "test", testCommandId: "synthetic", caseNames: ["sucesso", "timeout", "resposta inválida"] }], ambiguity: "",
  }) : original(task, text);
  await until(s, () => done(s).status === "paused", 3000);
  assert.equal(done(s, 1).status, "pending");
  assert.equal(done(s).requirements[0].status, "pending");
  assert.ok(done(s).evidence.every(e => !e.valid && e.cases.length === 0));
  assert.equal(s.fake.created.filter(c => c.task.supervisionRole === "executing").length, 1, "correções usam a mesma executora");
});

test("supervisionado: teste sintético real pelo backend produz evidência vinculada e relatório", async t => {
  const s = await setup(t, 1, true);
  const original = s.fake.reply;
  s.fake.reply = (task, text) => task.supervisionRole === "planning" ? JSON.stringify({
    requirements: [{ ...proposal, verification: "test", testCommandId: "synthetic", caseNames: ["timeout sintetico"] }], ambiguity: "",
  }) : original(task, text);
  await until(s, () => done(s).status === "completed", 5000);
  const o = done(s), evidence = o.evidence[0];
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.valid, true);
  assert.deepEqual(evidence.cases, [{ name: "timeout sintetico", status: "passed" }]);
  assert.deepEqual(o.requirements[0].evidenceIds, [evidence.id]);
  assert.equal(evidence.afterRevision, o.revision);
  assert.match(await readFile(join(s.workspace, ".autopilot", "objectives", o.id, "REPORT.md"), "utf8"), /Concl|completed/);
});

test("supervisionado: casos ignorados, zero casos, nomes errados e revisão velha não validam requisito", async t => {
  const s = await setup(t);
  const o = done(s);
  const requirement: Requirement = { ...proposal, id: "R001", verification: "test", testCommandId: "synthetic", caseNames: ["timeout"], status: "pending", evidenceIds: [] };
  const current = revision(s.workspace);
  const evidence: Evidence = { id: "ev", commandId: "synthetic", command: "node --test", startedAt: 1, endedAt: 2,
    revision: current.hash, afterRevision: current.hash, exitCode: 0, cases: [], output: "", valid: true, reason: "" };
  const delivery = selectForReview({ changeSet: changeSet(current, current, s.workspace), requirements: [],
    validationEvidence: [], document: "", budget: 20_000 });
  const reply = { omissions: [], ambiguity: "", verdicts: [{ requirementId: "R001", approved: true, justification: "Afirmação",
    evidenceIds: ["ev"], references: [{ path: "gateway.js", quote: "TIMEOUT",
      pageId: delivery.pages.find(p => p.path === "gateway.js")!.id }] }] };
  for (const patch of [
    { cases: [] }, { cases: [{ name: "timeout", status: "skipped" as const }] },
    { cases: [{ name: "outro", status: "passed" as const }] },
    { cases: [{ name: "timeout", status: "passed" as const }], revision: "antiga" },
  ]) {
    assert.equal(decideAudit({ ...o, requirements: [requirement], evidence: [{ ...evidence, ...patch }] },
      reply, current, delivery, "audit").audit.decision, "correct");
  }
  assert.equal(parseCases("ok 1 - timeout # SKIP indisponível", "tap")[0].status, "skipped");
  assert.deepEqual(parseCases("0 tests passed", "vitest"), []);
});

test("supervisionado: alteração depois do teste invalida evidência e repete suíte antes da auditoria", async t => {
  const s = await setup(t, 1, true);
  await until(s, () => done(s).phase === "auditing", 5000);
  const previous = done(s).evidence[0].id;
  await writeFile(join(s.workspace, "novo.js"), "export const added = true;\n");
  await s.engine.tick();
  assert.equal(done(s).phase, "testing");
  assert.equal(done(s).evidence[0].valid, false);
  await until(s, () => done(s).status === "completed", 5000);
  assert.equal(done(s).evidence.find(e => e.id === previous)?.valid, false);
  assert.equal(done(s).evidence.length, 2);
});

test("supervisionado: pausa durante consulta da auditoria impede conclusão e início de B", async t => {
  const s = await setup(t, 2);
  await until(s, () => done(s).phase === "auditing" && done(s).runs.at(-1)?.dispatch === "sent");
  const inspect = s.fake.inspect.bind(s.fake);
  s.fake.inspect = async task => {
    if (task.supervisionRole === "auditing") s.engine.pauseQueue(s.q.id);
    return inspect(task);
  };
  await s.engine.tick();
  await s.engine.tick();
  assert.equal(done(s).status, "paused");
  assert.equal(done(s, 1).status, "pending");
  assert.equal(done(s).audits.length, 0);
});

test("supervisionado: mesmo parecer inválido três vezes pausa, contadores e orçamento persistem", async t => {
  const s = await setup(t);
  s.fake.reply = () => "isto não é JSON";
  await until(s, () => done(s).status === "paused");
  assert.equal(done(s).noProgress, 3);
  const usage = reportedUsage([done(s)]);
  assert.ok(usage.tokens > 0);
  assert.throws(() => s.engine.controlObjective(done(s).id, "resume"), /Edite os limites/);
  s.engine.editLimits(s.q.id, { maxNoProgress: 0 }, done(s).id);
  s.engine.controlObjective(done(s).id, "resume");
  assert.equal(done(s).noProgress, 3);
  assert.deepEqual(reportedUsage([done(s)]), usage);
});

test("supervisionado: compactação e 15 turnos restauram contexto; eventos duplicados não repetem lembrete", async t => {
  const s = await setup(t);
  await until(s, () => done(s).phase === "executing" && done(s).runs.at(-1)?.dispatch === "sent");
  s.fake.hold = true;
  s.fake.extra = { compactionId: "compact-1", completedTurnIds: Array.from({ length: 15 }, (_, i) => `turn-${i}`), contextPercent: 80 };
  const count = s.fake.prompts.length;
  await s.engine.tick();
  assert.equal(s.fake.prompts.length, count + 1);
  assert.match(s.fake.prompts.at(-1)!.text, /Corrija o timeout/);
  assert.match(s.fake.prompts.at(-1)!.text, /R001/);
  await s.engine.tick();
  assert.equal(s.fake.prompts.length, count + 1);
  assert.match(done(s).checkpoint?.reason ?? "", /75%/);
});

test("supervisionado: hash congelado, arquivo de origem alterado e checkboxes manuais não concedem aprovação", async t => {
  const s = await setup(t);
  const o = done(s);
  await writeFile(join(s.workspace, "A.md"), content);
  s.engine.db.update(o.id, { watchSource: true });
  await s.engine.tick();
  await writeFile(join(s.workspace, "A.md"), "Nova versão do objetivo.");
  const view = join(s.workspace, ".autopilot", "objectives", o.id);
  await writeFile(join(view, "TODO.md"), "- [x] Todos os requisitos concluídos");
  await s.engine.tick();
  assert.equal(done(s).sourceChanged, true);
  assert.equal(done(s).content, content);
  assert.equal(done(s).contentHash, digest(content));
  assert.notEqual(done(s).status, "completed");
  assert.equal(done(s).requirements.length, 0);
});

test("supervisionado: duas conexões ao SQLite não podem reservar o mesmo projeto", async t => {
  const s = await setup(t, 2);
  const store2 = new Store(s.file);
  try {
    const db2 = new SupervisedStore(store2);
    assert.equal(s.engine.db.claim(s.q, done(s)), true);
    assert.equal(db2.claim(s.q, done(s)), false);
    assert.equal(db2.claim(s.q, done(s, 1)), false);
    s.engine.db.release(s.q, done(s));
    assert.equal(db2.claim(s.q, done(s)), true);
    db2.release(s.q, done(s));
  } finally { store2.close(); }
});

test("supervisionado: dois processos vivos disputam B, apenas um obtém a reserva", async t => {
  const s = await setup(t, 2);
  s.engine.db.update(done(s).id, { status: "completed" });
  const worker = fileURLToPath(new URL("./fixtures/supervised-claim.ts", import.meta.url));
  const children = [1, 2].map(() => fork(worker, [s.file, s.q.id, done(s, 1).id], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"],
  }));
  try {
    const messages = await Promise.all(children.map(async child => {
      const [message] = await once(child, "message");
      return message as { claimed: boolean };
    }));
    assert.equal(messages.filter(m => m.claimed).length, 1);
    await Promise.all(children.map(async child => {
      const exit = once(child, "exit"); child.send("release"); await exit;
    }));
  } finally { children.forEach(child => { if (child.exitCode === null) child.kill(); }); }
});

test("supervisionado: auditoria final recupera omissão, devolve pendência e somente depois libera B", async t => {
  const s = await setup(t, 2);
  const original = s.fake.reply;
  s.fake.reply = (task, text) => {
    if (task.id === done(s).id && task.supervisionRole === "auditing" && done(s).requirements.length === 1) {
      const result = JSON.parse(original(task, text));
      result.omissions = [{ ...proposal, source: "resposta inválida", acceptance: "Revisar tratamento de resposta inválida" }];
      return JSON.stringify(result);
    }
    return original(task, text);
  };
  await until(s, () => done(s).corrections === 1);
  assert.equal(done(s, 1).status, "pending");
  assert.equal(done(s).requirements.length, 2);
  assert.equal(done(s).requirements[1].status, "pending");
  await until(s, () => done(s).status === "completed");
  assert.equal(done(s).audits.length, 2);
  assert.equal(s.fake.prompts.filter(p => p.task.id === done(s).id && p.task.supervisionRole === "executing").length, 2);
});

test("supervisionado: permissão pendente não é autoaprovada e métricas ausentes aparecem indisponíveis", async t => {
  const s = await setup(t);
  await until(s, () => done(s).runs.at(-1)?.dispatch === "sent");
  s.fake.extra = { awaitingInput: true, tokensAvailable: false, costAvailable: false };
  await s.engine.tick();
  assert.equal(done(s).status, "running");
  assert.match(done(s).reason, /permissão/);
  const usage = reportedUsage([done(s)]);
  assert.equal(usage.tokensAvailable, false);
  assert.equal(usage.costAvailable, false);
});

test("supervisionado: entrega incerta pausa antes de enviar outra mensagem e reconciliacao salva consumo", async t => {
  const s = await setup(t);
  await until(s, () => done(s).runs.at(-1)?.dispatch === "created");
  s.fake.sendText = async () => { throw new Error("transporte indisponivel"); };
  await s.engine.tick();
  assert.equal(done(s).stopRequested, "paused");
  await s.engine.tick();
  assert.equal(done(s).status, "paused");
  assert.equal(s.fake.prompts.length, 0);
  assert.equal(s.fake.interrupted.length, 1);
});

test("supervisionado: reinício após A reserva B uma única vez e preserva sessões", async t => {
  const s = await setup(t, 2);
  await until(s, () => done(s).status === "completed");
  const count = s.fake.created.length;
  // Simulate owner exit, reopen the DB and run a new engine.
  const store2 = new Store(s.file);
  const engine2 = new Supervisor(store2, s.fake, s.root, false, true, join(s.root, "backups"));
  const original = s.engine;
  s.engine = engine2;
  try {
    await until(s, () => done(s, 1).status === "completed");
    assert.equal(s.fake.created.length, count + 4);
    assert.equal(s.fake.created.filter(c => c.task.id === s.objectives[1].id && c.task.supervisionRole === "executing").length, 1);
  } finally { await engine2.shutdown(); store2.close(); s.engine = original; }
});

test("supervisionado: restart com envio confirmado consulta sessão sem recriar/repetir prompt", async t => {
  const s = await setup(t);
  await until(s, () => done(s).phase === "executing" && done(s).runs.at(-1)?.dispatch === "sent");
  const before = s.fake.prompts.length, sessions = s.fake.created.length;
  s.engine.db.release(s.q, done(s));
  const store2 = new Store(s.file);
  const engine = new Supervisor(store2, s.fake, s.root, false, true, join(s.root, "backups"));
  try {
    await engine.tick();
    assert.equal(s.fake.created.length, sessions);
    assert.equal(s.fake.prompts.length, before);
    assert.equal(engine.db.objective(done(s).id).phase, "testing");
    engine.db.release(s.q, done(s));
  } finally { store2.close(); }
});

test("supervisionado: pausa global ganha da reserva; cancelar/pular não conta conclusão", async t => {
  const s = await setup(t, 2);
  s.store.paused = true;
  await s.engine.tick();
  assert.equal(done(s).status, "pending");
  s.engine.controlObjective(done(s).id, "cancel");
  assert.equal(s.engine.db.queue(s.q.id).status, "paused");
  assert.throws(() => s.engine.controlObjective(done(s).id, "skip"), /motivo/);
  s.engine.controlObjective(done(s).id, "skip", "Objetivo substituído por nova versão.");
  assert.equal(done(s).status, "skipped");
  s.store.paused = false;
  s.engine.resumeQueue(s.q.id);
  await until(s, () => done(s, 1).status === "completed");
  assert.equal(s.engine.db.state().objectives.filter(o => o.status === "completed").length, 1);
});

test("supervisionado: limite de planejamento bloqueia chamadas; zero desliga e edição preserva consumo", async t => {
  const s = await setup(t);
  s.engine.editLimits(s.q.id, { maxTokens: 20 }, done(s).id);
  await until(s, () => done(s).status === "paused");
  assert.equal(s.fake.prompts.length, 1);
  assert.ok(reportedUsage([done(s)]).tokens >= 50);
  s.engine.editLimits(s.q.id, { maxTokens: 0 }, done(s).id);
  s.engine.controlObjective(done(s).id, "resume");
  await until(s, () => done(s).status === "completed");
  assert.ok(reportedUsage([done(s)]).tokens >= 250);
});

test("supervisionado: backup original e restauração seletiva preservam trabalho do usuário", async t => {
  const s = await setup(t);
  const original = await readFile(join(s.workspace, "gateway.js"), "utf8");
  const o = done(s), baseline = backupProject(s.workspace, join(s.root, "backups"), o);
  s.engine.db.update(o.id, { baseline });
  await writeFile(join(s.workspace, "gateway.js"), "alteração da tarefa");
  assert.throws(() => restoreFile(s.workspace, join(s.root, "backups"), done(s), "gateway.js", "errado"), /mudou/);
  restoreFile(s.workspace, join(s.root, "backups"), done(s), "gateway.js", digest("alteração da tarefa"));
  assert.equal(await readFile(join(s.workspace, "gateway.js"), "utf8"), original);
  assert.throws(() => contained(s.workspace, "../escape"), /inválido/);
  assert.throws(() => contained(s.workspace, "..\\escape"), /inválido/);
});

test("supervisionado: API idempotente, múltiplos arquivos, reorder, nova execução deliberada e validação de entrada", async t => {
  const s = await setup(t);
  const scheduler = new Scheduler(s.store, s.fake, "opencode", s.root);
  const server = createApp(s.store, scheduler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}/api/supervised${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const input = { requestId: randomUUID(), rigorous: true, dualReview: true, leadModel: "p/lead", name: "Fila HTTP", workspace: s.workspace,
      files: ["one.md", "two.md"].map(path => ({ path, content })) };
    const one = await post("/queues", input), two = await post("/queues", input);
    assert.equal(one.status, 201); assert.equal(two.status, 201);
    const first = await one.json(), second = await two.json();
    assert.equal(first.queue.id, second.queue.id);
    assert.equal(first.queue.rigorous, true);
    assert.equal(first.queue.dualReview, true);
    assert.equal(first.queue.leadModel, "p/lead");
    assert.equal((await post("/queues", { ...input, requestId: randomUUID(), rigorous: false })).status, 400);
    assert.equal((await post("/queues", { ...input, name: "Mudou" })).status, 409);
    const pending = first.objectives.map((o: { id: string }) => o.id).reverse();
    assert.equal((await post(`/queues/${first.queue.id}/reorder`, { ids: pending })).status, 200);
    assert.deepEqual(scheduler.supervisor.db.state().objectives.filter(o => o.queueId === first.queue.id).map(o => o.id), pending);
    assert.equal((await post(`/queues/${first.queue.id}/files`, { requestId: randomUUID(), files: input.files })).status, 201);
    assert.equal(scheduler.supervisor.db.state().objectives.filter(o => o.queueId === first.queue.id).length, 4);
    assert.equal((await post("/queues", { ...input, requestId: randomUUID(), files: [{ path: "../x.md", content }] })).status, 400);
    assert.equal((await post("/queues", { ...input, requestId: randomUUID(), files: [{ path: "empty.md", content: "" }] })).status, 400);
    assert.equal((await post("/queues", { ...input, requestId: randomUUID(), files: [{ path: "binary.md", content: content + "\0" }] })).status, 400);
    const large = "# Objetivo grande\n" + "ç".repeat(300_000) + "\nFIM";
    const largeResponse = await post("/queues", { ...input, requestId: randomUUID(), files: [{ path: "grande.md", content: large }] });
    assert.equal(largeResponse.status, 201);
    const largeQueue = await largeResponse.json();
    assert.equal(scheduler.supervisor.db.objective(largeQueue.objectives[0].id).content, large);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("supervisionado: requisitos sem fonte literal ou comando cadastrado são rejeitados", async t => {
  const s = await setup(t);
  assert.throws(() => addRequirements(done(s), [{ ...proposal, source: "não existe no original" }], s.q), /trecho literal/);
  assert.throws(() => addRequirements(done(s), [{ ...proposal, verification: "test", caseNames: [] }], s.q), /casos nomeados/);
  const captured = auditSources(s.workspace, revision(s.workspace));
  assert.ok(captured.sources["gateway.js"]);
});

test("protocolo: JSON quase válido de modelo real é recuperado; lixo continua rejeitado", () => {
  const valid = JSON.stringify({ requirements: [{ ...proposal }], ambiguity: "" });
  // Prosa em volta do JSON.
  assert.deepEqual(parseReply(`Claro! Aqui está:\n${valid}\nQualquer coisa depois.`, planSchema).requirements.length, 1);
  // Cerca markdown com texto depois.
  assert.deepEqual(parseReply(`\`\`\`json\n${valid}\n\`\`\`\nObrigado.`, planSchema).requirements.length, 1);
  // Vírgula pendurada no fim e dentro do array.
  const trailing = `{"requirements":[${JSON.stringify(proposal)},],"ambiguity":"",}`;
  assert.deepEqual(parseReply(trailing, planSchema).requirements.length, 1);
  // Aspas tipográficas como delimitadores.
  const quoted = `{“requirements”:[{“source”:“Corrija o timeout”,“kind”:“obligation”,“acceptance”:“ok”,“verification”:“review”,“caseNames”:[]}],“ambiguity”:“”}`;
  assert.deepEqual(parseReply(quoted, planSchema).requirements.length, 1);
  // Quebra de linha crua dentro de string.
  const escaped = '{"requirements":[{"source":"linha um\\nlinha dois real","kind":"obligation","acceptance":"ok","verification":"review","caseNames":[]}],"ambiguity":""}';
  assert.deepEqual(parseReply(escaped.replace("\\n", "\n"), planSchema).requirements.length, 1);
  // JSON estragado de verdade segue falhando com o erro original.
  assert.throws(() => parseReply('{"requirements":[ broke', planSchema), /JSON|Unexpected|position/i);
});

test("comando obrigatório só com SKIP bloqueia até um objetivo de revisão manual", async t => {
  const s = await setup(t, 2, true);
  await writeFile(join(s.workspace, "gateway.test.mjs"), "import {test} from 'node:test'; test.skip('timeout', () => {});");
  await until(s, () => done(s).evidence.some(e => e.endedAt), 5000);
  const evidence = done(s).evidence[0];
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.valid, false);
  assert.match(evidence.reason, /ignorados/);
  await until(s, () => done(s).corrections > 0);
  assert.equal(done(s, 1).status, "pending");
});

test("modelos por etapa, memória limitada, consumo por requisito e avisos após conclusão", async t => {
  const s = await setup(t, 5);
  s.engine.db.saveQueue({ ...s.q, plannerModel: "p/plan", model: "p/code", reviewerModel: "p/check" });
  const alerts: string[] = [];
  s.engine.notifyObjective = async o => { alerts.push(o.status); };
  await until(s, () => done(s, 4).status === "completed", 300);
  for (const {task} of s.fake.created) {
    assert.equal(task.model, task.supervisionRole === "planning" ? "p/plan" : task.supervisionRole === "executing" ? "p/code" : "p/check");
  }
  const history = done(s, 4).previousReport;
  assert.doesNotMatch(history, /# A\.md/);
  for (const file of ["B", "C", "D"]) assert.ok(history.includes("# " + file + ".md"));
  assert.match(history, /Timeout corrigido/);
  assert.deepEqual(alerts, Array(5).fill("completed"));
  const state = s.engine.db.publicState();
  const [row] = strategyMetrics(state);
  assert.equal(row.validated, 5);
  assert.equal(row.perRequirement, 200);
  state.objectives[0].runs[0].tokens = null;
  assert.equal(strategyMetrics(state)[0].perRequirement, null);
});

test("Telegram opcional só envia posição e estado", async () => {
  assert.equal(telegramAlerts(undefined, "42"), undefined);
  const calls: unknown[] = [];
  const notify = telegramAlerts("fake", "42", async (_, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response("ok");
  })!;
  await notify({ position: 2, status: "running" });
  await notify({ position: 2, status: "blocked" });
  assert.deepEqual(calls, [{ chat_id: "42", text: "Autopilot · Objetivo 2 · bloqueado" }]);
});

test("rigoroso: planos independentes, microtarefas isoladas e veto cego com correção direcionada", async t => {
  const s = await setup(t, 2);
  s.engine.db.saveQueue({ ...s.q, rigorous: true });
  const reply = s.fake.reply;
  let reject = true;
  s.fake.reply = (task, text) => {
    if (task.supervisionRole === "secondPlan") {
      return JSON.stringify({ requirements: [proposal, { ...proposal, source: "Rode também os testes de regressão", acceptance: "Regressão revisada" }], ambiguity: "" });
    }
    if (task.supervisionRole === "executing") return "MARCA_EXECUTORA\nAUTOPILOT_AUDIT";
    const result = reply(task, text);
    if (task.supervisionRole === "auditing") return result.replaceAll("Contrato verificado no arquivo.", "MARCA_TECNICA");
    if (task.supervisionRole !== "blind" || !reject) return result;
    reject = false;
    const review = JSON.parse(result);
    review.verdicts[1].approved = false;
    return JSON.stringify(review);
  };
  await until(s, () => done(s).corrections === 1);
  assert.equal(done(s, 1).status, "pending");
  assert.deepEqual(done(s).microtasks, ["R002"]);
  await until(s, () => done(s).status === "completed");
  const prompts = s.fake.prompts;
  assert.doesNotMatch(prompts.find(p => p.task.supervisionRole === "secondPlan")!.text, /Timeout segue o contrato|R001/);
  const blind = prompts.filter(p => p.task.supervisionRole === "blind");
  assert.equal(blind.length, 2);
  for (const p of blind) assert.doesNotMatch(p.text, /MARCA_EXECUTORA|MARCA_TECNICA|Histórico da fila|Última decisão|Parecer técnico favorável/);
  const batch = prompts.filter(p => p.task.supervisionRole === "executing");
  assert.deepEqual(batch.map(p => p.text.match(/Microtarefa exclusiva: (R\d+)/)?.[1]), ["R001", "R002", "R002"]);
  assert.equal(new Set(prompts.map(p => p.task.sessionId)).size, prompts.length);
  assert.deepEqual(done(s).audits.map(a => a.decision), ["technical", "correct", "technical", "completed"]);
});

test("rigoroso: mudança na revisão entre auditorias força nova auditoria técnica", async t => {
  const s = await setup(t);
  s.engine.db.saveQueue({ ...s.q, rigorous: true });
  const reply = s.fake.reply;
  s.fake.reply = (task, text) => task.supervisionRole === "secondPlan"
    ? JSON.stringify({requirements: [proposal], ambiguity: ""}) : reply(task, text);
  await until(s, () => done(s).phase === "blind");
  await writeFile(join(s.workspace, "extra.js"), "export const changed = true;");
  await until(s, () => done(s).status === "completed");
  assert.deepEqual(done(s).audits.map(a => a.decision), ["technical", "technical", "completed"]);
  assert.notEqual(done(s).audits[0].revision, done(s).audits[1].revision);
  assert.equal(done(s).audits[1].revision, done(s).audits[2].revision);
});

async function dualSetup(t: TestContext, synthetic = false) {
  const s = await setup(t, 2, synthetic);
  s.engine.db.saveQueue({ ...s.q, rigorous: true, dualReview: true, reviewerModel: "p/reviewer", leadModel: "p/lead" });
  const original = s.fake.reply;
  const requirements = synthetic
    ? [{ ...proposal, verification: "test", testCommandId: "synthetic", caseNames: ["timeout sintetico"] }]
    : [proposal, { ...proposal, source: "Rode também os testes de regressão", acceptance: "Conferir regressão" }];
  s.fake.reply = (task, text) => {
    const role = task.supervisionRole;
    if (role === "planning" || role === "secondPlan") return JSON.stringify({ requirements, ambiguity: "" });
    if (role === "executing") return "RELATO_EXECUTOR\nAUTOPILOT_AUDIT";
    const raw = original(task, text);
    if (role !== "peer" && role !== "lead") return raw;
    const review = JSON.parse(raw);
    review.verdicts = review.verdicts.filter((v: { requirementId: string }) => v.requirementId === done(s).microtasks?.[0]);
    review.verdicts[0].justification = role === "peer" ? "PARECER_REVISOR" : "PARECER_ORQUESTRADOR";
    return JSON.stringify(review);
  };
  return s;
}

for (const veto of ["peer", "lead"]) test("dupla: veto de " + veto + " impede avanço e preserva os dois pareceres", async t => {
  const s = await dualSetup(t);
  const original = s.fake.reply;
  s.fake.reply = (task, text) => {
    const raw = original(task, text);
    return task.supervisionRole === veto && !done(s).corrections ? raw.replace('"approved":true', '"approved":false') : raw;
  };
  await until(s, () => done(s).corrections === 1);
  assert.deepEqual(done(s).microtasks, ["R001", "R002"]);
  assert.equal(done(s, 1).status, "pending");
  assert.equal(done(s).microReviews?.length, 2);
  await until(s, () => done(s).status === "completed", 200);
  const runs = (role: Task["supervisionRole"]) => s.fake.prompts.filter(p => p.task.supervisionRole === role);
  assert.deepEqual(runs("executing").map(p => p.text.match(/exclusiva: (R\d+)/)?.[1]), ["R001", "R001", "R002"]);
  assert.match(runs("executing")[1].text, /PARECER_REVISOR/);
  assert.match(runs("executing")[1].text, /PARECER_ORQUESTRADOR/);
  for (const p of runs("lead")) {
    assert.equal(p.task.model, "p/lead");
    assert.doesNotMatch(p.text, /PARECER_REVISOR|RELATO_EXECUTOR/);
  }
  for (const p of runs("peer")) assert.doesNotMatch(p.text, /PARECER_ORQUESTRADOR|RELATO_EXECUTOR/);
  assert.match(runs("lead")[2].text, /PARECER_ORQUESTRADOR/);
  assert.equal(done(s).microReviews?.length, 6);
  assert.deepEqual(done(s).audits.map(a => a.decision), ["technical", "completed"]);
});

test("dupla: pausa entre votos e mudança no código descartam o primeiro voto", async t => {
  const s = await dualSetup(t);
  await until(s, () => done(s).phase === "lead");
  const first = done(s).peerVote!;
  s.engine.pauseQueue(s.q.id);
  await until(s, () => done(s).status === "paused");
  assert.throws(() => s.engine.controlObjective(done(s).id, "audit"), /microtarefas/);
  await writeFile(join(s.workspace, "extra.js"), "export const changed = true;");
  s.engine.controlObjective(done(s).id, "resume");
  await until(s, () => done(s).microReviews?.length === 2);
  const [peer, lead] = done(s).microReviews!;
  assert.notEqual(peer.revision, first.revision);
  assert.notEqual(peer.sessionId, first.sessionId);
  assert.equal(peer.revision, lead.revision);
  assert.notEqual(peer.sessionId, lead.sessionId);
});

test("dupla: dois pareceres favoráveis não substituem o teste exigido", async t => {
  const s = await dualSetup(t, true);
  await writeFile(join(s.workspace, "gateway.test.mjs"), "import {test} from 'node:test'; test.skip('timeout sintetico', () => {});");
  await until(s, () => done(s).corrections === 1, 5000);
  assert.ok(done(s).microReviews!.every(v => v.verdict.approved && !v.accepted));
  assert.equal(done(s).microtasks?.[0], "R001");
  assert.equal(done(s, 1).status, "pending");
});
