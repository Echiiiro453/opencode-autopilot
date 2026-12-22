import { config as loadEnv } from "dotenv";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { OpenCodeAdapter } from "../server/adapter";
import { Store } from "../server/store";
import { projectRoot, resolveFromProject } from "../server/config";

loadEnv({ path: join(projectRoot, ".env") });

// The custom permission below has no tool/action behind it. No prompt or command is executed.
const endpoint = process.env.OPENCODE_URL ? undefined : await Service.discover();
if (!process.env.OPENCODE_URL && !endpoint) throw new Error("Serviço OpenCode não encontrado.");
const client = OpenCode.make({
  baseUrl: process.env.OPENCODE_URL || endpoint!.url,
  headers: endpoint ? Service.headers(endpoint) : process.env.OPENCODE_TOKEN
    ? { authorization: `Bearer ${process.env.OPENCODE_TOKEN}` } : {},
});
const store = new Store(":memory:");
const task = store.create({
  title: "Diagnóstico de autorizações", objective: "Verificar a integração de permissões sem executar ferramentas.",
  workspace: process.env.WORKSPACE_ROOT ? resolveFromProject(process.env.WORKSPACE_ROOT) : projectRoot, priority: 0, maxAttempts: 1,
  maxRuntimeMinutes: 1, idleTimeoutMinutes: 1, maxTokens: 1000, maxCostUsd: 1, validationCommand: "",
}, "opencode");
const adapter = new OpenCodeAdapter();
const sessionID = `ses_${randomUUID().replaceAll("-", "")}`;
const action = "autopilot.integration_check";
task.sessionId = sessionID;
let created = false;
const request = () => ({ signal: AbortSignal.timeout(12_000) });
try {
  await client.session.create({
    id: sessionID, title: task.title, location: { directory: task.workspace },
    permissions: [{ action, resource: "*", effect: "ask" }],
  }, request());
  created = true;
  for (const decision of ["once", "reject"] as const) {
    const permission = await client.permission.create({ sessionID, action, resources: ["local-verification"] }, request());
    assert.equal(permission.effect, "ask");
    const detail = await adapter.sessionDetail(task);
    assert.ok(detail.permissions.some(item => item.id === permission.id));
    await adapter.replyPermission(task, permission.id, decision);
    const remaining = await client.permission.list({ sessionID }, request());
    assert.ok(!remaining.some(item => item.id === permission.id));
    console.log(`[OK] Pedido real exibido e ${decision === "once" ? "autorizado uma vez" : "rejeitado"}.`);
  }
  console.log("Verificação concluída sem prompt, modelo ou execução de ferramentas.");
} finally {
  try {
    if (created) await client.session.remove({ sessionID }, request());
  } catch (error) {
    console.error("Aviso: não foi possível remover a sessão de diagnóstico.", error);
  } finally {
    store.close();
  }
}
