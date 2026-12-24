import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Adapter, SessionSnapshot } from "../server/adapter";
import { createApp } from "../server/app";
import { coveragePlan } from "../server/etapas-engine";
import { Scheduler } from "../server/scheduler";
import { Store } from "../server/store";
import { addRequirements } from "../server/supervised-protocol";
import { Supervisor } from "../server/supervisor";
import { defaultSupervisedLimits, reportedUsage, type SupervisedObjective, type SupervisedQueue } from "../shared/supervised";
import type { Task } from "../shared/types";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}
class Fake implements Adapter {
  sessions = new Set<string>();
  answers = new Map<string, string>();
  reads = 0; writes = 0; peakReads = 0; peakWrites = 0;
  sent: Task[] = [];
  fail?: "create" | "send" | "409" | "409-send";
  live = false;
  barrier?: ReturnType<typeof gate>;
  entered = gate();
  reply!: (task: Task) => string;
  async health() { return "ok"; }
  async create(task: Task, options?: { readOnly: boolean }) {
    assert.equal(options?.readOnly, task.supervisionRole !== "executing");
    if (task.supervisionRole === "lead") {
      if (this.fail === "create") throw Error("create");
      if (this.fail === "409" && !this.sent.some(s => s.supervisionRole === "peer")) {
        throw Object.assign(Error("parallel unsupported"), { status: 409 });
      }
    }
    assert.ok(!this.sessions.has(task.sessionId!));
    this.sessions.add(task.sessionId!);
  }
  async send() {}
  async interrupt() {}
  async sendText(task: Task) {
    if (this.fail === "send" && task.supervisionRole === "lead") throw Error("send");
    if (this.fail === "409-send" && task.supervisionRole === "lead" && this.reads > 0) {
      throw Object.assign(Error("busy"), { status: 409 });
    }
    this.sent.push(task);
    const writer = task.supervisionRole === "executing";
    if (writer) this.peakWrites = Math.max(this.peakWrites, ++this.writes);
    else this.peakReads = Math.max(this.peakReads, ++this.reads);
    try {
      assert.ok(!(this.writes && this.reads));
      if (this.reads === 2 || writer && this.barrier) this.entered.open();
      await this.barrier?.wait;
      this.answers.set(task.promptId!, this.reply(task));
    } finally { if (writer) this.writes--; else this.reads--; }
  }
  async inspect(task: Task): Promise<SessionSnapshot> {
    const latestResult = this.answers.get(task.promptId!);
    return { exists: this.sessions.has(task.sessionId!), active: this.live, received: !!latestResult,
      promptReceived: !!latestResult, outcome: latestResult ? "succeeded" : undefined, latestResult,
      result: "", activityKey: "", tokens: latestResult ? 50 : 0, costUsd: latestResult ? 0.01 : 0, awaitingInput: false };
  }
}
async function setup(t: TestContext, readConcurrency?: number) {
  const root = await mkdtemp(join(tmpdir(), "e06-")), workspace = join(root, "proj");
  await mkdir(workspace);
  await writeFile(join(workspace, "x.ts"), "export const x = true;");
  const fake = new Fake(), file = join(root, "state.sqlite");
  const open = () => new Supervisor(new Store(file), fake, root, false, true, join(root, "backup"),
    async () => ({ ok: true, exitCode: 0, output: "ok 1 - contrato" }));
  let engine = open();
  t.after(async () => { engine.store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const q: SupervisedQueue = { id: "q", name: "Etapas", workspace, staged: true, rigorous: true, dualReview: true, readConcurrency,
    status: "running", reason: "", createdAt: Date.now(), startedAt: null, limits: defaultSupervisedLimits,
    objectiveLimits: defaultSupervisedLimits, commands: [{ id: "check", command: "check", parser: "tap" }] };
  const sources = ["Contrato comum", "Entrega integrada", "Entrega independente"];
  const files = [{ path: "missao.md", content: sources.join("\n\n"), watchSource: false }];
  engine.db.saveQueue(q);
  const [o] = engine.db.add(q, files);
  o.requirements = addRequirements(o, sources.map(source => ({ source, acceptance: source, kind: "obligation",
    verification: "test", testCommandId: "check", caseNames: ["contrato"] })), q);
  engine.db.savePlan(o.id, coveragePlan(q, o, [[], ["E1"], []].map((dependsOn, i) => ({
    id: `E${i+1}`, title: sources[i], requirements: [`R00${i+1}`], dependsOn, commands: ["check"],
  }))));
  const get = () => engine.db.objective(o.id);
  const held = () => engine.db.reservations(o.id);
  fake.reply = task => {
    const latest = get(), stage = latest.stages!.find(s => s.id === latest.activeStageId)!;
    if (task.supervisionRole === "executing") {
      assert.deepEqual(held().map(r => r.mode), ["exclusive-write"]);
      if (stage.id === "E2") assert.equal(latest.stages![0].status, "approved");
      return "AUTOPILOT_AUDIT";
    }
    const page = engine.db.delivery(task.promptId!).pages.find(p => p.path === "x.ts")!;
    return JSON.stringify({ ambiguity: "", omissions: [], verdicts: [{ requirementId: stage.requirementIds[0],
      approved: true, evidenceIds: stage.evidenceIds, justification: "Conferido",
      references: [{ path: page.path, quote: page.text, pageId: page.id }] }] });
  };
  async function until(predicate: (o: SupervisedObjective) => boolean) {
    for (let n = 0; n < 100; n++) {
      if (predicate(get())) return get();
      await engine.tick();
    }
    assert.fail(`${get().phase}: ${get().reason}`);
  }
  async function block(writer = false) {
    await until(o => o.runs.at(-1)?.dispatch === "created" && o.runs.at(-1)?.role === (writer ? "executing" : "lead"));
    fake.barrier = gate();
    const pending = engine.tick();
    await Promise.race([fake.entered.wait, pending.then(() => assert.fail("barreira não alcançada"))]);
    return async () => { fake.barrier!.open(); await pending; };
  }
  function restart() {
    engine.store.db.exec("UPDATE supervised_projects SET pid=2147483647");
    engine.store.close();
    engine = open();
    return engine;
  }
  return { engine, fake, files, get, held, until, q, block, restart };
}
const approved = (o: SupervisedObjective) => o.stages![0].status === "approved";

test("E06 T17: duas chamadas reais na mesma captura; promoção única e consumo por sessão", async t => {
  const s = await setup(t, 2);
  const release = await s.block();
  const pair = s.get().runs.slice(-2);
  assert.equal(s.fake.reads, 2);
  assert.equal(s.fake.peakReads, 2);
  assert.notEqual(pair[0].sessionId, pair[1].sessionId);
  assert.ok(pair[0].snapshotHash);
  assert.deepEqual(s.held().map(r => [r.snapshotHash, r.revision]), pair.map(() => [pair[0].snapshotHash, s.get().revision]));
  assert.deepEqual(s.engine.db.delivery(pair[0].promptId), s.engine.db.delivery(pair[1].promptId));
  assert.equal(await s.engine.tick(), false);
  await release();
  const o = await s.until(approved);
  assert.deepEqual(o.stages![0].votes.map(v => v.role), ["peer", "lead", "backend"]);
  assert.equal(reportedUsage([o]).tokens, 150);
  assert.equal(reportedUsage([o]).byRole.reviewer.tokens, 50);
  assert.equal(reportedUsage([o]).byRole.auditor.tokens, 50);
  assert.deepEqual(s.held(), []);
});
test("E06: E1/E3 prontas, uma escritora, E2 espera aprovação de E1", async t => {
  const s = await setup(t, 2);
  const release = await s.block(true);
  assert.deepEqual(s.get().stages!.map(x => x.status), ["executing", "waiting", "ready"]);
  const other = new Supervisor(s.engine.store, s.fake, s.engine.root, false, true);
  await other.tick();
  assert.equal(s.fake.sent.length, 1);
  await release();
  await s.until(o => o.stages!.every(x => x.status === "approved"));
  assert.equal(s.fake.peakWrites, 1);
  assert.equal(s.fake.sent.filter(x => x.supervisionRole === "executing").length, 3);
  assert.deepEqual(s.held(), []);
});
for (const cap of [undefined, 1]) test(`E06: leitura serial com readConcurrency=${cap}`, async t => {
  const s = await setup(t, cap);
  await s.until(approved);
  assert.equal(s.fake.peakReads, 1);
  assert.deepEqual(s.held(), []);
});
test("E06: HTTP aceita 1..4 só por etapas; padrão novo 2", async t => {
  const s = await setup(t);
  const scheduler = new Scheduler(s.engine.store, s.fake, "opencode", s.engine.root);
  const server = createApp(s.engine.store, scheduler).listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  for (const cap of [0, 5, 1.5, 3, 4, undefined]) {
    const res: Response = await fetch(`http://127.0.0.1:${address.port}/api/supervised/queues`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        name: "Nova", requestId: randomUUID(), workspace: s.q.workspace, files: s.files, staged: cap !== 3, readConcurrency: cap,
      }),
    });
    assert.equal(res.status, cap === 4 || cap === undefined ? 201 : 400);
  }
  assert.deepEqual(s.engine.db.state().queues.filter(q => q.name === "Nova").map(q => q.readConcurrency).sort(), [2, 4]);
});
test("E06: orçamento do objetivo inclui consumo e rejeita a dupla antes de criar sessões", async t => {
  const s = await setup(t, 2);
  const o = await s.until(o => o.phase === "peer");
  s.engine.editLimits("q", { maxCostUsd: 0.025 }, o.id);
  await s.engine.tick();
  assert.equal(s.get().reviewPair, undefined);
  assert.equal(s.fake.sessions.size, 1);
  await s.until(o => o.status === "paused");
  assert.equal(s.fake.sessions.size, 2);
  assert.deepEqual(s.held(), []);
  s.engine.editLimits("q", { maxCostUsd: 1 }, o.id);
  s.engine.controlObjective(o.id, "resume");
  await s.until(approved);
  assert.equal(s.fake.sessions.size, 3);
});
test("E06: complemento do peer invalida o lead especulativo sem nova execução", async t => {
  const s = await setup(t, 2);
  const reply = s.fake.reply;
  s.fake.reply = task => {
    if (task.supervisionRole !== "peer") return reply(task);
    s.fake.reply = reply;
    return JSON.stringify({ version: 2, needsPages: [s.engine.db.delivery(task.promptId!).pages[0].id] });
  };
  const o = await s.until(approved);
  assert.deepEqual(o.runs.map(r => r.role), ["executing", "peer", "lead", "peer", "lead"]);
  assert.deepEqual(o.stages![0].votes.slice(0, 2).map(v => v.id), o.runs.slice(-2).map(r => r.id));
  assert.equal(o.runs[3].review?.rounds, 1);
  assert.deepEqual(s.held(), []);
});
test("E06: reserva transacional de leituras E1/E3, escopo, dono, revisão e três orçamentos", async t => {
  const s = await setup(t, 2);
  await s.engine.tick();
  const o = s.get(), db = s.engine.db;
  const req = { id: "a", role: "evidence" as const, mode: "shared-read" as const, stageId: "E1",
    revision: o.revision!, snapshotHash: "abc", estimate: { tokens: 100, costUsd: 1, runtimeMs: 40_000 } };
  const b = { ...req, id: "b", stageId: "E3" };
  const other = new Supervisor(s.engine.store, s.fake, s.engine.root, false, true);
  assert.equal(other.db.beginReservation(o.id, req), false);
  assert.equal(db.beginReservation(o.id, { ...req, stageId: "E2" }), false);
  assert.ok(db.beginReservation(o.id, req));
  assert.equal(db.beginReservation(o.id, { ...b, revision: "old" }), false);
  assert.equal(db.beginReservation(o.id, { ...b, snapshotHash: "other" }), false);
  assert.equal(db.beginReservation(o.id, { ...b, role: "executing", mode: "exclusive-write" }), false);
  assert.ok(db.beginReservation(o.id, b));
  db.finishReservation(o.id, b.id);
  for (const limits of [{ maxTokens: 150 }, { maxCostUsd: 1.5 }, { maxRuntimeMinutes: 1 }]) {
    db.saveQueue({ ...db.queue("q"), limits: { ...defaultSupervisedLimits, ...limits } });
    assert.equal(db.beginReservation(o.id, b), false);
  }
  db.finishReservation(o.id, req.id);
  s.engine.store.paused = true;
  assert.equal(db.beginReservation(o.id, b), false);
  s.engine.store.paused = false;
  assert.ok(db.beginReservation(o.id, b));
  assert.equal(s.fake.sessions.size, 0);
  db.finishReservation(o.id, b.id);
});
for (const action of ["cancel", "pause", "change", "evidence"]) test(`E06: ${action} na barreira descarta os dois votos`, async t => {
  const s = await setup(t, 2);
  const release = await s.block();
  if (action === "cancel") s.engine.controlObjective(s.get().id, "cancel");
  else if (action === "pause") s.engine.store.paused = true;
  else if (action === "evidence") s.engine.db.update(s.get().id, { evidence: s.get().evidence.map(e => ({ ...e, valid: false })) });
  else await writeFile(join(s.q.workspace, "new.ts"), "export const changed = true;");
  await release();
  const o = await s.until(o => !o.reviewPair);
  assert.deepEqual(o.stages![0].votes.map(v => v.verdict), ["obsolete", "obsolete"]);
  assert.equal(o.stages![1].status, action === "cancel" ? "cancelled" : "waiting");
  assert.deepEqual(s.held(), []);
});
for (const fail of ["create", "send", "409", "409-send"] as const) test(`E06: transporte ${fail}`, async t => {
  const s = await setup(t, 2);
  s.fake.fail = fail;
  const o = await s.until(o => approved(o) || o.status === "paused");
  assert.equal(approved(o), fail.startsWith("409"));
  if (fail.startsWith("409")) {
    assert.equal(s.fake.peakReads, 1);
    assert.deepEqual(s.fake.sent.map(t => t.promptId), o.runs.map(r => r.promptId));
  }
  assert.deepEqual(s.held(), []);
});
test("E06: reinício conserva reservas com sessão ativa e reconcilia sem reenviar", async t => {
  const s = await setup(t, 2);
  await s.until(o => !!o.reviewPair && o.runs.at(-1)?.dispatch === "sent");
  const engine = s.restart();
  s.fake.live = true;
  await engine.tick();
  assert.equal(s.held().length, 2);
  assert.ok(!approved(s.get()));
  s.fake.live = false;
  await s.until(approved);
  assert.deepEqual(s.held(), []);
  assert.equal(s.fake.sent.length, 3);
});
