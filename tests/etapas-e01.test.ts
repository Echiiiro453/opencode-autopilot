import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FileDiffInfo } from "@opencode/client";
import type { Adapter, SessionSnapshot } from "../server/adapter";
import { diffsTruncated, emptySessionDetail, projectDiffs } from "../server/opencode-public";
import { Scheduler } from "../server/scheduler";
import { Store } from "../server/store";
import { auditSources, revision } from "../server/supervised-files";
import { discoverValidationCommand } from "../server/validation-discovery";
import { buildVerifierPrompt, validateReferences, verifierEvidence, type VerifierBundle } from "../server/verifier";
import { comProjetoGrande, conferirAmostra, criarMissao } from "./fixtures/etapas";

class FakeAdapter implements Adapter {
  result = "Concluí a entrega com sucesso.";
  async continue() {}
  patches: FileDiffInfo[] = [];
  async health() { return "ok"; }
  async create() {}
  async send() {}
  async interrupt() {}
  async inspect(): Promise<SessionSnapshot> {
    return {
      active: false, received: true, outcome: "succeeded", result: this.result,
      awaitingInput: false, tokens: 0, costUsd: 0, activityKey: "fim",
    };
  }
  async sessionDetail() {
    const diffs = projectDiffs(this.patches);
    return { ...emptySessionDetail(), diffs, diffsTruncated: diffsTruncated(this.patches, diffs) };
  }
}

async function setup(t: TestContext, instructionsMarkdown = "") {
  const root = await mkdtemp(join(tmpdir(), "autopilot-e01-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "proj");
  await mkdir(workspace);
  const store = new Store(":memory:");
  t.after(() => store.close());
  const adapter = new FakeAdapter();
  const scheduler = new Scheduler(store, adapter, "opencode", root);
  const { id } = store.create({
    title: "Entrega", objective: "Verifique os requisitos da entrega.", instructionsMarkdown,
    workspace: "proj", autonomy: "full", validationCommand: "", priority: 0, maxAttempts: 3,
    maxRuntimeMinutes: 30, idleTimeoutMinutes: 10, maxTokens: 100_000, maxCostUsd: 2,
  }, "opencode");
  const task = () => store.get(id);
  async function bundle(): Promise<VerifierBundle> {
    const current = task();
    const { diffs, diffsTruncated } = await adapter.sessionDetail();
    return {
      objective: current.objective, instructions: current.instructionsMarkdown ?? "", result: current.result,
      validationCommand: current.validationCommand, validationOutput: current.validationOutput,
      diffs, diffsTruncated, revision: revision(workspace).hash,
    };
  }
  return { workspace, adapter, scheduler, task, bundle };
}

test("E01: verificador recebe o último requisito do Markdown persistido", async t => {
  const missao = criarMissao();
  const { task, bundle } = await setup(t, missao);
  const fim = "## E4 — Integração\nDepende de E2 e E3. Verifique as duas entregas.\nFIM_ETAPAS_96494";
  assert.equal(task().instructionsMarkdown, missao);
  assert.ok(missao.indexOf(fim) > 80_000);
  const prompt = buildVerifierPrompt(await bundle());
  assert.ok(prompt.includes(missao.slice(0, 80_000)));
  assert.ok(prompt.includes(fim), "E4 e FIM_ETAPAS_96494 ausentes das instruções exibidas");
});

test("E01: verificador aceita citação literal do 51º arquivo alterado", async t => {
  const { workspace, adapter, bundle } = await setup(t);
  for (let i = 1; i <= 51; i++) {
    const file = `entrega-${i}.txt`;
    const texto = `CONTEUDO_${i}`;
    await writeFile(join(workspace, file), texto);
    adapter.patches.push({ file, patch: `@@ -0,0 +1 @@\n+${texto}`, additions: 1, deletions: 0, status: "added" });
  }
  const path = "entrega-51.txt", quote = await readFile(join(workspace, path), "utf8");
  const evidence = await bundle();
  const full = { ...evidence, diffs: adapter.patches, diffsTruncated: false };
  const verdict = { approved: true, justification: "Conferido.", gaps: [], references: [{ path, quote, pageId: verifierEvidence(full).pages.find(p => p.path === path)!.id }] };
  validateReferences(verdict, full);
  assert.doesNotThrow(() => validateReferences(verdict, evidence),
    `Arquivos projetados: ${evidence.diffs.length}/51; ${path} presente: ${evidence.diffs.some(d => d.file === path)}`);
});

test("E01: autonomia total não conclui só com relato em prosa sem validação", async t => {
  const { scheduler, task, workspace, adapter } = await setup(t);
  assert.equal(discoverValidationCommand(workspace), "");
  await scheduler.tick();
  assert.equal(task().status, "running");
  await scheduler.tick();
  const current = task();
  assert.equal(current.result, "Concluí a entrega com sucesso.");
  assert.equal(current.validationCommand, "");
  assert.equal(current.validationOutput, "");
  assert.notEqual(current.status, "completed", `${current.reason} validationOutput vazio.`);
  assert.equal(current.cycles, 1);
  adapter.result += "\nAUTOPILOT_DONE";
  await scheduler.tick();
  assert.equal(task().status, "completed");
});

test("E01: auditoria captura o último módulo de 2.800.000 caracteres", async () => {
  await comProjetoGrande(async (raiz, missao) => {
    await conferirAmostra(raiz, missao);
    const atual = revision(raiz);
    assert.equal(Object.keys(atual.files).length, 28);
    const { sources } = auditSources(raiz, atual);
    assert.ok(sources["modulo-27.txt"]?.endsWith("FIM_DO_ULTIMO_ARQUIVO"));
  });
});
