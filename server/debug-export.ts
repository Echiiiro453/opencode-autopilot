import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import yazl from "yazl";
import type { Task } from "../shared/types";
import { projectPageStats, type DiagnosticEvent, type ReportEntry } from "./store";

const FORMAT_VERSION = 1;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

export interface DebugExportOptions {
  scope: "task" | "last_incident";
  includeService: boolean;
}
export interface ExportEvent { seq: number; at: number; data: DiagnosticEvent }

const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
const jsonl = (values: unknown[]) => Buffer.from(values.map(value => JSON.stringify(value)).join("\n") + (values.length ? "\n" : ""), "utf8");
const utc = (n?: number | null) => n ? new Date(n).toISOString() : null;
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]) =>
  typeof value === "string" && allowed.includes(value as T) ? value as T : undefined;
const nonnegativeInt = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const pauseCodes = new Set(["mission_sources", "mission_loop", "mission_evidence", "verifier_round_limit", "verifier_transport", "verifier_invalid_reviews", "verifier_no_progress", "verifier_page_invalid",
  "verifier_page_queue_limit", "verifier_config", "verifier_rejected_manual", "workspace_changed", "workspace_read_error",
  "service_restart", "limit", "validation_failed", "validation_diverged", "verifier_interrupted"]);

function eventProjection(events: ExportEvent[]) {
  return events.map((item, i) => ({
    schemaVersion: 1, seq: nonnegativeInt(item.seq), at: utc(item.at), task: "T1",
    attempt: nonnegativeInt(item.data.attempt), cycle: nonnegativeInt(item.data.cycle),
    review: item.data.round === undefined ? null : `R${item.data.round}`,
    operationId: `OP${i + 1}`,
    pages: item.data.operation === "parse_reply" ? projectPageStats(item.data.pages) : undefined,
    phase: oneOf(item.data.phase, ["execution", "validation", "verification", "resume"] as const) ?? null,
    operation: oneOf(item.data.operation, ["phase", "session_detail", "build_evidence", "build_prompt", "create_session",
      "send_prompt", "poll_session", "parse_reply", "validate_citation", "compare_workspace", "interrupt", "restore",
      "validation", "resume", "pause", "failure"] as const) ?? "unknown",
    result: oneOf(item.data.result, ["started", "ok", "error", "uncertain", "paused", "recovered"] as const) ?? "unknown",
    cause: oneOf(item.data.cause, ["timeout", "connection_refused", "connection_closed", "unavailable", "rate_limited",
      "unauthorized", "forbidden", "session_missing", "session_failed", "not_confirmed", "cancelled", "deadline",
      "invalid_contract", "invalid_reference", "incomplete_evidence", "local_prepare", "workspace_changed",
      "workspace_read_error", "unknown"] as const) ?? null,
    networkCode: typeof item.data.networkCode === "string" && /^[A-Z0-9_]{2,32}$/.test(item.data.networkCode)
      ? item.data.networkCode : null,
    httpStatus: typeof item.data.httpStatus === "number" && Number.isInteger(item.data.httpStatus)
      && item.data.httpStatus >= 100 && item.data.httpStatus <= 599 ? item.data.httpStatus : null,
    dispatch: oneOf(item.data.dispatch, ["prepared", "sending", "confirmed", "uncertain", "not_sent"] as const) ?? null,
    batch: nonnegativeInt(item.data.batch), retryAfterMs: nonnegativeInt(item.data.retryAfterMs),
    detailCount: nonnegativeInt(item.data.detailCount), durationMs: nonnegativeInt(item.data.durationMs),
  }));
}

function reportProjections(reports: ReportEntry[]) {
  const validation = reports.filter((r): r is Extract<ReportEntry, { kind: "validation" }> => r.kind === "validation")
    .map(r => ({ at: utc(r.at), attempt: r.attempt, exitCode: r.result.exitCode ?? null,
      series: r.result.series && Array.isArray(r.result.series.steps) ? {
        planned: nonnegativeInt(r.result.series.planned),
        steps: r.result.series.steps.slice(0,10).map((s,i)=>({
          position:i+1, ok:typeof s?.ok==="boolean" ? s.ok : null,
          exitCode:nonnegativeInt(s?.exitCode), durationMs:nonnegativeInt(s?.durationMs),
        })),
      } : null,
      durationMs: nonnegativeInt(r.result.durationMs), cases: r.result.cases?.map(c => ({
        status: oneOf(c.status, ["passed", "failed", "skipped", "todo"] as const) ?? "unknown",
      })) ?? [],
      casesTruncated: r.result.casesTruncated ?? false, outputAvailable: false }));
  const reviews = reports.filter((r): r is Extract<ReportEntry, { kind: "verification" }> => r.kind === "verification")
    .map((r, i) => ({ at: utc(r.at), attempt: nonnegativeInt(r.attempt), review: `R${i + 1}`,
      verdict: oneOf(r.verdict, ["approved", "rejected", "invalid", "error"] as const) ?? "unknown",
      revisionAvailable: !!r.revision, pending: r.pending ?? null, reason: "Texto livre omitido por privacidade." }));
  const checkpoints = reports.filter(r => r.kind === "pause").map(r => ({
    at: utc(r.at), attempt: r.attempt, state: "paused", detailsAvailable: false,
  }));
  return { validation, reviews, checkpoints };
}
const withAvailability = (rows: unknown[], reason: string) =>
  rows.length ? rows : [{ available: false, reason }];

/**
 * Creates an offline, allowlisted diagnostic. No task, SDK, exception, event
 * message, prompt, path, diff, command, output, or credential is serialized.
 */
export async function buildDebugArchive(task: Task, reports: ReportEntry[], events: ExportEvent[],
  options: DebugExportOptions, service: { appVersion: string; nodeVersion: string; platform: string },
  totals = { events: events.length, reports: reports.length, lostEvents: 0 }) {
  const list = eventProjection(events);
  const incidentStart = options.scope === "last_incident" ? (events.at(-20)?.at ?? events[0]?.at ?? 0) : 0;
  const scopedReports = options.scope === "last_incident" && incidentStart
    ? reports.filter(report => report.at >= incidentStart) : reports;
  const projections = reportProjections(scopedReports);
  const lastAt = events.at(-1)?.at ?? task.updatedAt;
  const startSeq = options.scope === "last_incident" ? (events.at(-20)?.seq ?? events[0]?.seq ?? 0) : (events[0]?.seq ?? 0);
  const selected = options.scope === "last_incident" ? list.slice(-20) : list;
  const entries = new Map<string, Buffer>();
  const addJson = (name: string, data: unknown) => entries.set(name, json(data));
  const addLines = (name: string, data: unknown[]) => entries.set(name, jsonl(data));
  entries.set("LEIA-ME.md", Buffer.from([
    "# Diagnóstico do Autopilot",
    "",
    `Estado atual: ${task.status}. Fase: ${task.resume?.resumePhase ?? "indisponível"}.`,
    `Última atividade registrada: ${utc(task.updatedAt) ?? "indisponível"}.`,
    `Último motivo estruturado: ${task.resume?.pauseCode && pauseCodes.has(task.resume.pauseCode)
      ? task.resume.pauseCode : "indisponível (não inferido)"}.`,
    `Próxima ação: ${task.resume?.pauseCode ? "consulte a ação calculada no painel local" : "indisponível no histórico exportado"}.`,
    `Cobertura: sequência ${startSeq || "indisponível"} até ${events.at(-1)?.seq ?? "indisponível"}; eventos neste pacote: ${selected.length} de ${totals.events}.`,
    "",
    "O pacote contém somente campos estruturados permitidos. Prompts, respostas, conteúdo de arquivos, caminhos, diffs, comandos, saídas e mensagens livres foram omitidos.",
    "Histórico anterior à telemetria detalhada não foi reconstruído. Ausência de causa significa indisponibilidade, não uma causa presumida.",
    "",
  ].join("\n"), "utf8"));
  addJson("task.json", {
    schemaVersion: 1, status: task.status, mode: task.mode, autonomy: task.autonomy,
    attempt: task.attempt, cycles: task.cycles, limits: {
      maxAttempts: task.maxAttempts, maxCycles: task.maxCycles ?? null,
      maxRuntimeMinutes: task.maxRuntimeMinutes, idleTimeoutMinutes: task.idleTimeoutMinutes,
      maxTokens: task.maxTokens, maxCostUsd: task.maxCostUsd,
    },
    verifier: {
      dispatch: oneOf(task.verifier?.dispatch, ["prepared", "sending", "sent", "done"] as const) ?? null,
      verdict: oneOf(task.verifier?.verdict, ["approved", "rejected", "invalid", "error"] as const) ?? null,
      startedAt: utc(task.verifier?.startedAt), endedAt: utc(task.verifier?.endedAt),
      evidencePending: task.verifier?.evidence?.pending ?? null,
      matrixDecision: oneOf(task.verifier?.matrixDecision, ["evidence","gap","other"] as const) ?? null,
      focusedRequirements: task.verifier?.evidenceFocus?.length ?? null,
    },
    validation: { configured: !!task.validationCommand, exitCode: task.lastValidation?.exitCode ?? null,
      durationMs: null, outputIncluded: false },
  });
  addLines("timeline.jsonl", withAvailability(selected, "Nenhum evento detalhado disponível para esta tarefa."));
  addLines("review/rounds.jsonl", withAvailability(projections.reviews, "Histórico de vereditos estruturados indisponível."));
  addLines("review/pages.jsonl", withAvailability(selected.flatMap(e => e.pages ? [{
    seq: e.seq, at: e.at, attempt: e.attempt, cycle: e.cycle, review: e.review,
    ...e.pages, resent: e.pages.sent - e.pages.novel,
  }] : []), "Contadores de páginas indisponíveis no intervalo exportado."));
  addLines("review/transport.jsonl", withAvailability(
    selected.filter(e => ["create_session", "send_prompt", "poll_session", "session_detail"].includes(e.operation)),
    "Histórico detalhado de transporte indisponível."));
  addLines("validation/runs.jsonl", withAvailability(projections.validation, "Histórico de validações disponível apenas como estado atual."));
  addLines("workspace/comparisons.jsonl", [{ available: false, reason: "Comparações detalhadas de workspace ainda não instrumentadas." }]);
  addLines("resume/checkpoints.jsonl", withAvailability(projections.checkpoints, "Histórico de checkpoints anterior à instrumentação indisponível."));
  addJson("usage.json", { available: true, reported: { tokens: task.tokens, costUsd: task.costUsd },
    // Same scope as TaskActivity. Verifier usage is already included in reported.
    panelTotals: { tokens: (task.spentTokens ?? 0) + task.tokens, costUsd: (task.spentCostUsd ?? 0) + task.costUsd },
    verifier: task.verifierUsage ? { tokens: task.verifierUsage.tokens, costUsd: task.verifierUsage.costUsd }
      : { available: false }, reservationsIncluded: false });
  addJson("service/health.json", options.includeService
    ? { available: true, platform: service.platform, nodeVersion: service.nodeVersion, appVersion: service.appVersion,
      integration: "estado externo não consultado durante exportação", scope: "esta tarefa e suas fontes locais" }
    : { available: false, reason: "diagnóstico do serviço não solicitado" });
  const truncations = [
    ...(totals.events > events.length ? [{ section: "timeline", omitted: totals.events - events.length }] : []),
    ...(totals.reports > reports.length ? [{ section: "reports", omitted: totals.reports - reports.length }] : []),
    ...(options.scope === "last_incident" && list.length > selected.length
      ? [{ section: "scope", omitted: list.length - selected.length }] : []),
  ];
  addJson("privacy.json", { rules: ["allowlist de campos", "sem texto livre", "IDs locais ao pacote"],
    omittedFields: ["prompts", "respostas", "caminhos", "diffs", "comandos", "saídas", "IDs reais", "mensagens externas"],
    truncations, retentionDays: null, lostEvents: totals.lostEvents,
    missingSections: events.length ? [] : ["telemetria detalhada anterior à instrumentação"],
    detailSince: events.length ? utc(events[0].at) : null, sourceAvailable: events.length > 0 });

  const hashes = Object.fromEntries([...entries].map(([name, bytes]) => [name, {
    size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"),
  }]));
  addJson("manifest.json", { formatVersion: FORMAT_VERSION, scope: options.scope, generatedAt: new Date().toISOString(),
    generation: task.generation ?? null, sequence: { from: startSeq || null, through: events.at(-1)?.seq ?? null },
    coverage: !events.length ? "historical_diagnostics_unavailable" : events.length < totals.events ? "partial_window" : "available",
    availableEvents: events.length, totalEvents: totals.events, lostEvents: totals.lostEvents,
    availableReports: reports.length, totalReports: totals.reports, entries: hashes });

  const zip = new yazl.ZipFile();
  for (const [name, bytes] of entries) zip.addBuffer(bytes, name, { mtime: new Date(0), mode: 0o600 });
  zip.end();
  const output = zip.outputStream as Readable;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of output) {
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > MAX_ARCHIVE_BYTES) {
      output.destroy();
      throw new Error("O diagnóstico excede o limite seguro de 20 MiB.");
    }
    chunks.push(chunk);
  }
  return { bytes: Buffer.concat(chunks), coveredThrough: events.at(-1)?.seq ?? null, generatedAt: lastAt };
}
