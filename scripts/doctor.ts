import { config as loadEnv } from "dotenv";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { isChatModel, isSelectableAgent, projectModel } from "../server/opencode-public";
import { isSupportedNode, parsePort, projectRoot, resolveFromProject } from "../server/config";

loadEnv({ path: join(projectRoot, ".env") });

const root = process.env.WORKSPACE_ROOT ? resolveFromProject(process.env.WORKSPACE_ROOT) : projectRoot;
const mode = process.env.AUTOPILOT_MODE || "demo";
const configuredModel = process.env.OPENCODE_MODEL?.trim();
const result = (ok: boolean, label: string) => {
  console.log(`${ok ? "[OK]" : "[FALHA]"} ${label}`);
  if (!ok) process.exitCode = 1;
};
console.log("Diagnóstico local · sem chamadas de IA\n");
result(isSupportedNode(process.versions.node), `Node.js ${process.versions.node} (exige >= 22.13)`);
result(existsSync(root), `Raiz autorizada: ${root}`);
result(existsSync(join(projectRoot, "dist", "index.html")), "Painel compilado");
result(mode === "opencode" || mode === "demo", `Modo: ${mode}`);
if (mode === "demo") {
  console.log("[INFO] Modo demo: o OpenCode não é necessário e não será consultado.");
} else {
  try {
    const endpoint = process.env.OPENCODE_URL ? undefined : await Service.discover();
    if (!process.env.OPENCODE_URL && !endpoint) throw new Error("Serviço ausente");
    const client = OpenCode.make({
      baseUrl: process.env.OPENCODE_URL || endpoint!.url,
      headers: endpoint ? Service.headers(endpoint) : process.env.OPENCODE_TOKEN
        ? { authorization: `Bearer ${process.env.OPENCODE_TOKEN}` } : {},
    });
    const options = { signal: AbortSignal.timeout(12_000) };
    const info = await client.server.info(options);
    result(true, `OpenCode ${info.version} conectado e autenticado`);
    const [models, fallback, agents] = await Promise.all([
      client.model.list({ location: { directory: root }, types: ["chat"] }, options),
      client.model.default({ location: { directory: root } }, options),
      client.agent.list({ location: { directory: root } }, options),
    ]);
    // ModelInfo contains provider settings and may contain credentials.
    // Compare through the same strict projection the panel uses.
    const catalog = models.data.filter(isChatModel).map(projectModel);
    const selected = configuredModel
      || (fallback.data ? projectModel(fallback.data).id : "");
    result(!!selected && catalog.some(model => model.id === selected),
      `Modelo configurado: ${selected || "nenhum"}`);
    result(agents.data.some(agent => agent.id === "build" && isSelectableAgent(agent)),
      "Agente de execução disponível");
  } catch {
    result(false, "Não foi possível consultar o OpenCode. Abra o aplicativo e confira OPENCODE_URL, se configurada.");
  }
}
try {
  const response = await fetch(`http://127.0.0.1:${parsePort(process.env.PORT)}/api/state`, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error("API indisponível");
  const state = await response.json() as { mode: string; paused: boolean; tasks: unknown[] };
  result(state.mode === mode, `API ativa · ${state.mode} · ${state.tasks.length} tarefas · fila ${state.paused ? "pausada" : "liberada"}`);
} catch {
  console.log("[INFO] API não está ativa. Inicie com Iniciar Autopilot.cmd ou npm run open.");
}
