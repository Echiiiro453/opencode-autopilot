import { config as loadEnv } from "dotenv";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parsePort, projectRoot, resolveFromProject } from "../server/config";

loadEnv({ path: join(projectRoot, ".env") });

const port = parsePort(process.env.PORT);
const url = `http://127.0.0.1:${port}`;

function openBrowser() {
  if (process.argv.includes("--no-browser")) return;
  const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => console.log(`Abra ${url} no navegador.`));
  child.unref();
}

// Any HTTP answer on the port means something is already there. Only an
// Autopilot with the same mode/workspace counts as "already running";
// anything else is a port conflict, reported immediately instead of
// hanging while waiting for a listening event that will never come.
type ExistingState = { mode?: string; workspaceRoot?: string };
let existing: ExistingState | null = null as ExistingState | null;
let portAnswered = false;
try {
  const response = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(2500) });
  portAnswered = true;
  if (response.ok) {
    existing = await response.json().catch(() => null) as ExistingState | null;
  }
} catch { /* nothing listening: normal first start */ }

const expectedRoot = process.env.WORKSPACE_ROOT
  ? resolveFromProject(process.env.WORKSPACE_ROOT) : projectRoot;
if (existing?.workspaceRoot === expectedRoot
  && existing.mode === (process.env.AUTOPILOT_MODE || "demo")) {
  console.log(`Autopilot já está em execução em ${url}.`);
  openBrowser();
} else if (portAnswered) {
  throw new Error(`A porta ${port} já está ocupada por outro programa ou por um Autopilot com outra configuração. Encerre-o ou mude PORT no .env.`);
} else {
  if (!existsSync(join(projectRoot, "dist", "index.html"))) {
    throw new Error("Painel não compilado. Execute npm run build.");
  }
  const { server } = await import("../server/index");
  if (!server.listening) {
    await Promise.race([
      once(server, "listening"),
      once(server, "error").then(([error]) => { throw error; }),
    ]);
  }
  openBrowser();
  console.log("Mantenha esta janela aberta. Para encerrar com os checkpoints salvos, use Ctrl+C.");
}
