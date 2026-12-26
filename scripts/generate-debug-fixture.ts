import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../shared/types";
import { buildDebugArchive } from "../server/debug-export";

const now = Date.now();
const task = {
  id: "fixture-only", title: "Fixture sintética", objective: "Não contém dados reais.",
  workspace: "redacted", status: "paused", mode: "opencode", autonomy: "full",
  attempt: 1, cycles: 2, maxAttempts: 5, maxCycles: 10,
  maxRuntimeMinutes: 120, idleTimeoutMinutes: 10, maxTokens: 100_000, maxCostUsd: 2,
  tokens: 400, costUsd: 0.01, generation: 7, updatedAt: now,
  verifier: { sessionId: "synthetic", promptId: "synthetic", dispatch: "sent", startedAt: now - 5_000, rounds: 3 },
  resume: { version: 1, generation: 7, attempt: 1, instructionId: null, resumePhase: "verification",
    pauseCode: "verifier_transport", executor: { sessionId: "synthetic", promptId: "synthetic", dispatch: "sent", terminalConfirmed: true },
    savedAt: now },
} as unknown as Task;
const result = await buildDebugArchive(task, [], [
  { seq: 1, at: now - 5_000, data: { operation: "send_prompt", result: "ok", phase: "verification",
    attempt: 1, cycle: 2, dispatch: "confirmed" } },
  { seq: 2, at: now, data: { operation: "poll_session", result: "error", cause: "timeout", phase: "verification",
    attempt: 1, cycle: 2, round: 3, dispatch: "confirmed", networkCode: "ETIMEDOUT" } },
], { scope: "task", includeService: true },
{ appVersion: "fixture", nodeVersion: process.version, platform: process.platform });
const dir = join(tmpdir(), "opencode-autopilot-fixtures");
await mkdir(dir, { recursive: true });
const path = join(dir, `autopilot-debug-synthetic-${new Date().toISOString().replaceAll(":", "-")}.zip`);
await writeFile(path, result.bytes, { flag: "wx", mode: 0o600 });
console.log(path);
