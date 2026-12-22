import { config as loadEnv } from "dotenv";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { OpenCodeAdapter } from "../server/adapter";
import { Store } from "../server/store";
import { projectRoot, resolveFromProject } from "../server/config";

loadEnv({ path: join(projectRoot, ".env") });

// Creates only an empty session. No prompt, provider call or workspace command.
const store = new Store(":memory:");
const adapter = new OpenCodeAdapter();
const task = store.create({
  title: "Diagnóstico de integração", objective: "Verificar o contrato da API sem executar IA.",
  workspace: process.env.WORKSPACE_ROOT ? resolveFromProject(process.env.WORKSPACE_ROOT) : projectRoot, priority: 0,
  maxAttempts: 1, maxRuntimeMinutes: 1, idleTimeoutMinutes: 1,
  maxTokens: 1000, maxCostUsd: 1, validationCommand: "",
}, "opencode");
task.sessionId = `ses_${randomUUID().replaceAll("-", "")}`;
task.promptId = `msg_${randomUUID().replaceAll("-", "")}`;
let created = false;
try {
  console.log(await adapter.health());
  await adapter.create(task);
  created = true;
  const snapshot = await adapter.inspect(task);
  if (snapshot.received || snapshot.active) throw new Error("A sessão de diagnóstico deveria estar vazia.");
  await adapter.interrupt(task);
  console.log("Criação, consulta, inbox, permissões, formulários, jobs e interrupção: OK.");
  console.log("Nenhum prompt enviado; nenhuma chamada de IA realizada.");
} finally {
  try {
    if (created) {
      const endpoint = process.env.OPENCODE_URL ? undefined : await Service.discover();
      if (process.env.OPENCODE_URL || endpoint) {
        const client = OpenCode.make({
          baseUrl: process.env.OPENCODE_URL || endpoint!.url,
          headers: endpoint ? Service.headers(endpoint) : process.env.OPENCODE_TOKEN
            ? { authorization: `Bearer ${process.env.OPENCODE_TOKEN}` } : {},
        });
        await client.session.remove({ sessionID: task.sessionId }, { signal: AbortSignal.timeout(12_000) });
      }
    }
  } catch (error) {
    console.error("Aviso: não foi possível remover a sessão de diagnóstico.", error);
  } finally {
    store.close();
  }
}
