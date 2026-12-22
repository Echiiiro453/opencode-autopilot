import { config as loadEnv } from "dotenv";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Snapshot, Task } from "../shared/types";
import { parsePort, projectRoot } from "../server/config";

loadEnv({ path: join(projectRoot, ".env") });

// Explicit opt-in: this verification sends one real prompt to the configured model.
if (!process.argv.includes("--run")) {
  console.log("Este teste envia uma tarefa real ao modelo configurado. Execute npm run smoke:real -- --run.");
  process.exit(0);
}
const url = `http://127.0.0.1:${parsePort(process.env.PORT)}`;
async function state(): Promise<Snapshot> {
  const response = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Não foi possível consultar o Autopilot.");
  return await response.json() as Snapshot;
}
async function post(path: string, body: unknown) {
  const response = await fetch(`${url}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Autopilot respondeu HTTP ${response.status}.`);
  return response.json();
}
const initial = await state();
if (initial.mode !== "opencode" || !initial.connection.ok) throw new Error("Ative o modo real e conecte o OpenCode antes do teste.");
if (initial.paused || initial.tasks.some(task => ["pending", "running", "validating"].includes(task.status))) {
  throw new Error("O teste exige fila liberada e vazia para não interferir no seu trabalho.");
}
const directory = join(resolve(initial.workspaceRoot), "data", "smoke-real");
await mkdir(directory, { recursive: true });
const workspace = await mkdtemp(join(directory, "run-"));
const marker = `AUTOPILOT_OK_${randomUUID()}`;
const task = await post("/api/tasks", {
  title: "Verificação real do Autopilot",
  objective: `Teste de integração autorizado. Na pasta atual, crie somente o arquivo autopilot-check.txt contendo exatamente ${marker}, com ou sem uma quebra de linha final. Não leia outros arquivos nem explore outras pastas. Não use subagentes, não rode comandos e não altere configuração ou permissões. Ao terminar, informe apenas que o arquivo foi criado. O supervisor fará a validação determinística.`,
  workspace, maxAttempts: 1, maxRuntimeMinutes: 3, idleTimeoutMinutes: 2,
  maxTokens: 100_000, maxCostUsd: 1,
  validationCommand: `"${process.execPath}" -e "const fs=require('node:fs'); const assert=require('node:assert/strict'); assert.equal(fs.readFileSync('autopilot-check.txt','utf8').trim(),'${marker}'); console.log('Arquivo real verificado: OK')"`,
}) as Task;
console.log(`Tarefa: ${task.id}\nPasta de teste: ${workspace}`);
let previous = "";
let settled = false;
try {
  const deadline = Date.now() + 220_000;
  while (Date.now() < deadline) {
    const current = (await state()).tasks.find(item => item.id === task.id);
    if (!current) throw new Error("Tarefa não encontrada após cadastro.");
    if (current.status !== previous) {
      console.log(`Estado: ${current.status}`);
      previous = current.status;
    }
    if (current.status === "completed") {
      if ((await readFile(join(workspace, "autopilot-check.txt"), "utf8")).trim() !== marker) {
        throw new Error("Conteúdo do arquivo diferente do esperado.");
      }
      if (!current.validationOutput.includes("Arquivo real verificado: OK")) throw new Error("Validação determinística não foi registrada.");
      settled = true;
      console.log(`SUCESSO: sessão real, arquivo criado e validação aprovada.\nTokens reportados: ${current.tokens}\nCusto reportado: US$ ${current.costUsd}\nRelatório: ${url}/api/tasks/${task.id}/report`);
      break;
    }
    if (["failed", "paused", "cancelled"].includes(current.status)) {
      settled = true;
      throw new Error(`Teste encerrado: ${current.status}. Consulte a tarefa ${task.id} no painel.`);
    }
    await delay(1500);
  }
  if (!settled) throw new Error("Tempo de verificação esgotado.");
} finally {
  if (!settled) await post(`/api/tasks/${task.id}/cancel`, {}).catch(() => {});
}
