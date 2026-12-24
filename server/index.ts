import { config as loadEnv } from "dotenv";
import { join } from "node:path";
import { Store } from "./store";
import { DemoAdapter, OpenCodeAdapter } from "./adapter";
import { telegramAlerts, telegramTaskAlerts, taskStatusObserver, telegramObjectiveProgress, objectivePhaseObserver } from "./telegram";
import { Scheduler } from "./scheduler";
import { createApp } from "./app";
import { acquireInstanceLock } from "./instance-lock";
import { parsePort, projectRoot, resolveFromProject } from "./config";

// Always read the project's own .env, regardless of the working directory.
loadEnv({ path: join(projectRoot, ".env") });

const mode = process.env.AUTOPILOT_MODE ?? "demo";
if (mode !== "demo" && mode !== "opencode") throw new Error("AUTOPILOT_MODE deve ser demo ou opencode.");
const root = process.env.WORKSPACE_ROOT ? resolveFromProject(process.env.WORKSPACE_ROOT) : projectRoot;
const allowAnyWorkspace = ["1", "true"].includes((process.env.AUTOPILOT_ANY_WORKSPACE ?? "").trim().toLowerCase());
const store = new Store(resolveFromProject(process.env.AUTOPILOT_DB || `data/autopilot-${mode}.sqlite`));
const releaseLock = acquireInstanceLock(store.db);
const scheduler = new Scheduler(store, mode === "demo" ? new DemoAdapter() : new OpenCodeAdapter(), mode, root, allowAnyWorkspace);
const taskAlert = mode === "opencode" ? telegramTaskAlerts(process.env.AUTOPILOT_TELEGRAM_TOKEN, process.env.AUTOPILOT_TELEGRAM_CHAT_ID) : undefined;
const objectiveProgress = mode === "opencode" ? telegramObjectiveProgress(process.env.AUTOPILOT_TELEGRAM_TOKEN, process.env.AUTOPILOT_TELEGRAM_CHAT_ID) : undefined;
if (mode === "opencode") {
  scheduler.supervisor.notifyObjective = telegramAlerts(process.env.AUTOPILOT_TELEGRAM_TOKEN, process.env.AUTOPILOT_TELEGRAM_CHAT_ID);
}
// Keep notification credentials out of child process environments.
delete process.env.AUTOPILOT_TELEGRAM_TOKEN;
delete process.env.AUTOPILOT_TELEGRAM_CHAT_ID;
const app = createApp(store, scheduler);
if (taskAlert) {
  const observe = taskStatusObserver(store.list(), taskAlert);
  const observeObjectives = objectiveProgress ? objectivePhaseObserver(scheduler.supervisor.db.state().objectives, objectiveProgress) : undefined;
  const broadcast = store.onChange;
  store.onChange = () => {
    broadcast();
    try { observe(store.list()); observeObjectives?.(scheduler.supervisor.db.state().objectives); } catch { console.warn("Falha ao acompanhar alertas de tarefas."); }
  };
}
const port = parsePort(process.env.PORT);
export const server = app.listen(port, "127.0.0.1", () => {
  console.log(`Autopilot em http://127.0.0.1:${port} · modo ${mode}`);
  scheduler.start();
});
let failed = false;
server.on("error", error => {
  if (failed) return;
  failed = true;
  console.error(`Autopilot não conseguiu iniciar na porta ${port}: ${error.message}`);
  releaseLock();
  store.close();
  process.exit(1);
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(1), 15_000);
  deadline.unref();
  try {
    await scheduler.shutdown();
  } catch (error) {
    console.error("Erro durante o encerramento do Autopilot.", error);
  }
  server.closeAllConnections();
  server.close(() => { releaseLock(); store.close(); process.exit(0); });
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
