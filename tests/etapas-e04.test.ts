import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Adapter, SessionSnapshot } from "../server/adapter";
import { asPages, changeSet, completeDelivery, requestProgress, selectForReview, validateCitation, type Delivery } from "../server/etapas-evidence";
import { emptySessionDetail, projectDiffs } from "../server/opencode-public";
import { Scheduler } from "../server/scheduler";
import { Store } from "../server/store";
import { revision } from "../server/supervised-files";
import { Supervisor } from "../server/supervisor";
import { validate } from "../server/validator";
import { buildVerifierPrompt, validateReferences, verifierEvidence } from "../server/verifier";
import { defaultSupervisedLimits, type SupervisedQueue } from "../shared/supervised";
import type { Task } from "../shared/types";
import { comProjetoGrande, criarMissao } from "./fixtures/etapas";

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "e04-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test("E04: projeção privada acima de 200k, última página obrigatória e citação", () => {
  const raw = Array.from({ length: 60 }, (_, i) => ({
    file: `src/${i}.ts`, patch: "x".repeat(i === 59 ? 48_000 : 3500) + `FIM_${i}`, additions: 1, deletions: 0, status: "added" as const,
  }));
  const diffs = projectDiffs(raw);
  assert.ok(!JSON.stringify(diffs).includes("FIM_59"));
  const bundle = { diffs, revision: "rev", objective: "Confira src/59.ts", instructions: "", result: "",
    validationCommand: "", validationOutput: "", diffsTruncated: true };
  const prompt = buildVerifierPrompt(bundle);
  assert.ok(prompt.includes("FIM_59") && prompt.length <= 300_000);
  const pageId = verifierEvidence(bundle).pages.find(p => p.text.includes("FIM_59"))!.id;
  const verdict = { approved: true, justification: "OK", gaps: [], references: [{ path: "src/59.ts", quote: "FIM_59", pageId }] };
  validateReferences(verdict, bundle);
  const incomplete = { ...bundle, diffs: structuredClone(diffs) };
  assert.ok(verifierEvidence(incomplete).counts.pending);
  assert.throws(() => validateReferences({ ...verdict, references: [{ path: "src/0.ts", quote: "FIM_0",
    pageId: verifierEvidence(incomplete).pages.find(p => p.path === "src/0.ts")!.id }] }, incomplete), /pendentes/);
});

test("E04: seção interna e fim de documento acima do orçamento são citáveis", () => {
  const section = "## Integração\nREQUISITO_INTERNO";
  const bundle = { objective: "Confira integração", instructions: "a".repeat(330_000) + "\n" + section + "\n" +
    "z".repeat(330_000) + "FIM_DO_DOCUMENTO", result: "", validationCommand: "", validationOutput: "",
    diffs: [], diffsTruncated: false, revision: "rev" };
  const prompt = buildVerifierPrompt(bundle);
  assert.ok(prompt.length <= 300_000 && prompt.includes("[truncado]"));
  validateReferences({ approved: true, justification: "OK", gaps: [],
    references: [section, "FIM_DO_DOCUMENTO"].map(quote => ({ path: "instrucoes.txt", quote,
      pageId: verifierEvidence(bundle).pages.find(p => p.text.includes(quote))!.id })) }, bundle);
});

test("E04: UTF-16, continuação, redação antes da citação e isolamento de revisão", () => {
  const source = { text: "abc🧪\npassword=nao-expor\nfim", revision: "r", path: "a" };
  const pages = asPages([source], 4);
  assert.deepEqual(pages, asPages([source], 4));
  assert.equal(pages[0].end, 3);
  assert.equal(pages[0].continuation, pages[1].id);
  assert.equal(pages.at(-1)?.endLine, 3);
  assert.equal(pages.map(p => p.text).join(""), "abc🧪\npassword=[REDACTED]\nfim");
  const ref = { path: "a", quote: "[REDACTED]", pageId: pages.find(p => p.text.includes("[REDACTED]"))!.id };
  assert.ok(validateCitation(ref, pages, "r"));
  assert.ok(!validateCitation(ref, pages.slice(0, 1), "r"));
  assert.ok(!validateCitation({ ...ref, pageId: pages[0].id }, pages, "r"));
  assert.ok(!validateCitation(ref, pages, "old"));
  assert.ok(!validateCitation({ ...ref, quote: "nao-expor" }, pages, "r"));
});

test("E04 R2: alterações sensíveis, binárias, vazias e removidas exigem fonte ou dispensa explícita", async t => {
  const root = await temp(t);
  await writeFile(join(root, ".env"), "inicial");
  await writeFile(join(root, "removido"), "antes");
  const baseline = revision(root);
  await writeFile(join(root, ".env"), "NUNCA_ENTREGAR");
  await writeFile(join(root, "asset.bin"), Buffer.from([0, 1, 2]));
  await writeFile(join(root, "vazio"), "");
  await writeFile(join(root, "app.ts"), "export const pronto = true;");
  await rm(join(root, "removido"));
  const current = revision(root);
  const input = { changeSet: changeSet(baseline, current, root), document: "", requirements: [], validationEvidence: [], budget: 20_000 };
  const capture = selectForReview(input);
  const paths = [".env", "asset.bin", "removido", "vazio"];
  assert.deepEqual(capture.omissions.map(o => o.path).sort(), paths);
  assert.equal(capture.counts.pending, 4);
  assert.ok(!completeDelivery(capture, current.hash));
  assert.ok(!JSON.stringify(capture).includes("NUNCA_ENTREGAR"));
  const waived = selectForReview({ ...input, evidenceExclusions: paths });
  assert.equal(waived.counts.waived, 4);
  assert.ok(waived.omissions.every(o => o.source === "config"));
  assert.ok(completeDelivery(waived, current.hash));
  assert.ok(waived.pages.some(p => p.path === "app.ts"));
});

test("E04 R2: captura para antes de abrir fontes fora da janela e retoma pelo índice", async t => {
  const root = await temp(t);
  for (let i = 0; i < 8; i++) await writeFile(join(root, `modulo-${i}.txt`), "x".repeat(900_000));
  const current = revision(root);
  const set = changeSet(current, current, root);
  let reads = 0;
  const input = { changeSet: { ...set, read(path: string, previous?: boolean) {
    reads++;
    return set.read(path, previous);
  } }, requirements: [], document: "", validationEvidence: [], budget: 30_000 };
  let delivery = selectForReview(input);
  assert.ok(reads < set.paths.length && delivery.unindexedFiles && delivery.nextIndex);
  assert.ok(!completeDelivery(delivery, current.hash));
  const ids = new Set(delivery.available.map(p => p.id));
  while (delivery.nextIndex) {
    const { indexOffset } = requestProgress([delivery.nextIndex], delivery);
    delivery = selectForReview({ ...input, indexOffset });
    for (const p of delivery.available) ids.add(p.id);
  }
  assert.equal(ids.size, delivery.counts.omitted);
  assert.ok(completeDelivery(delivery, current.hash));
  const id = delivery.available.at(-1)!.id;
  requestProgress([id], delivery);
  assert.ok(selectForReview({ ...input, needsPages: [id] }).pages.some(p => p.id === id));
});

test("E04: inventário reconhece renomeação, remoção, adição e modificação sem expor segredos", async t => {
  const root = await temp(t);
  for (const path of ["antes", "atual"]) {
    await mkdir(join(root, path));
    for (const file of ["a", "b", "c", ".env"]) await writeFile(join(root, path, file), file);
  }
  const original = join(root, "antes"), workspace = join(root, "atual");
  await rename(join(workspace, "a"), join(workspace, "novo"));
  await rm(join(workspace, "b"));
  await writeFile(join(workspace, "c"), "modificado");
  await writeFile(join(workspace, "d"), "criado");
  const set = changeSet(revision(original), revision(workspace), workspace, original);
  assert.deepEqual(set.changes.find(c => c.kind === "renamed"), { kind: "renamed", from: "a", path: "novo" });
  assert.deepEqual(set.changes.map(c => c.kind).sort(), ["added", "deleted", "modified", "renamed"]);
  const capture = selectForReview({ changeSet: set, requirements: [], document: "", validationEvidence: [], budget: 10_000 });
  assert.ok(capture.pages.some(p => p.path === "@anterior/b" && p.text === "b"));
  assert.equal(set.read(".env"), undefined);
  assert.equal(set.read("../antes/a"), undefined);
});

test("E04: caso inicial preservado, cauda visual limitada, saída não zero prevalece", async t => {
  const root = await temp(t);
  await writeFile(join(root, "run.cjs"), `console.log("not ok 1 - falha inicial");console.log("x".repeat(70000));console.log("ok 2 - final");process.exitCode=7`);
  const result = await validate("node run.cjs", root, new AbortController().signal, "tap");
  assert.deepEqual(result.cases, [{ name: "falha inicial", status: "failed" }, { name: "final", status: "passed" }]);
  assert.ok(!result.output.includes("falha inicial") && result.output.length < 64_100);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 7);
  const wrong = await validate("node run.cjs", root, new AbortController().signal, "pytest");
  assert.deepEqual(wrong.cases, []);
});

test("E04 R2: linha TAP longa preserva falha e marca truncamento", async t => {
  const root = await temp(t);
  await writeFile(join(root, "long.cjs"), `console.log("not ok 1 - falha " + "x".repeat(70000)); console.log("ok 2 - depois")`);
  const result = await validate("node long.cjs", root, new AbortController().signal, "tap");
  assert.equal(result.casesTruncated, true);
  assert.equal(result.cases?.[0].status, "failed");
  assert.ok(result.cases?.[0].name.startsWith("falha "));
  assert.equal(result.cases?.[1].name, "depois");
});

class Fake implements Adapter {
  sessions = new Set<string>();
  answers = new Map<string, string>();
  readOnly = new Set<string>();
  repair = "";
  answer!: (task: Task, text: string) => string;
  async health() { return "ok"; }
  async create(task: Task, options?: { readOnly: boolean }) {
    this.sessions.add(task.sessionId!);
    if (options?.readOnly) this.readOnly.add(task.sessionId!);
  }
  async send() {}
  async sessionDetail() { return emptySessionDetail(); }
  async sendText(task: Task, text: string) { this.answers.set(task.promptId!, this.answer(task, text)); }
  async continue(task: Task, text: string) { this.repair = text; }
  async interrupt() {}
  async inspect(task: Task): Promise<SessionSnapshot> {
    const latestResult = this.answers.get(task.promptId!);
    return { exists: this.sessions.has(task.sessionId!), active: false, received: true, promptReceived: !!latestResult,
      outcome: "succeeded", result: "feito\nAUTOPILOT_DONE", latestResult, tokens: 0, costUsd: 0, activityKey: "fim", awaitingInput: false };
  }
}

for (const repeat of [false, true]) test(`E04: 2,8M em sessões limpas, ${repeat ? "pausa sem ganho" : "conclusão com página complementar"}`, async t => {
  const root = await temp(t);
  await comProjetoGrande(async (workspace, content) => {
    const store = new Store(":memory:");
    const fake = new Fake();
    const engine = new Supervisor(store, fake, root, true, true, join(root, "backups"));
    const q: SupervisedQueue = { id: "q", name: "Entrega", workspace, status: "running", commands: [],
      staged: repeat, rigorous: repeat, dualReview: repeat,
      limits: defaultSupervisedLimits, objectiveLimits: defaultSupervisedLimits, createdAt: Date.now(), startedAt: null, reason: "" };
    engine.db.saveQueue(q);
    const [o] = engine.db.add(q, [{ path: "missao.md", content, watchSource: false }]);
    const prompts: string[] = [], deliveries: Delivery[] = [];
    let requested = "";
    fake.answer = (task, text) => {
      if (task.supervisionRole === "planning" || task.supervisionRole === "secondPlan") return JSON.stringify({ ambiguity: "", requirements: [
        { source: "FIM_ETAPAS_96494", kind: "obligation", verification: "review", acceptance: "Confira modulo-27.txt" },
      ] });
      if (task.supervisionRole === "coverage") return JSON.stringify({ omissions: [], ambiguity: "", verdicts: [],
        ...(repeat ? { stages: [{ id: "E1", title: "Entrega", requirements: ["R001"], commands: [], dependsOn: [] }] } : {}) });
      if (task.supervisionRole === "executing") return "AUTOPILOT_AUDIT";
      prompts.push(text);
      const delivery: Delivery = JSON.parse(text.split("\n").at(-1)!);
      deliveries.push(delivery);
      requested ||= delivery.available[0].id;
      if (repeat || prompts.length === 1) return JSON.stringify({ version: 2, needsPages: [requested] });
      return JSON.stringify({ version: 2, omissions: [], ambiguity: "", verdicts: [{ requirementId: "R001", approved: true,
        justification: "Verificado", evidenceIds: [], references: [{ path: "modulo-27.txt", quote: "FIM_DO_ULTIMO_ARQUIVO",
          pageId: delivery.pages.find(p => p.text.includes("FIM_DO_ULTIMO_ARQUIVO"))!.id }] }] });
    };
    try {
      for (let i = 0; i < 55 && !["paused", "completed", "blocked"].includes(engine.db.objective(o.id).status); i++) await engine.tick();
      const done = engine.db.objective(o.id);
      assert.equal(done.status, repeat ? "paused" : "completed", done.reason);
      assert.equal(done.corrections, 0);
      assert.equal(done.audits.length, repeat ? 0 : 1);
      if (repeat) {
        assert.match(done.reason, /sem progresso/);
        assert.deepEqual(done.stages?.[0].votes, []);
      }
      assert.equal(prompts.length, repeat ? 3 : 2);
      assert.ok(prompts.every(p => p.length <= 400_000 && p.includes("FIM_DO_ULTIMO_ARQUIVO")));
      assert.ok(deliveries.every(d => d.available.length > 120 && !d.indexTruncated && !d.unindexedFiles));
      requestProgress([deliveries[0].available.at(-1)!.id], deliveries[0]);
      console.log("E04_PROMPTS", prompts.map(p => p.length));
      assert.ok(deliveries[1].pages.some(p => p.id === requested));
      const runs = done.runs.filter(r => r.role === (repeat ? "peer" : "auditing"));
      assert.equal(new Set(runs.map(r => r.sessionId)).size, prompts.length);
      assert.ok(runs.every(r => r.revision === done.revision && fake.readOnly.has(r.sessionId)));
      assert.ok(!JSON.stringify(engine.db.publicState()).includes("FIM_DO_ULTIMO_ARQUIVO"));
      engine.db.expireDeliveries(Date.now() + 8 * 86_400_000);
      if (repeat) assert.deepEqual(engine.db.delivery(runs[0].promptId), deliveries[0]);
      else assert.throws(() => engine.db.delivery(runs[0].promptId));
    } finally { await engine.shutdown(); store.close(); }
  });
});

test("E04: continue recebe pendências numeradas e referências sem repetir missão", async t => {
  const root = await temp(t);
  await mkdir(join(root, "proj"));
  const store = new Store(":memory:"), fake = new Fake();
  const scheduler = new Scheduler(store, fake, "opencode", root);
  t.after(async () => { await scheduler.shutdown(); store.close(); });
  const objective = "Confira o objetivo original em detalhes.";
  store.create({ title: "Entrega", workspace: "proj", objective, instructionsMarkdown: criarMissao(), verifierModel: "p/revisor",
    validationCommand: "", priority: 0, maxAttempts: 3, maxRuntimeMinutes: 30, idleTimeoutMinutes: 10,
    maxTokens: 100_000, maxCostUsd: 2, maxCycles: 1 }, "opencode");
  fake.answer = (task, text) => {
    if (task.verifier?.rounds === 1) {
      const id = text.match(/--- \*([0-9a-f]{64}) \d+-\d+ instrucoes.txt/)![1];
      return JSON.stringify({ version: 2, needsPages: [id] });
    }
    return JSON.stringify({ approved: false, justification: "Falta cobertura", gaps: ["Teste o vazio"],
      references: [{ path: "instrucoes.txt", quote: "FIM_ETAPAS_96494" }] });
  };
  await scheduler.tick();
  await scheduler.tick();
  for (let i = 0; i < 100 && !fake.repair; i++) await wait(10);
  assert.equal(fake.readOnly.size, 1, "as respostas de contexto e parecer continuam na mesma sessão revisora");
  assert.match(fake.repair, /Pendências.*\n1\. Falta cobertura\n2\. Teste o vazio/);
  assert.match(fake.repair, /Referências: instrucoes.txt #[a-f0-9]{64}/);
  assert.doesNotMatch(fake.repair, /#undefined/);
  assert.ok(!fake.repair.includes(objective) && !fake.repair.includes("FIM_ETAPAS_96494"));
});

test("E04 R2: sessionDetail vazio impede aprovação clássica apesar de citação válida", async t => {
  const root = await temp(t);
  await mkdir(join(root, "proj"));
  const store = new Store(":memory:"), fake = new Fake();
  const scheduler = new Scheduler(store, fake, "opencode", root);
  t.after(async () => { await scheduler.shutdown(); store.close(); });
  const { id } = store.create({ title: "Entrega", workspace: "proj", objective: "Confira o objetivo", verifierModel: "p/revisor",
    validationCommand: "", priority: 0, maxAttempts: 3, maxRuntimeMinutes: 30, idleTimeoutMinutes: 10,
    maxTokens: 100_000, maxCostUsd: 2, maxCycles: 1 }, "opencode");
  const prompts: string[] = [];
  fake.answer = (_, text) => {
    prompts.push(text);
    return JSON.stringify({ approved: true, justification: "Conferido", references: [{ path: "objetivo.txt",
      quote: "Confira", pageId: text.match(/--- \*([a-f0-9]{64}) \d+-\d+ objetivo.txt/)![1] }] });
  };
  await scheduler.tick();
  await scheduler.tick();
  for (let i = 0; i < 100 && store.get(id).status !== "paused"; i++) await wait(10);
  assert.equal(store.get(id).status, "paused");
  assert.equal(store.get(id).verifier?.evidence?.pending, 1);
  assert.equal(prompts.length, 3);
  assert.ok(prompts.every(text => text.includes('"pending":1')));
});
