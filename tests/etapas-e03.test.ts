import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../shared/types";
import { defaultSupervisedLimits, reportedUsage, type SupervisedObjective, type SupervisedQueue } from "../shared/supervised";
import type { Adapter, SessionSnapshot } from "../server/adapter";
import { Store } from "../server/store";
import { Scheduler } from "../server/scheduler";
import { createApp } from "../server/app";
import { Supervisor } from "../server/supervisor";
import { coveragePlan } from "../server/etapas-engine";
import { addRequirements } from "../server/supervised-protocol";
import { digest } from "../server/supervised-store";
import { revision } from "../server/supervised-files";

const sources = ["Criar fundação 🚀", "Integrar B", "Integrar C", "Validar conjunto", "Preservar contrato"];
const content = sources.join("\r\n\r\n");
const files = [{ path: "missao.md", content, watchSource: false }];
const proposals = sources.map((source, i) => ({
  source, acceptance: `${source} verificado`, kind: i === 4 ? "constraint" as const : "obligation" as const,
  verification: "test" as const, caseNames: ["contrato"], testCommandId: "synthetic",
}));
const stages = [[], ["E1"], ["E1"], ["E2", "E3"]].map((dependsOn, i) => ({
  id: `E${i + 1}`, title: sources[i], dependsOn, commands: ["synthetic"],
  requirements: i === 0 ? ["R001", "R005"] : [`R00${i + 1}`],
}));
class Fake implements Adapter {
  sessions = new Set<string>();
  sends: Task[] = [];
  outputs = new Map<string, string>();
  inspected: string[] = [];
  hideReceipt = false;
  interrupted = false;
  onInspect?: () => void;
  reply!: (task: Task) => string;
  async health() { return "fake"; }
  async create(task: Task) {
    assert.ok(!this.sessions.has(task.sessionId!));
    this.sessions.add(task.sessionId!);
  }
  async send() {}
  async sendText(task: Task) {
    this.sends.push(task);
    this.outputs.set(task.promptId!, this.reply(task));
  }
  async interrupt() {}
  async inspect(task: Task): Promise<SessionSnapshot> {
    this.inspected.push(task.promptId!);
    this.onInspect?.();
    const received = !this.hideReceipt && this.outputs.has(task.promptId!);
    return { exists: this.sessions.has(task.sessionId!), received, promptReceived: received, active: false,
      outcome: received ? this.interrupted ? "interrupted" : "succeeded" : undefined, activityKey: task.promptId!, awaitingInput: false,
      tokens: 50, costUsd: 0.01, result: "", latestResult: this.outputs.get(task.promptId!) };
  }
}

async function setup(t: TestContext, mode: "seed" | "empty" | "planning" = "seed") {
  const root = await mkdtemp(join(tmpdir(), "etapas-e03-"));
  const workspace = join(root, "project"), file = join(root, "state.sqlite");
  await mkdir(workspace);
  await writeFile(join(workspace, "index.js"), "export const ok = true;");
  const fake = new Fake();
  const q: SupervisedQueue = {
    id: randomUUID(), name: "Etapas", workspace, staged: true, rigorous: true, dualReview: true,
    commands: [{ id: "synthetic", parser: "tap", command: "synthetic" }],
    limits: defaultSupervisedLimits, objectiveLimits: defaultSupervisedLimits, createdAt: Date.now(),
    startedAt: null, status: "running", reason: "",
  };
  const runner = async () => ({ ok: true, exitCode: 0, output: "ok 1 - contrato\n" });
  const open = () => {
    const scheduler = new Scheduler(new Store(file), fake, "opencode", root);
    Object.assign(scheduler.supervisor, { artifactRoot: join(root, "backup"), runner });
    return scheduler;
  };
  let scheduler = open();
  const engine = () => scheduler.supervisor;
  const get = () => engine().db.state().objectives[0];
  if (mode !== "empty") {
    engine().db.saveQueue(q);
    const [o] = engine().db.add(q, files);
    if (mode === "seed") {
      o.requirements = addRequirements(o, proposals, q);
      engine().db.savePlan(o.id, coveragePlan(q, o, stages));
    }
  }
  fake.reply = task => {
    if (["planning", "secondPlan"].includes(task.supervisionRole!)) return JSON.stringify({ requirements: proposals, ambiguity: "" });
    if (task.supervisionRole === "coverage") return JSON.stringify({ ambiguity: "", omissions: [], verdicts: [], stages });
    if (task.supervisionRole === "auditing" || task.supervisionRole === "blind") {
      const o = get(), pages = engine().db.delivery(task.promptId!).pages;
      const page = pages.find(p => p.path === "index.js")!;
      return JSON.stringify({ ambiguity: "", omissions: [], verdicts: o.requirements.map(r => ({
        requirementId: r.id, approved: true, evidenceIds: o.evidence.filter(e => e.valid).map(e => e.id),
        references: [{ path: "index.js", quote: "export const ok = true;", pageId: page.id }],
        justification: "Auditoria global conferida.",
      })) });
    }
    const o = get(), stage = o.stages!.find(s => s.id === o.activeStageId)!;
    assert.equal(stage.dispatch, "sending");
    assert.equal(stage.promptId, task.promptId);
    if (task.supervisionRole === "executing") return "Conferido.\nAUTOPILOT_AUDIT";
    return JSON.stringify({ ambiguity: "", omissions: [], verdicts: stage.requirementIds.map(requirementId => ({
      requirementId, approved: true, evidenceIds: o.evidence.filter(e => e.valid && e.stageId === stage.id).map(e => e.id),
      references: [{ path: "index.js", quote: "export const ok = true;",
        pageId: engine().db.delivery(task.promptId!).pages.find(p => p.path === "index.js")!.id }], justification: "Conferido no código.",
    })) });
  };
  async function until(check: (o: SupervisedObjective) => boolean) {
    for (let n = 0; n < 120; n++) {
      if (check(get())) return get();
      await engine().tick();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.fail(`${get().phase}: ${get().reason}`);
  }
  function restart() {
    // Simulate a dead PID without dropping the durable project reservation.
    engine().store.db.exec("UPDATE supervised_projects SET pid=2147483647");
    engine().store.close();
    scheduler = open();
    scheduler.start();
  }
  t.after(async () => {
    await scheduler.shutdown();
    engine().store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, workspace, q, fake, engine, get, until, restart, scheduler };
}
const statuses = (o: SupervisedObjective) => o.stages?.map(s => s.status);
const atLead = (o: SupervisedObjective) => o.phase === "lead" && o.runs.at(-1)?.role === "peer";
const sentLead = (o: SupervisedObjective) => o.phase === "lead" && o.runs.at(-1)?.dispatch === "sent";

test("E08: auditorias globais técnica e às cegas concluem só após suíte válida", async t => {
  const s = await setup(t);
  const o = s.get();
  const [next] = s.engine().db.add(s.q, [{ path: "next.md", content: "# Próxima\n\nAguarde a auditoria.", watchSource: false }]);
  for (const stage of o.stages!) s.engine().db.transition(o, stage, "approved", "Dupla da etapa aprovada");
  o.activeStageId = undefined;
  o.revision = revision(s.workspace).hash;
  o.observedRevision = revision(s.workspace);
  o.requirements = o.requirements.map(r => ({ ...r, status: "validated" }));
  s.engine().db.save(o);
  s.engine().controlObjective(o.id, "audit");
  await s.until(current => current.status === "completed");
  const done = s.get();
  assert.deepEqual(done.runs.filter(r => r.role === "auditing" || r.role === "blind").map(r => r.role), ["auditing", "blind"]);
  assert.equal(done.audits.filter(a => a.decision === "technical").length, 1);
  assert.equal(done.audits.at(-1)?.decision, "completed");
  assert.equal(done.evidence.length, 1);
  assert.equal(done.evidence[0].valid, true);
  assert.ok(done.stages!.every(stage => stage.status === "approved"));
  assert.equal(s.engine().db.objective(next.id).status, "pending");
  await s.engine().tick();
  assert.equal(s.engine().db.objective(next.id).status, "running");
});

test("E08 T20: reprovação global reabre requisito e fechamento de dependências", async t => {
  const s = await setup(t);
  const o = s.get();
  const [next] = s.engine().db.add(s.q, [{ path: "next.md", content: "# Próxima\n\nAguarde a auditoria.", watchSource: false }]);
  for (const stage of o.stages!) s.engine().db.transition(o, stage, "approved", "Dupla da etapa aprovada");
  o.activeStageId = undefined;
  o.revision = revision(s.workspace).hash;
  o.requirements = o.requirements.map(r => ({ ...r, status: "validated" }));
  s.engine().db.save(o);
  const original = s.fake.reply;
  s.fake.reply = task => {
    if (task.supervisionRole !== "auditing") return original(task);
    const current = s.get(), page = s.engine().db.delivery(task.promptId!).pages.find(p => p.path === "index.js")!;
    return JSON.stringify({ ambiguity: "", omissions: [], verdicts: current.requirements.map(r => ({
      requirementId: r.id, approved: r.id !== "R002", evidenceIds: current.evidence.filter(e => e.valid).map(e => e.id),
      references: [{ path: "index.js", quote: "export const ok = true;", pageId: page.id }],
      justification: r.id === "R002" ? "Falha de integração demonstrada." : "Conferido.",
    })) });
  };
  s.engine().controlObjective(o.id, "audit");
  await s.until(current => !current.finalAudit && current.stages?.some(stage => stage.id === "E2" && stage.status === "ready")
    || current.reason.includes("Etapa não elegível"));
  const after = s.get();
  assert.doesNotMatch(after.reason, /Etapa não elegível/, JSON.stringify({
    stages: after.stages, audits: after.audits, runs: after.runs.map(run => [run.role, run.dispatch, run.result]),
    phase: after.phase, finalAudit: after.finalAudit,
  }));
  assert.equal(after.status, "running");
  assert.deepEqual(after.stages!.map(stage => stage.status), ["approved", "ready", "approved", "waiting"]);
  assert.match(after.reason, /E2, E4/);
  assert.equal(after.corrections, 1);
  assert.equal(s.engine().db.objective(next.id).status, "pending");
});

test("E08: mudança de revisão ao reabrir auditoria invalida auditorias e retorna ao DAG", async t => {
  const s = await setup(t);
  const o = s.get();
  for (const stage of o.stages!) s.engine().db.transition(o, stage, "approved", "Dupla da etapa aprovada");
  o.revision = revision(s.workspace).hash;
  o.observedRevision = revision(s.workspace);
  o.finalAudit = true;
  o.phase = "blind";
  o.status = "paused";
  o.audits = [{ id: "old-audit", sessionId: "old-session", at: 1, revision: o.revision, decision: "technical",
    reason: "Parecer anterior", omissions: [], verdicts: [] }];
  s.engine().db.save(o);
  await writeFile(join(s.workspace, "index.js"), "export const changed = true;");
  s.engine().controlObjective(o.id, "audit");
  const after = s.get();
  assert.equal(after.finalAudit, false);
  assert.equal(after.phase, "executing");
  assert.equal(after.audits[0].decision, "invalid");
  assert.ok(after.stages!.some(stage => stage.status !== "approved"));
  assert.match(after.reason, /reaberta/);
});

test("E08: alteração durante auditoria final invalida voto e não conclui", async t => {
  const s = await setup(t);
  const o = s.get();
  for (const stage of o.stages!) s.engine().db.transition(o, stage, "approved", "Dupla da etapa aprovada");
  o.revision = revision(s.workspace).hash;
  o.observedRevision = revision(s.workspace);
  o.finalAudit = true;
  o.requirements = o.requirements.map(r => ({ ...r, status: "validated" }));
  s.engine().db.save(o);
  s.engine().controlObjective(o.id, "audit");
  await s.until(current => current.phase === "auditing" && current.runs.at(-1)?.dispatch === "sent");
  await writeFile(join(s.workspace, "index.js"), "export const changedDuringAudit = true;");
  await s.engine().tick();
  const after = s.get();
  assert.equal(after.status, "running");
  assert.equal(after.finalAudit, false);
  assert.equal(after.phase, "executing");
  assert.notEqual(after.audits.at(-1)?.decision, "completed");
  assert.ok(after.stages!.some(stage => stage.status !== "approved"));
});

test("E08: alteração antes ou entre comandos globais cancela a auditoria final", async t => {
  for (const when of ["before", "between"] as const) {
    const s = await setup(t);
    const o = s.get(), calls: string[] = [];
    for (const stage of o.stages!) s.engine().db.transition(o, stage, "approved", "Dupla da etapa aprovada");
    const q = s.engine().db.queue(o.queueId);
    const commands = [...q.commands, { id: "synthetic2", parser: "tap" as const, command: "synthetic2" }];
    s.engine().db.saveQueue({ ...q, commands });
    o.plan!.registeredCommands = commands;
    o.revision = revision(s.workspace).hash;
    o.observedRevision = revision(s.workspace);
    o.finalAudit = true;
    o.requirements = o.requirements.map(r => ({ ...r, status: "validated" }));
    s.engine().db.save(o);
    Object.assign(s.engine(), { runner: async (command: string) => {
      calls.push(command);
      return { ok: true, exitCode: 0, output: "ok 1 - contrato" };
    } });
    s.engine().controlObjective(o.id, "audit");
    if (when === "before") {
      await writeFile(join(s.workspace, "index.js"), "export const changedBeforeAudit = true;");
      await s.engine().tick();
    } else {
      await s.engine().tick();
      const job = (s.engine() as unknown as { testJobs: Map<string, { promise: Promise<void> }> }).testJobs.get(o.id);
      assert.ok(job);
      await job.promise;
      await writeFile(join(s.workspace, "index.js"), "export const changedBetweenTests = true;");
      await s.engine().tick();
    }
    const after = s.get();
    assert.equal(after.finalAudit, false, when);
    assert.equal(after.phase, "executing", when);
    assert.ok(after.stages!.some(stage => stage.status !== "approved"), when);
    assert.equal(calls.length, when === "before" ? 0 : 1, when);
  }
});

test("E03: fila HTTP idempotente, arquivo único, contexto completo e projeção compacta", async t => {
  const s = await setup(t, "empty");
  const server = createApp(s.engine().store, s.scheduler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}/api/supervised/queues${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const input = { requestId: randomUUID(), name: s.q.name, workspace: s.workspace, staged: true, files, commands: s.q.commands };
    assert.equal((await post("", { ...input, files: [...files, ...files] })).status, 400);
    const first = await post("", input);
    assert.equal(first.status, 201);
    assert.deepEqual(await first.json(), await (await post("", input)).json());
    const db = s.engine().db, q = db.queue(s.get().queueId);
    assert.ok(q.staged && q.rigorous && q.dualReview);
    assert.equal((await post(`/${q.id}/files`, { requestId: randomUUID(), files })).status, 201);
    assert.equal(db.state().objectives.filter(item => item.queueId === q.id).length, 2);
    const o = s.get();
    o.requirements = addRequirements(o, proposals, q);
    const plan = coveragePlan(q, o, stages);
    db.savePlan(o.id, plan);
    assert.deepEqual(s.get().plan, plan);
    assert.equal(s.get().content, content);
    assert.doesNotMatch(JSON.stringify(db.publicState()), /fundação|Preservar contrato/);
    const corrupted = s.get();
    corrupted.plan!.requirements[0].unitId = "u2";
    db.save(corrupted);
    assert.equal(s.get().status, "blocked", "unidade reconstruída não contém a posição persistida");
  } finally { server.close(); }
});

test("E03: adulteração do Markdown bloqueia antes de qualquer chamada", async t => {
  const s = await setup(t);
  s.engine().db.save({ ...s.get(), content: content + "!" });
  await s.engine().tick();
  assert.equal(s.get().status, "blocked");
  assert.equal(s.get().reason, "Documento alterado");
  assert.equal(s.fake.sessions.size, 0);
});

test("E03: dupla leitura, evidências e liberação atômica E1 → E2/E3 → E4", async t => {
  const s = await setup(t, "planning");
  const snapshots: string[][] = [];
  s.engine().store.onChange = () => {
    const state = statuses(s.get());
    if (state) snapshots.push(state);
  };
  await s.until(o => o.stages?.[0].status === "approved");
  assert.deepEqual(statuses(s.get()), ["approved", "ready", "ready", "waiting"]);
  assert.deepEqual(snapshots.find(a => a[0] === "approved"), statuses(s.get()));
  await s.until(o => o.stages?.[1].status === "approved");
  assert.deepEqual(statuses(s.get()), ["approved", "approved", "ready", "waiting"]);
  await s.until(o => o.stages?.[2].status === "approved");
  assert.equal(s.get().stages![3].status, "ready");
  const o = await s.until(o => o.stages?.every(stage => stage.status === "approved") === true);
  assert.equal(o.status, "paused");
  for (const stage of o.stages!) {
    assert.deepEqual(stage.votes.map(v => v.role), ["peer", "lead", "backend"]);
    assert.ok(stage.votes.every(v => v.revision === stage.revision && v.verdict === "approved"));
    assert.notEqual(stage.votes[0].sessionId, stage.votes[1].sessionId);
    assert.equal(stage.counters.executions, 1);
    assert.ok(s.engine().store.events().some(e => e.message.startsWith(`Etapa ${stage.id}: approved`)));
  }
  assert.equal(o.evidence.length, 4);
  assert.equal(s.engine().db.owns(s.q, o), false);
});

test("E03 T16: restart antes/depois do envio, entre votos e depois de aprovar", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = await setup(t);
  const prepared = await s.until(o => o.runs.at(-1)?.dispatch === "prepared");
  const run = prepared.runs[0];
  assert.equal(run.id, digest(JSON.stringify([prepared.id, "E1", 1])));
  s.restart();
  await s.until(o => o.runs[0].dispatch === "sent");
  assert.ok(s.fake.inspected.includes(run.promptId));
  assert.equal(s.fake.sends[0].sessionId, run.sessionId);
  s.fake.hideReceipt = true;
  s.restart();
  const paused = await s.until(o => o.status === "paused");
  assert.equal(paused.runs[0].dispatch, "sent");
  assert.equal(s.fake.sends.length, 1);
  s.fake.hideReceipt = false;
  s.engine().controlObjective(paused.id, "resume");
  const peer = await s.until(atLead);
  assert.equal(peer.stages![0].pauses![0].reason, paused.reason);
  assert.equal(reportedUsage([peer]).tokens, 100);
  s.restart();
  const approved = await s.until(o => o.stages![0].status === "approved");
  assert.equal(approved.stages![0].votes[0].id, peer.stages![0].votes[0].id);
  assert.equal(reportedUsage([approved]).costUsd, 0.03);
  s.restart();
  const next = await s.until(o => o.activeStageId === "E2");
  assert.equal(next.stages![0].status, "approved");
  assert.equal(next.stages![0].counters.executions, 1);
  assert.equal(reportedUsage([next]).tokens, 150);
  assert.equal(s.fake.sends.length, 3);
  assert.equal(new Set(s.fake.sends.map(t => t.promptId)).size, 3);
});

test("E03 T17: ticks sobrepostos, um único dono, reserva e promoção", async t => {
  const s = await setup(t);
  const engine = s.engine();
  await engine.tick();
  const other = new Supervisor(engine.store, s.fake, s.root, false, true);
  async function race() {
    const results = await Promise.allSettled([engine.tick(), engine.tick(), other.tick()]);
    assert.ok(results.every(r => r.status === "fulfilled"));
  }
  await race();
  assert.equal(s.get().runs.length, 1);
  assert.equal(s.get().stages![0].dispatchCounter, 1);
  await s.until(sentLead);
  await race();
  assert.deepEqual(statuses(s.get()), ["approved", "ready", "ready", "waiting"]);
  for (const event of ["E1: approved", "E2: ready", "E3: ready"]) {
    assert.equal(engine.store.events().filter(e => e.message.includes(event)).length, 1);
  }
});

test("E03: votos de versão/revisão antiga são obsoletos; mudança entre votos exige nova dupla", async t => {
  const s = await setup(t);
  const o = await s.until(atLead);
  const peer = o.stages![0].votes[0];
  for (const [version, revision] of [[0, peer.revision], [1, "antiga"]] as const) {
    const vote = { ...peer, id: randomUUID(), role: "lead" as const, revision };
    assert.equal(s.engine().db.recordVote(o.id, "E1", version, vote).verdict, "obsolete");
  }
  assert.deepEqual(s.get().stages![0].votes.map(v => v.verdict), ["approved", "obsolete", "obsolete"]);
  await writeFile(join(s.workspace, "new.js"), "export const changed = 1;");
  await s.engine().tick();
  assert.equal(s.get().phase, "testing");
  const fresh = await s.until(atLead);
  assert.notEqual(fresh.stages![0].votes.at(-1)!.revision, peer.revision);
  assert.equal(fresh.stages![1].status, "waiting");
});

test("E03: evidência perdida entre votos impede promoção", async t => {
  const s = await setup(t);
  const o = await s.until(sentLead);
  s.engine().db.update(o.id, { evidence: o.evidence.map(e => ({ ...e, valid: false })) });
  await s.engine().tick();
  assert.deepEqual(statuses(s.get()), ["correcting", "waiting", "waiting", "waiting"]);
  assert.equal(s.get().stages![0].counters.corrections, 1);
});

test("E03: a mesma sessão não pode fornecer os dois votos", async t => {
  const s = await setup(t);
  const o = await s.until(sentLead);
  const stage = o.stages![0];
  stage.sessionId = o.runs.at(-1)!.sessionId = stage.votes[0].sessionId;
  s.engine().db.save(o);
  await s.engine().tick();
  assert.equal(s.get().phase, "testing");
  assert.equal(s.get().stages![0].votes.at(-1)?.verdict, "obsolete");
  assert.equal(s.get().stages![1].status, "waiting");
});

test("E03: sessão ausente não autoriza reenvio; interrupção confirmada retoma na mesma executora", async t => {
  const s = await setup(t);
  const o = await s.until(o => o.runs[0]?.dispatch === "sent");
  const session = o.runs[0].sessionId;
  s.fake.sessions.delete(session);
  await s.engine().tick();
  assert.equal(s.get().status, "paused");
  s.engine().controlObjective(o.id, "resume");
  await s.engine().tick();
  assert.equal(s.get().runs[0].dispatch, "sent");
  assert.equal(s.fake.sends.length, 1);
  s.fake.sessions.add(session);
  s.engine().controlObjective(o.id, "resume");
  s.fake.interrupted = true;
  s.engine().pauseQueue(s.q.id);
  await s.engine().tick();
  s.fake.interrupted = false;
  s.engine().controlObjective(o.id, "resume");
  const resumed = await s.until(o => o.runs[1]?.dispatch === "sent");
  assert.equal(resumed.runs[1].sessionId, session);
  assert.notEqual(resumed.runs[1].promptId, o.runs[0].promptId);
  assert.equal(resumed.stages![0].counters.executions, 2);
  assert.equal(reportedUsage([resumed]).tokens, 50);
});

test("E03: pausa global preserva histórico e cancelamento durante callback impede liberação", async t => {
  const s = await setup(t);
  const o = await s.until(sentLead);
  for (let i = 1; i <= 2; i++) {
    s.engine().store.paused = true;
    await s.engine().tick();
    assert.equal(s.get().stages![0].pauses!.length, i);
    s.engine().store.paused = false;
    s.engine().controlObjective(o.id, "resume");
  }
  s.fake.onInspect = () => {
    s.fake.onInspect = undefined;
    s.engine().controlObjective(o.id, "cancel");
  };
  const cancelled = await s.until(o => o.status === "cancelled");
  assert.ok(cancelled.stages!.every(stage => stage.status === "cancelled"));
  assert.equal(s.engine().db.owns(s.q, cancelled), false);
  assert.equal(s.fake.sends.length, 3);
});
