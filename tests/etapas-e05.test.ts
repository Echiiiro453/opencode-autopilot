import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Adapter, SessionSnapshot } from "../server/adapter";
import { coveragePlan, progressKey } from "../server/etapas-engine";
import { completionSignal, emptySessionDetail } from "../server/opencode-public";
import { Scheduler } from "../server/scheduler";
import { Store } from "../server/store";
import { addRequirements, reviewSchema } from "../server/supervised-protocol";
import { Supervisor } from "../server/supervisor";
import { defaultSupervisedLimits, reportedUsage, type SupervisedObjective, type SupervisedQueue } from "../shared/supervised";
import type { Task } from "../shared/types";

class Fake implements Adapter {
  sessions = new Set<string>();
  answers = new Map<string, string>();
  sent: { task: Task; text: string }[] = [];
  cycles: string[] = [];
  classic = "Entrega pronta.";
  offline = false;
  reply!: (task: Task) => string;
  async health() { return "ok"; }
  async create(task: Task) { this.sessions.add(task.sessionId!); }
  async interrupt() {}
  async send() {}
  async sessionDetail() {
    return { ...emptySessionDetail(), diffs: [{ file: "x.ts", patch: "+export const x = 1;", additions: 1, deletions: 0, status: "added" as const }] };
  }
  async continue(_: Task, text: string) { this.cycles.push(text); }
  async sendText(task: Task, text: string) {
    this.sent.push({ task, text });
    this.answers.set(task.promptId!, this.reply(task));
  }
  async inspect(task: Task): Promise<SessionSnapshot> {
    if (this.offline && task.supervisionRole === "peer") throw Error("offline");
    const latestResult = this.answers.get(task.promptId!);
    return { exists: this.sessions.has(task.sessionId!), active: false, received: true,
      promptReceived: latestResult !== undefined, outcome: "succeeded", latestResult,
      result: this.classic, activityKey: String(this.cycles.length), tokens: 40, costUsd: 0.2, awaitingInput: false };
  }
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "etapas-e05-"));
  const workspace = join(root, "proj");
  await mkdir(workspace);
  const store = new Store(":memory:"), fake = new Fake();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  return { root, workspace, store, fake };
}

async function staged(t: TestContext, plan = true) {
  const s = await setup(t);
  const { store, fake, workspace, root } = s;
  const q: SupervisedQueue = { id: "q", name: "Missão", workspace, staged: true, rigorous: true, dualReview: true,
    status: "running", reason: "", createdAt: Date.now(), startedAt: null, limits: defaultSupervisedLimits,
    objectiveLimits: defaultSupervisedLimits, commands: ["check", "extra"].map(id => ({ id, command: id, parser: "tap" })) };
  const calls: string[] = [];
  const pass = { ok: true, exitCode: 0, output: "ok 1 - segurança" };
  const runner = { run: (_: string) => pass };
  const engine = new Supervisor(store, fake, root, false, true, join(root, "backup"),
    async command => { calls.push(command); return runner.run(command); });
  const { db } = engine;
  const sources = ["Contrato comum", "Aceitar somente imagens", "Entrega independente", "Integração final"];
  const requirements = sources.map(source => ({ source, acceptance: source, kind: "obligation" as const,
    verification: "test" as const, testCommandId: "check", caseNames: ["segurança"] }));
  const stages = [[], ["E1"], [], ["E2", "E3"]].map((dependsOn, i) => ({
    id: `E${i+1}`, title: sources[i], requirements: [`R00${i+1}`], dependsOn, commands: ["check", "extra"],
  }));
  for (const stage of stages) await writeFile(join(workspace, `${stage.id}.ts`), `export const ${stage.id} = true;`);
  db.saveQueue(q);
  const [o] = db.add(q, [{ path: "missao.md", content: sources.join("\n\n"), watchSource: false }]);
  if (plan) {
    o.requirements = addRequirements(o, requirements, q);
    db.savePlan(o.id, coveragePlan(q, o, stages));
  }
  const get = () => db.objective(o.id);
  const approve = (task: Task) => {
    if (task.supervisionRole === "executing") return "AUTOPILOT_AUDIT";
    const obj = get(), stage = obj.stages!.find(s => s.id === obj.activeStageId)!;
    const path = `${stage.id}.ts`;
    const page = db.delivery(task.promptId!).pages.find(p => p.path === path)!;
    return JSON.stringify({ version: 2, decision: "approved", omissions: [], ambiguity: "", verdicts: [{
      requirementId: stage.requirementIds[0], approved: true, justification: "Conferido",
      evidenceIds: stage.evidenceIds, references: [{ path, quote: page.text, pageId: page.id }],
    }] });
  };
  fake.reply = approve;
  async function until(predicate: (o: SupervisedObjective) => boolean) {
    for (let i = 0; i < 150; i++) {
      const item = get();
      if (predicate(item)) return item;
      await engine.tick();
    }
    assert.fail(`${get().phase}: ${get().reason}`);
  }
  return { ...s, db, engine, get, until, approve, runner, calls, pass, requirements };
}

const status = (o: SupervisedObjective) => o.stages!.map(s => s.status);
const paused = (o: SupervisedObjective) => o.status === "paused";
const atLead = (o: SupervisedObjective) => o.phase === "lead" && o.runs.at(-1)?.dispatch === "sent";

test("E05: vídeo aceito como imagem gera reparo numerado somente na executora E2", async t => {
  const s = await staged(t);
  const first = await s.until(o => o.stages![0].status === "approved");
  s.fake.reply = task => {
    if (task.supervisionRole !== "peer") return s.approve(task);
    const reply = JSON.parse(s.approve(task));
    reply.decision = "correction";
    Object.assign(reply.verdicts[0], { approved: false, justification: "Vídeo aceito como imagem" });
    return JSON.stringify(reply);
  };
  const item = await s.until(o => o.stages![1].counters.executions === 2 && o.runs.at(-1)?.dispatch === "sent");
  assert.deepEqual(status(item), ["approved", "executing", "ready", "waiting"]);
  assert.deepEqual(item.stages![0].votes, first.stages![0].votes);
  const exec = s.fake.sent.filter(r => r.task.supervisionRole === "executing");
  assert.equal(exec.length, 3);
  assert.equal(exec[1].task.sessionId, exec[2].task.sessionId);
  assert.notEqual(exec[0].task.sessionId, exec[2].task.sessionId);
  assert.match(exec[2].text, /1\. R002: Vídeo aceito como imagem/);
  assert.equal(item.corrections, 1);
  assert.equal(reportedUsage([item]).byRole.executor.tokens, 80);
  assert.equal(reportedUsage([item]).byRole.reviewer.tokens, 80);
  assert.equal(reportedUsage([item]).byRole.auditor.tokens, 80);
});

for (const exitCode of [0, 1]) test(`E05: dois pareceres favoráveis não anulam teste falho (exit ${exitCode})`, async t => {
  const s = await staged(t);
  s.runner.run = () => ({ ok: true, exitCode, output: exitCode ? "ok 1 - segurança" : "ok 1 - segurança\nnot ok 2 - regressão" });
  const item = await s.until(o => o.corrections === 1);
  assert.deepEqual(status(item), ["correcting", "waiting", "ready", "waiting"]);
  assert.ok(item.stages![0].votes.slice(0, 2).every(v => v.verdicts![0].approved));
  assert.equal(item.stages![0].votes.at(-1)?.verdict, "rejected");
});

test("E05: needsPages recupera página capturada sem repetir implementação nem testes", async t => {
  const s = await staged(t);
  await writeFile(join(s.workspace, "big.txt"), "conteúdo".repeat(60_000));
  let requested = "";
  s.fake.reply = task => {
    if (task.supervisionRole === "peer" && !requested) {
      requested = s.db.delivery(task.promptId!).available[0].id;
      return JSON.stringify({ version: 2, needsPages: [requested] });
    }
    return s.approve(task);
  };
  const item = await s.until(o => o.stages![0].status === "approved");
  const peers = item.runs.filter(r => r.role === "peer");
  assert.equal(peers.length, 2);
  assert.ok(peers[1].review?.pageIds.includes(requested));
  assert.equal(item.corrections, 0);
  assert.equal(item.stages![0].counters.executions, 1);
  assert.deepEqual(s.calls, ["check", "extra"]);
});

test("E05: saída ausente repete somente o comando afetado", async t => {
  const s = await staged(t);
  s.runner.run = id => id === "check" && s.calls.length === 1 ? { ...s.pass, output: "" } : s.pass;
  const item = await s.until(o => o.stages![0].status === "approved");
  assert.deepEqual(s.calls, ["check", "extra", "check"]);
  assert.equal(item.corrections, 0);
  assert.equal(item.stages![0].counters.executions, 1);
});

for (const limit of [0, 1]) test(`E05: limite de coletas idênticas ${limit} é finito`, async t => {
  const s = await staged(t);
  s.engine.editLimits("q", { maxEvidenceCollections: limit }, s.get().id);
  s.fake.reply = task => task.supervisionRole === "peer"
    ? JSON.stringify({ version: 2, needsPages: [s.db.delivery(task.promptId!).pages[0].id] }) : s.approve(task);
  const item = await s.until(paused);
  assert.match(item.reason, /sem progresso/);
  assert.equal(item.runs.filter(r => r.role === "peer").length, limit || 2);
  assert.equal(item.corrections, 0);
});

for (const error of ["invalid", "transport", "correction"]) test(`E05: orçamento separado de ${error}`, async t => {
  const s = await staged(t);
  s.engine.editLimits("q", { maxCorrections: 1, maxInvalidReviews: 2, maxTransportErrors: 3 }, s.get().id);
  s.fake.offline = error === "transport";
  if (error === "invalid") s.fake.reply = task => task.supervisionRole === "peer" ? "{}" : s.approve(task);
  if (error === "correction") s.runner.run = () => ({ ...s.pass, exitCode: 1 });
  const item = await s.until(paused);
  const c = item.stages![0].counters;
  assert.equal(c.executions, error === "correction" ? 2 : 1);
  assert.equal(c.invalidReviews, error === "invalid" ? 2 : 0);
  assert.equal(c.transportErrors ?? 0, error === "transport" ? 3 : 0);
  assert.equal(item.corrections, error === "correction" ? 2 : 0);
  assert.match(item.reason, /Limite/);
});

test("E05: sem comando cadastrado pausa o planejamento com instrução concreta", async t => {
  const s = await staged(t, false);
  s.fake.reply = () => JSON.stringify({ ambiguity: "", requirements: [{ ...s.requirements[0], testCommandId: "video" }] });
  const item = await s.until(paused);
  assert.match(item.reason, /commands\[\].*video.*parser/);
  assert.equal(item.corrections, 0);
  assert.equal(item.runs.length, 1);
  assert.throws(() => s.engine.controlObjective(item.id, "retry"), /video/);
  assert.throws(() => addRequirements(item, [{ ...s.requirements[0], verification: "review" }], s.db.queue("q")), /video/);
});

for (const stale of [true, false]) test(`E05: voto ${stale ? "obsoleto" : "na mesma sessão"} não promove`, async t => {
  const s = await staged(t);
  const item = await s.until(atLead);
  if (stale) await writeFile(join(s.workspace, "E1.ts"), "export const E1 = false;");
  else {
    item.runs.at(-1)!.sessionId = item.stages![0].votes[0].sessionId;
    s.db.save(item);
  }
  await s.engine.tick();
  assert.equal(s.get().phase, "testing");
  assert.equal(s.get().stages![0].votes.at(-1)?.verdict, "obsolete");
  assert.equal(s.get().stages![1].status, "waiting");
  assert.equal(s.get().corrections, 0);
});

test("E05: alteração entre votos preserva aprovações independentes; contrato reabre dependentes e integração", async t => {
  const s = await staged(t);
  const item = await s.until(o => o.activeStageId === "E4" && atLead(o));
  await writeFile(join(s.workspace, "E4.ts"), "export const E4 = 2;");
  await s.engine.tick();
  assert.deepEqual(status(s.get()), ["approved", "approved", "approved", "validating"]);
  const done = await s.until(paused);
  assert.equal(done.stages![3].counters.executions, 1);
  assert.deepEqual(done.stages![0].footprint?.exportsTo, ["E2"]);
  await writeFile(join(s.workspace, "E1.ts"), "export const E1 = 2;");
  s.engine.controlObjective(item.id, "resume");
  const reopened = s.get();
  assert.deepEqual(status(reopened), ["ready", "waiting", "approved", "waiting"]);
  assert.deepEqual(reopened.stages![2].votes, item.stages![2].votes);
  assert.match(reopened.stages![3].lastTransition.reason, /Reaberta.*E1.ts/);
  const again = await s.until(paused);
  assert.ok(again.stages!.every(stage => stage.status === "approved"));
  assert.equal(again.stages![1].counters.executions, 1);
  assert.equal(again.stages![3].counters.executions, 1);
  assert.equal(again.corrections, 0);
});

test("E05: progresso ignora texto, IDs, ordem, logs e relógio; detecta critério real", () => {
  const result = { id: "a", startedAt: 1, commandId: "check", exitCode: 1, cases: [{ name: "a   b", status: "failed" as const }] };
  const stage = { id: "E1", pending: ["R2", "R1"], revisions: { "src.ts": { hash: "a", size: 1 } },
    commands: ["check", "extra"], results: [result], justification: "texto" };
  const other = { ...stage, pending: ["R1", "R2"], commands: ["extra", "check"], justification: "reformulado",
    revisions: { ...stage.revisions, "report.md": { hash: "b", size: 2 } },
    results: [{ ...result, startedAt: 234, id: "b", cases: [{ name: "a b", status: "failed" as const }] }] };
  assert.equal(progressKey(stage), progressKey(other));
  assert.notEqual(progressKey(stage), progressKey({ ...other, pending: ["R1"] }));
  assert.equal(reviewSchema.safeParse({ version: 2, decision: "correction", verdicts: [], ambiguity: "", omissions: [] }).success, false);
});

test("E05: marcador exato somente na última linha não vazia", () => {
  for (const text of ["citação AUTOPILOT_DONE", "AUTOPILOT_DONE\noutra linha", " AUTOPILOT_DONE", "AUTOPILOT_DONE!"])
    assert.equal(completionSignal(text), null);
  assert.equal(completionSignal("prova\r\nAUTOPILOT_DONE\r\n  \n"), "done");
  assert.equal(completionSignal("AUTOPILOT_CONTINUE pendente"), "continue");
});

test("E05: editar apenas relatório e reformular o parecer não zera a falta de progresso", async t => {
  const s = await staged(t);
  s.engine.editLimits("q", { maxNoProgress: 1 }, s.get().id);
  s.fake.reply = task => {
    if (task.supervisionRole !== "peer") return s.approve(task);
    const reply = JSON.parse(s.approve(task));
    reply.decision = "correction";
    Object.assign(reply.verdicts[0], { approved: false, justification: s.get().corrections ? "Ainda falta X" : "Corrija X" });
    return JSON.stringify(reply);
  };
  const before = await s.until(o => o.corrections === 1);
  await writeFile(join(s.workspace, "report.md"), "Apenas o relato mudou.");
  const after = await s.until(paused);
  assert.equal(after.progressKey, before.progressKey);
  assert.equal(after.noProgress, 1);
  assert.match(after.reason, /sem progresso/);
});

test("E05: só chama verificador após o marcador e desconta snapshots cumulativos por papel", async t => {
  const { store, root, fake } = await setup(t);
  const scheduler = new Scheduler(store, fake, "opencode", root);
  const { id } = store.create({ title: "Prova", objective: "Entregar com validação.", workspace: "proj",
    priority: 0, maxAttempts: 3, maxCycles: 1, maxRuntimeMinutes: 10, idleTimeoutMinutes: 2, maxTokens: 0, maxCostUsd: 0,
    verifierModel: "p/verificador", validationCommand: "" }, "opencode");
  fake.reply = () => JSON.stringify({ version: 2, decision: "approved", approved: true, justification: "Conferido",
    references: [{ path: "x.ts", quote: "export const x", pageId: fake.sent.at(-1)!.text.match(/--- \*([a-f0-9]{64}) \d+-\d+ x.ts/)![1] }] });
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(fake.sent.length, 0);
  const before = store.get(id);
  fake.classic += "\nAUTOPILOT_DONE";
  await scheduler.tick();
  for (let i = 0; i < 200 && store.get(id).status === "verifying"; i++) await delay(10);
  const done = store.get(id);
  assert.equal(done.status, "completed", done.reason);
  assert.equal(done.verifier?.verdict, "approved");
  const usage = reportedUsage([], [before, done, done]);
  assert.equal(usage.byRole.executor.tokens, 40);
  assert.equal(usage.byRole.verifier.tokens, 40);
  assert.equal(usage.costUsd, 0.4);
});

for (const kind of ["full", "supervised", "validation", "demo"] as const)
  test(`E05: conclusão clássica ${kind}`, async t => {
    const { store, fake, root } = await setup(t);
    const mode = kind === "demo" ? "demo" : "opencode";
    const scheduler = new Scheduler(store, fake, mode, root);
    const { id } = store.create({ title: "Prova", objective: "Entregar com validação.", workspace: "proj",
      priority: 0, maxAttempts: 3, maxCycles: 1, maxRuntimeMinutes: 10, idleTimeoutMinutes: 2, maxTokens: 0, maxCostUsd: 0,
      autonomy: kind === "supervised" ? kind : "full", validationCommand: kind === "validation" ? 'node -e "console.log(123)"' : "" }, mode);
    async function tick() {
      await scheduler.tick();
      for (let i = 0; store.get(id).status === "validating" && i < 500; i++) await delay(10);
      return store.get(id);
    }
    await tick();
    const first = await tick();
    if (mode === "demo") return assert.equal(first.status, "completed");
    assert.equal(first.status, "running");
    assert.match(fake.cycles[0], /provas.*AUTOPILOT_DONE/);
    if (kind === "validation") assert.match(first.validationOutput, /123/);
    if (kind === "full") {
      const stopped = await tick();
      assert.equal(stopped.status, "paused");
      assert.equal(stopped.recoverable, true);
      assert.match(stopped.reason, /AUTOPILOT_DONE.*retome/);
      assert.equal((await tick()).status, "paused");
      return;
    }
    fake.classic += "\nAUTOPILOT_DONE";
    assert.equal((await tick()).status, "completed");
  });
