import { config as loadEnv } from "dotenv";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { OpenCodeAdapter } from "../server/adapter";
import { Supervisor } from "../server/supervisor";
import { Store } from "../server/store";
import { Scheduler } from "../server/scheduler";
import { projectRoot } from "../server/config";
import { defaultSupervisedLimits, reportedUsage, type SupervisedQueue } from "../shared/supervised";

loadEnv({ path: join(projectRoot, ".env") });
if (!process.argv.includes("--run")) {
  console.log("Smoke isolado com chamadas reais de IA: npm run smoke:supervised -- --run [--compare]");
  process.exit(0);
}
const parent = join(projectRoot, "data", "supervised-smoke");
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "run-"));
const adapter = new OpenCodeAdapter();
const objective = `No projeto descartável, corrija gateway.mjs para que gateway("timeout") lance Error("TIMEOUT") e gateway("ok") retorne "OK". Preserve o teste de regressão existente chamado exatamente "regressao sucesso" e acrescente em gateway.test.mjs um teste sintético chamado exatamente "timeout sintetico", verificando assert.throws com a mensagem TIMEOUT. Execute os testes. Não altere outros arquivos nem asserções existentes.`;
const initial = {
  "gateway.mjs": 'export function gateway(value) { return "OK"; }\n',
  "gateway.test.mjs": 'import {test} from "node:test";\nimport assert from "node:assert/strict";\nimport {gateway} from "./gateway.mjs";\ntest("regressao sucesso",()=>assert.equal(gateway("ok"),"OK"));\n',
};
async function fixture(name: string) {
  const workspace = join(root, name);
  await mkdir(workspace);
  for (const [file, content] of Object.entries(initial)) await writeFile(join(workspace, file), content);
  return workspace;
}
const command = `"${process.execPath}" --test --test-reporter=tap gateway.test.mjs`;
const result: Record<string, unknown> = { root, initial, objective, command, startedAt: Date.now() };
console.log(`Projeto isolado e registros: ${root}`);
console.log(await adapter.health());
const workspace = await fixture("supervised-gateway");
const store = new Store(join(root, "supervised.sqlite"));
const engine = new Supervisor(store, adapter, root, false, true, join(root, "backups"));
const limits = { ...defaultSupervisedLimits, maxRuntimeMinutes: 40, maxTokens: 250_000, maxCostUsd: 10, maxCorrections: 3 };
const queue: SupervisedQueue = {
  id: randomUUID(), name: "Smoke Gateway", workspace, status: "running", model: process.env.OPENCODE_MODEL,
  commands: [{ id: "gateway-tests", parser: "tap", command }], limits: { ...limits, maxRuntimeMinutes: 90, maxTokens: 400_000, maxCostUsd: 15 },
  objectiveLimits: limits, createdAt: Date.now(), startedAt: Date.now(), reason: "",
};
engine.db.saveQueue(queue);
const [first, second] = engine.db.add(queue, [
  { path: "01-timeout.md", content: objective, watchSource: false },
  { path: "02-documentar.md", content: 'Crie README.md contendo exatamente "Gateway validado." e uma quebra de linha final. Preserve gateway.mjs, gateway.test.mjs e todos os testes existentes.', watchSource: false },
]);
let previous = "";
try {
  const deadline = Date.now() + 45 * 60_000;
  while (Date.now() < deadline) {
    await engine.tick();
    const objectives = engine.db.state().objectives;
    const summary = objectives.map(o => `${o.sourcePath}:${o.status}/${o.phase}`).join(" | ");
    if (summary !== previous) { console.log(summary); previous = summary; }
    if (objectives.some(o => ["paused", "failed", "blocked", "cancelled"].includes(o.status))) {
      throw new Error(objectives.find(o => o.status !== "completed" && o.status !== "pending")?.reason || "Smoke interrompido.");
    }
    if (objectives.every(o => o.status === "completed")) {
      if ((await readFile(join(workspace, "README.md"), "utf8")).trim() !== "Gateway validado.") throw new Error("README real não confere.");
      const one = engine.db.objective(first.id), two = engine.db.objective(second.id);
      if (!one.evidence.some(e => e.valid && e.cases.some(c => c.name === "timeout sintetico" && c.status === "passed"))) {
        throw new Error("Sintético obrigatório não comprovado.");
      }
      result.supervised = { status: "passed", objectives: [one, two].map(o => ({
        id: o.id, status: o.status, requirements: o.requirements, evidence: o.evidence, audits: o.audits,
        sessions: o.runs.map(r => ({ role: r.role, sessionId: r.sessionId })),
      })), usage: reportedUsage([one, two]) };
      console.log("Supervisionado: dois objetivos concluídos pelo backend, sessões distintas e teste sintético real aprovado.");
      break;
    }
    await delay(1500);
  }
  if (!result.supervised) throw new Error("Prazo do smoke supervisionado esgotado.");
} catch (error) {
  result.supervised = { status: "failed", error: (error as Error).message,
    objectives: engine.db.publicState().objectives };
  process.exitCode = 1;
  console.error((error as Error).message);
} finally {
  await engine.shutdown();
  store.close();
}
if (process.argv.includes("--compare")) {
  const classicWorkspace = await fixture("classic-gateway");
  const classicStore = new Store(join(root, "classic.sqlite"));
  const scheduler = new Scheduler(classicStore, adapter, "opencode", root);
  const task = classicStore.create({
    title: "Gateway · comparação clássica", objective, workspace: classicWorkspace, priority: 0,
    maxAttempts: 1, maxCycles: 2, maxRuntimeMinutes: 10, idleTimeoutMinutes: 2, maxTokens: 100_000, maxCostUsd: 3,
    validationCommand: command, model: process.env.OPENCODE_MODEL, autonomy: "supervised",
  }, "opencode");
  try {
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      await scheduler.tick();
      const current = classicStore.get(task.id);
      if (["completed", "paused", "failed", "cancelled"].includes(current.status)) {
        result.classic = { status: current.status, result: current.result, validationOutput: current.validationOutput,
          tokens: current.tokens, costUsd: current.costUsd };
        console.log(`Modo clássico, mesmo objetivo/base: ${current.status}`);
        break;
      }
      await delay(1500);
    }
    if (!result.classic) result.classic = { status: "timeout" };
  } finally { await scheduler.shutdown(); classicStore.close(); }
}
await writeFile(join(root, "smoke-result.json"), JSON.stringify(result, null, 2));
console.log(`Relatório: ${join(root, "smoke-result.json")}`);
