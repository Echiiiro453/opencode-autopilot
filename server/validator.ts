import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface ValidationResult { ok: boolean; output: string; exitCode?: number | null }

const MAX_OUTPUT_CHARS = 64_000;
/** Only the tail of an oversized chunk is decoded, bounding memory spikes. */
const MAX_CHUNK_BYTES = 262_144;
/** Grace period after the shell exits to collect buffered output. */
const EXIT_GRACE_MS = 250;

export function validate(command: string, cwd: string, signal: AbortSignal): Promise<ValidationResult> {
  return new Promise((resolve) => {
    // The validation is a separate test run, even when Autopilot itself is
    // being exercised by node:test. Inheriting this flag silently runs zero cases.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(command, {
      cwd, env, shell: true, windowsHide: true, detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let settled = false;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    // A decoder per stream: multibyte UTF-8 split across chunks must not
    // turn into replacement characters.
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const append = (text: string) => {
      if (text) output = (output + text).slice(-MAX_OUTPUT_CHARS);
    };
    const onData = (decoder: StringDecoder) => (chunk: Buffer) => {
      const tail = chunk.length > MAX_CHUNK_BYTES ? chunk.subarray(chunk.length - MAX_CHUNK_BYTES) : chunk;
      append(decoder.write(tail));
    };
    child.stdout?.on("data", onData(decoders.stdout));
    child.stderr?.on("data", onData(decoders.stderr));
    const finish = (ok: boolean, suffix: string, exitCode: number | null = null) => {
      if (settled) return;
      settled = true;
      if (exitTimer) clearTimeout(exitTimer);
      signal.removeEventListener("abort", abort);
      append(decoders.stdout.end());
      append(decoders.stderr.end());
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ ok, output: `${output}\n${suffix}`, exitCode });
    };
    const abort = () => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        killer.on("error", () => child.kill());
        killer.on("exit", code => { if (code !== 0) child.kill(); });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    child.on("error", error => finish(false, error.message));
    // Resolve on exit (plus a short grace for buffered output), not only on
    // close: a grandchild that inherited stdout/stderr would otherwise keep
    // the pipes open and hang validation long after the shell finished.
    child.on("exit", code => {
      exitTimer = setTimeout(() => {
        finish(code === 0 && !signal.aborted,
          `Código de saída: ${code}${signal.aborted ? " (interrompido)" : ""}`, code);
      }, EXIT_GRACE_MS);
    });
    child.on("close", code => {
      finish(code === 0 && !signal.aborted,
        `Código de saída: ${code}${signal.aborted ? " (interrompido)" : ""}`, code);
    });
  });
}
