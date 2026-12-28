import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { TestCase, TestCommand } from "../shared/supervised";
import { parseCases } from "./supervised-protocol";
import { redact } from "./supervised-files";

type Parser = TestCommand["parser"];
export interface ValidationResult {
  series?: { planned: number; steps: Array<{ ok: boolean; exitCode: number | null; durationMs: number | null }> };
  ok: boolean; output: string; exitCode?: number | null;
  cases?: TestCase[]; casesTruncated?: boolean; durationMs?: number;
}

const MAX_OUTPUT_CHARS = 64_000;
/** Decode oversized chunks incrementally; a failure may be at the very start. */
const MAX_CHUNK_BYTES = 262_144;
/** Grace period after the shell exits to collect buffered output. */
const EXIT_GRACE_MS = 250;

export function validate(command: string, cwd: string, signal: AbortSignal, parser?: Parser): Promise<ValidationResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const cases: TestCase[] = [];
    let casesTruncated = false, chars = 0;
    function collect(line: string) {
      if (!line || cases.length >= 4000 || chars > 128_000) {
        if (line) casesTruncated = true;
        return;
      }
      // Classic commands have no registered parser. Match output, never infer a
      // runner from the command name (node and vitest share the same symbols).
      const parsed = parser ? parseCases(line, parser) : /^(?:not )?ok\s/i.test(line.trimStart())
        ? parseCases(line, "tap") : line.includes("::") ? parseCases(line, "pytest") : parseCases(line, "node");
      for (const item of parsed) {
        const name = redact(item.name);
        if (cases.length >= 4000 || (chars += name.length) > 128_000) {
          casesTruncated = true;
          return;
        }
        cases.push({ ...item, name });
      }
    }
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
    const append = (text: string) => {
      if (text) output = (output + text).slice(-MAX_OUTPUT_CHARS);
    };
    const watch = (stream: typeof child.stdout) => {
      const decoder = new StringDecoder("utf8");
      let partial = "", oversized = false;
      stream?.on("data", (chunk: Buffer) => {
        for (let i = 0; i < chunk.length; i += MAX_CHUNK_BYTES) {
          const text = decoder.write(chunk.subarray(i, i + MAX_CHUNK_BYTES));
          append(text);
          const lines = text.split("\n");
          for (const [index, line] of lines.entries()) {
            if (!oversized) {
              const room = 16_384 - partial.length;
              partial += line.slice(0, room);
              if (line.length > room) casesTruncated = oversized = true;
            }
            if (index < lines.length - 1) {
              collect(partial.replace(/\r$/, ""));
              partial = "";
              oversized = false;
            }
          }
        }
      });
      return () => {
        const end = decoder.end();
        append(end);
        collect(partial + end);
        stream?.destroy();
      };
    };
    const stdout = watch(child.stdout), stderr = watch(child.stderr);
    const finish = (ok: boolean, suffix: string, exitCode: number | null = null) => {
      if (settled) return;
      settled = true;
      if (exitTimer) clearTimeout(exitTimer);
      signal.removeEventListener("abort", abort);
      stdout();
      stderr();
      resolve({ ok, output: redact(`${output}\n${suffix}`), exitCode, durationMs: Date.now() - started,
        cases, casesTruncated });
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

// Explicit operator input only. Never interpret text from the executor as commands.
export async function validateSeries(command: string, cwd: string, signal: AbortSignal): Promise<ValidationResult> {
  if (!command.trimStart().startsWith("@checks-v1")) return validate(command, cwd, signal);
  const [marker, ...commands] = command.trim().split(/\r?\n/);
  if (marker !== "@checks-v1" || !commands.length || commands.length > 10 || command.length > 2000
    || commands.some(s => !s.trim() || s.includes("\r") || s.trim().startsWith("@checks-v1")))
    return { ok:false, exitCode:null, output:"Lista de validação inválida. Use de 1 a 10 linhas após @checks-v1." };
  const started = Date.now();
  // Divide a bounded transcript between the authorized steps. Leave room for
  // headers and redaction so a six-command run fits in one validation page.
  const transcriptLimit = Math.min(2400, Math.floor(13200 / commands.length));
  const reports: string[] = [];
  const series: NonNullable<ValidationResult["series"]> = { planned:commands.length, steps:[] };
  const cases: TestCase[] = [];
  let casesTruncated = false, size = 0;
  for (const [i, cmd] of commands.entries()) {
    if (signal.aborted) return {ok:false, exitCode:null, series, output:reports.join("\n") + "\nInterrompido."};
    const result = await validate(cmd, cwd, signal);
    series.steps.push({ok:result.ok && !signal.aborted, exitCode:result.exitCode ?? null, durationMs:result.durationMs ?? null});
    const status = /^\s*git\s+status\s+--short\s*$/i.test(cmd);
    const output = status ? "Linhas de estado observadas (nomes omitidos) " +
      Math.max(0,result.output.trim().split(/\r?\n/).filter(Boolean).length - 1) : result.output;
    reports.push("[" + (i+1) + "/" + commands.length + "] saída " + (result.exitCode ?? "indefinida")
      + " · " + result.durationMs + " ms\n" + (output.length > transcriptLimit ? "[trecho final] " : "") + output.slice(-transcriptLimit));
    casesTruncated ||= !!result.casesTruncated;
    for (const item of status ? [] : result.cases ?? []) {
      if (cases.length >= 4000 || (size += item.name.length) > 128000) { casesTruncated = true; break; }
      cases.push(item);
    }
    if (!result.ok || signal.aborted || i === commands.length-1)
      return {ok:result.ok && !signal.aborted, exitCode:result.exitCode, durationMs:Date.now()-started,
        output:reports.join("\n"), cases, casesTruncated, series};
  }
  throw new Error("Lista de validação vazia.");
}
