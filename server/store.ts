import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuditEvent, Mode, Task, RuntimePolicy } from "../shared/types";
import { HttpError } from "./errors";
import type { ValidationResult } from "./validator";

export type ReportEntry = { at: number; attempt: number } & (
  { kind: "validation"; command: string; result: Omit<ValidationResult, "output"> } |
  { kind: "pause" | "repair"; reason: string } |
  { kind: "verification"; verdict: string; revision?: string; pending?: number; reason: string }
);

// Explicit numeric projection at both the persistence and export boundaries.
export function projectPageStats(raw: unknown) {
  if (!raw || typeof raw !== "object") return;
  const data = raw as Record<string, unknown>;
  const decision = (["request", "cursor", "approved", "rejected", "invalid"] as const)
    .find(key => key === data.decision);
  if (!decision || typeof data.final !== "boolean") return;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value)
    && value >= 0 && value <= 10_000_000 ? value : undefined;
  const sent = count(data.sent), novel = count(data.novel), pending = count(data.pending);
  const requested = count(data.requested), freshRequests = count(data.freshRequests), repeated = count(data.repeated);
  if (sent === undefined || novel === undefined || pending === undefined || requested === undefined
    || freshRequests === undefined || repeated === undefined || novel > sent || repeated + freshRequests > requested) return;
  return { decision, final: data.final, sent, novel, pending, requested, freshRequests, repeated };
}

export interface DiagnosticEvent {
  pages?: ReturnType<typeof projectPageStats>;
  operation: "phase" | "session_detail" | "build_evidence" | "build_prompt" | "create_session" |
    "send_prompt" | "poll_session" | "parse_reply" | "validate_citation" | "compare_workspace" |
    "interrupt" | "restore" | "validation" | "resume" | "pause" | "failure";
  result: "started" | "ok" | "error" | "uncertain" | "paused" | "recovered";
  phase?: "execution" | "validation" | "verification" | "resume";
  cause?: "timeout" | "connection_refused" | "connection_closed" | "unavailable" | "rate_limited" |
    "unauthorized" | "forbidden" | "session_missing" | "session_failed" | "not_confirmed" |
    "cancelled" | "deadline" | "invalid_contract" | "invalid_reference" | "incomplete_evidence" |
    "local_prepare" | "workspace_changed" | "workspace_read_error" | "unknown";
  attempt?: number;
  cycle?: number;
  round?: number;
  batch?: number;
  durationMs?: number;
  httpStatus?: number;
  networkCode?: string;
  dispatch?: "prepared" | "sending" | "confirmed" | "uncertain" | "not_sent";
  retryAfterMs?: number;
  detailCount?: number;
}

export type NewTask = Pick<Task, "title" | "objective" | "instructionsMarkdown" | "instructionsFileName" | "sessionContext" | "sessionExportFileName" | "sessionExportTitle" | "dependsOnTaskId" | "workspace" | "priority" | "maxAttempts" | "maxCycles" | "maxRuntimeMinutes" | "idleTimeoutMinutes" | "maxTokens" | "maxCostUsd" | "validationCommand" | "model" | "agent" | "subagents" | "subagentModels" | "maxParallelSubagents" | "verifierModel" | "autonomy" | "evidenceExclusions" | "maxEvidenceCollections" | "maxInvalidReviews" | "maxTransportErrors">;

const finite = z.number().refine(Number.isFinite, "número inválido");
const nullableFinite = finite.nullable().default(null);

/**
 * Stored tasks are validated on read. Fields added after the first version
 * carry defaults, so an old record migrates in memory instead of crashing
 * the whole snapshot; a truly corrupt record is isolated by list().
 */
const taskRecordSchema = z.object({
  missionRules: z.string().max(6000).optional(),
  id: z.string().min(1),
  title: z.string(),
  objective: z.string(),
  instructionsMarkdown: z.string().default(""),
  instructionsFileName: z.string().default(""),
  sessionContext: z.string().default(""),
  sessionExportFileName: z.string().default(""),
  sessionExportTitle: z.string().default(""),
  dependsOnTaskId: z.string().optional(),
  previousTaskContext: z.string().default(""),
  instructionsQueue: z.array(z.object({
    id: z.string(), text: z.string(), fileName: z.string(),
    status: z.enum(["pending", "running", "completed", "cancelled"]),
    createdAt: finite, startedAt: finite.optional(), completedAt: finite.optional(),
    result: z.string().optional(), validationOutput: z.string().optional(),
  })).default([]),
  initialResult: z.string().default(""),
  initialValidationOutput: z.string().default(""),
  instructionsReady: z.boolean().default(false),
  instructionDispatch: z.enum(["prepared", "sent"]).optional(),
  instructionAwaitingActivity: z.boolean().default(false),
  workspace: z.string(),
  mode: z.enum(["demo", "opencode"]),
  priority: finite,
  status: z.enum(["pending", "running", "validating", "verifying", "completed", "paused", "failed", "cancelled"]),
  sessionId: z.string().nullable().default(null),
  promptId: z.string().nullable().default(null),
  dispatch: z.enum(["prepared", "sending", "sent"]).default("prepared"),
  attempt: finite.default(0),
  maxAttempts: finite,
  maxCycles: finite.optional(),
  maxRuntimeMinutes: finite,
  idleTimeoutMinutes: finite,
  maxTokens: finite,
  maxCostUsd: finite,
  validationCommand: z.string().default(""),
  model: z.string().optional(),
  agent: z.string().optional(),
  subagents: z.array(z.string()).default([]),
  subagentModels: z.array(z.object({ agent: z.string(), model: z.string() })).default([]),
  maxParallelSubagents: finite.default(3),
  verifierModel: z.string().optional(),
  evidenceExclusions: z.array(z.string()).optional(),
  confirmationPending: z.boolean().optional(),
  maxEvidenceCollections: finite.optional(),
  maxInvalidReviews: finite.optional(),
  maxTransportErrors: finite.optional(),
  verifier: z.object({
    manual: z.boolean().optional(),
    guidance: z.enum(["final", "page", "citation", "format", "context"]).optional(),
    evidenceFocus: z.array(z.string().regex(/^R(?:[1-9]|1[0-2])$/)).max(12).optional(),
    matrixDecision: z.enum(["evidence","gap","other"]).optional(),
    supplemental: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(12).optional(),
    references: z.array(z.object({ path: z.string(), pageId: z.string().optional() })).optional(),
    evidence: z.object({ revision: z.string(), pending: finite, waived: finite,
      exclusions: z.array(z.object({ path: z.string(), source: z.literal("config") })) }).optional(),
    sessionId: z.string(), promptId: z.string(), dispatch: z.enum(["prepared", "sending", "sent", "done"]),
    startedAt: z.number(), rounds: z.number(),
    verdict: z.enum(["approved", "rejected", "invalid", "error"]).optional(),
    reason: z.string().optional(), endedAt: z.number().optional(),
    tokens: z.number().nullable().optional(), costUsd: z.number().nullable().optional(),
  }).optional(),
  verifierPageQueue: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(120)
    .refine(ids => new Set(ids).size === ids.length).default([]),
  verifierIndexOffset: z.number().int().min(0).max(10_000_000).default(0),
  verifierDeliveredPageIds: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(100_000).default([]),
  verifierDeliveredPages: z.array(z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), revision: z.string().max(128),
    path: z.string().max(256), start: finite, end: finite, startLine: finite, endLine: finite,
    text: z.string().max(120_000) })).max(120).default([]),
  verifierRequiredPageIds: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(100_000).default([]),
  verifierIndexComplete: z.boolean().default(false),
  verifierEvidenceBlocked: z.boolean().default(false),
  verifierContextRevision: z.string().max(128).optional(),
  verifierDispatchContextHash: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  verifierUsage: z.object({ tokens: z.number(), costUsd: z.number() }).optional(),
  createdAt: finite,
  updatedAt: finite,
  startedAt: nullableFinite,
  lastActivityAt: nullableFinite,
  activityKey: z.string().default(""),
  tokens: finite.default(0),
  costUsd: finite.default(0),
  result: z.string().default(""),
  validationOutput: z.string().default(""),
  reason: z.string().default(""),
  stopRequested: z.enum(["paused", "cancelled"]).nullable().default(null),
  autonomy: z.enum(["full", "supervised"]).default("full"),
  cycles: finite.default(0),
  nextAttemptAt: nullableFinite,
  cycleSent: z.boolean().optional(),
  consecutiveSessionFailures: z.number().int().nonnegative().optional(),
  providerFailures: z.number().int().nonnegative().optional(),
  providerWait: z.object({ phase: z.enum(["execution", "verification"]), until: finite,
    kind: z.enum(["quota", "rate", "auth"]), count: z.number().int().min(1).max(4) }).strict().optional(),
  retryContext: z.string().default(""),
  recoverable: z.boolean().default(false),
  spentTokens: finite.default(0),
  spentCostUsd: finite.default(0),
  generation: finite.default(0),
  resume: z.object({
    version: z.literal(1),
    generation: finite,
    attempt: finite,
    instructionId: z.string().nullable(),
    resumePhase: z.enum(["execution", "validation", "verification", "repair", "confirmation", "next_instructions", "reconciliation"]),
    pauseCode: z.string().min(1),
    executor: z.object({
      sessionId: z.string().nullable(),
      promptId: z.string().nullable(),
      dispatch: z.enum(["prepared", "sending", "sent"]),
      resultHash: z.string().optional(),
      terminalConfirmed: z.boolean(),
    }),
    basis: z.object({
      objectiveHash: z.string(),
      revision: z.string().optional(),
      validationCommand: z.string().optional(),
      validationOutputHash: z.string().optional(),
      validationSummary: z.object({
        ok: z.boolean(),
        exitCode: z.number().nullable().optional(),
        cases: z.array(z.object({ name: z.string(), ok: z.boolean() })).optional(),
        casesTruncated: z.boolean().optional(),
        durationMs: z.number().optional(),
      }).optional(),
    }).optional(),
    review: z.object({
      model: z.string(),
      rounds: finite,
      invalidReviews: finite,
      transportErrors: finite,
      evidenceCollections: finite,
      collectionRounds: finite.default(0),
    }).optional(),
    savedAt: finite,
  }).nullable().default(null),
  runtimePolicy: z.object({
    version: z.number().int().positive(), profile: z.enum(["muse-gateway", "project"]), root: z.string(),
    paths: z.array(z.string()), critical: z.array(z.string()),
  }).nullable().optional(),
  lastValidation: z.object({
    binding: z.string().optional(), runtimeAB: z.array(z.string()).optional(),
    observationsB: z.record(z.string(), z.string()).optional(),
    dispatchComparison: z.string().optional(), reviewComparison: z.string().optional(), readFailure: z.string().optional(),
    version: z.literal(1), id: z.string().min(1), attempt: finite, generation: finite,
    startedAt: finite, finishedAt: finite.optional(),
    command: z.string(), commandHash: z.string(), deliveryHash: z.string(),
    policy: z.string(), exitCode: finite.nullable(), interrupted: z.boolean(),
    hashA: z.string().optional(), hashB: z.string().optional(),
    deltaAB: z.object({
      modified: z.array(z.string()), added: z.array(z.string()), removed: z.array(z.string()),
      omitted: finite, protectedCount: finite.optional(), readError: z.string().optional(),
    }).optional(),
    divergedDuring: z.boolean(),
  }).nullable().optional(),
  revalidation: z.object({
    key: z.string(), count: finite, decided: z.boolean(), decidedAt: finite.optional(),
    checkedAt: finite.optional(), revalidationAllowed: z.boolean().optional(),
    reattemptUsed: z.boolean().optional(), lastPaths: z.array(z.string()).optional(),
  }).nullable().optional(),
});

const MAX_STORED_EVENTS = 1_000;

export class Store {
  readonly db: DatabaseSync;
  onChange = () => {};
  private transactionDepth = 0;
  private changePending = false;
  private closed = false;
  private warnedInvalid = new Set<string>();

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, at INTEGER NOT NULL,
        level TEXT NOT NULL, message TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (
        task_id TEXT, attempt INTEGER, data TEXT, PRIMARY KEY(task_id, attempt)
      );
      CREATE TABLE IF NOT EXISTS task_reports (task_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_reports_by_id ON task_reports(task_id);
      CREATE TABLE IF NOT EXISTS diagnostic_events (
        task_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(task_id,seq)
      );
      CREATE INDEX IF NOT EXISTS diagnostic_events_by_task ON diagnostic_events(task_id, seq);
      CREATE TABLE IF NOT EXISTS diagnostic_meta (task_id TEXT PRIMARY KEY, lost_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS mission_books(task_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS validation_baselines (task_id TEXT NOT NULL, exec_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(task_id, exec_id));
    `);
  }

  notify() {
    if (this.transactionDepth > 0) this.changePending = true;
    else this.onChange();
  }

  /**
   * Run synchronous writes atomically. Change notifications are deferred
   * until after COMMIT, so SSE clients never see uncommitted state and a
   * multi-write operation broadcasts once instead of once per write.
   */
  transaction<T>(work: () => T): T {
    if (this.transactionDepth > 0) return work();
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    try {
      const result = work();
      this.db.exec("COMMIT");
      this.transactionDepth = 0;
      if (this.changePending) {
        this.changePending = false;
        this.onChange();
      }
      return result;
    } catch (error) {
      this.transactionDepth = 0;
      this.changePending = false;
      try { this.db.exec("ROLLBACK"); } catch { /* original error wins */ }
      throw error;
    }
  }

  private parseTask(id: string, data: string): Task {
    try {
      return taskRecordSchema.parse(JSON.parse(data)) as Task;
    } catch {
      throw new HttpError(500, `O registro da tarefa ${id} está corrompido ou é de uma versão incompatível.`);
    }
  }

  list(): Task[] {
    const rows = this.db.prepare("SELECT id, data FROM tasks").all() as { id: string; data: string }[];
    const tasks: Task[] = [];
    for (const row of rows) {
      try {
        tasks.push(this.parseTask(row.id, row.data));
      } catch {
        // Isolate the bad record: one corrupt task must not take down the
        // snapshot, the scheduler and the whole panel with it.
        if (!this.warnedInvalid.has(row.id)) {
          this.warnedInvalid.add(row.id);
          console.error(`Autopilot: tarefa ${row.id} ignorada por registro inválido no banco.`);
        }
      }
    }
    return tasks.sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): Task {
    const row = this.db.prepare("SELECT data FROM tasks WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new HttpError(404, "Tarefa não encontrada.");
    return this.parseTask(id, row.data);
  }

  projectRuntime(key: string): { stamp: string; policy: RuntimePolicy | null } {
    const row = this.db.prepare("SELECT value FROM settings WHERE key=?").get("runtime:"+key);
    if (!row) return { stamp: "none", policy: null };
    const data = JSON.parse(String(row.value));
    if (!data || typeof data.stamp !== "string" || !(data.policy === null || data.policy?.profile === "project"
      || data.policy?.profile === "muse-gateway")) throw new HttpError(409, "Perfil de projeto inválido.");
    return data;
  }

  saveProjectRuntime(key: string, policy: RuntimePolicy | null) {
    this.db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)")
      .run("runtime:"+key, JSON.stringify({ stamp: randomUUID(), policy }));
  }

  create(input: NewTask, mode: Mode, initialPolicy: RuntimePolicy | null = null): Task {
    const now = Date.now();
    const task: Task = {
      ...input, id: randomUUID(), mode, status: "pending", sessionId: null, promptId: null,
      dispatch: "prepared", attempt: 0, createdAt: now, updatedAt: now, startedAt: null,
      lastActivityAt: null, activityKey: "", tokens: 0, costUsd: 0, result: "",
      validationOutput: "", reason: input.dependsOnTaskId ? "Aguardando conclusão da etapa anterior." : "", stopRequested: null,
      autonomy: input.autonomy ?? "full", cycles: 0, nextAttemptAt: null,
      subagents: [...new Set(input.subagents ?? [])],
      instructionsMarkdown: input.instructionsMarkdown ?? "",
      instructionsFileName: input.instructionsFileName ?? "",
      sessionContext: input.sessionContext ?? "",
      sessionExportFileName: input.sessionExportFileName ?? "",
      sessionExportTitle: input.sessionExportTitle ?? "",
      maxParallelSubagents: input.maxParallelSubagents ?? 3,
      verifierModel: input.verifierModel,
      evidenceExclusions: input.evidenceExclusions,
      retryContext: "", recoverable: false, spentTokens: 0, spentCostUsd: 0,
      generation: 0, resume: null, runtimePolicy: initialPolicy,
    };
    return this.transaction(() => {
      this.db.prepare("INSERT INTO tasks VALUES (?, ?)").run(task.id, JSON.stringify(task));
      this.event(task.id, "Tarefa adicionada à fila.");
      return task;
    });
  }

  update(id: string, patch: Partial<Task>): Task {
    const current = this.get(id);
    const changes = Object.entries(patch).filter(([key, value]) =>
      key !== "id" && !Object.is(current[key as keyof Task], value));
    if (!changes.length) return current;
    // Monotonic generation: every persisted change invalidates previews of
    // phase-resume actions captured before it.
    const task = { ...current, ...Object.fromEntries(changes), id,
      updatedAt: Date.now(), generation: (current.generation ?? 0) + 1 };
    const entries: ReportEntry[] = [];
    const base = { at: task.updatedAt, attempt: task.attempt };
    if (task.status === "paused" && current.status !== task.status) {
      entries.push({ ...base, kind: "pause", reason: task.reason });
    }
    if (task.status === "running" && task.reason.startsWith("Autonomia total: reparo") && current.cycles !== task.cycles) {
      entries.push({ ...base, kind: "repair", reason: task.reason });
    }
    const v = task.verifier;
    if (v?.verdict && (current.verifier?.promptId !== v.promptId || current.verifier?.verdict !== v.verdict)) {
      entries.push({ ...base, kind: "verification", verdict: v.verdict, reason: v.reason ?? "",
        revision: v.evidence?.revision, pending: v.evidence?.pending });
    }
    const write = () => {
      this.db.prepare("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(task), id);
      for (const entry of entries) this.recordReport(id, entry);
      this.notify();
      return task;
    };
    return entries.length ? this.transaction(write) : write();
  }

  recordReport(id: string, entry: ReportEntry) {
    this.db.prepare("INSERT INTO task_reports VALUES (?,?)").run(id, JSON.stringify(entry));
  }
  reportEntries(id: string): ReportEntry[] {
    return this.db.prepare("SELECT data FROM task_reports WHERE task_id=? ORDER BY rowid").all(id)
      .map(row => JSON.parse(String(row.data)));
  }
  reportEntryCount(id: string) {
    return Number((this.db.prepare("SELECT COUNT(*) AS count FROM task_reports WHERE task_id=?").get(id) as { count: number }).count);
  }
  recentReportEntries(id: string, limit = 2_000): ReportEntry[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new RangeError("Limite de relatórios inválido.");
    return this.db.prepare("SELECT data FROM task_reports WHERE task_id=? ORDER BY rowid DESC LIMIT ?").all(id, limit)
      .reverse().map(row => JSON.parse(String(row.data)));
  }

  recordDiagnostic(id: string, event: DiagnosticEvent) {
    try {
    const allowed = <T extends string>(value: unknown, choices: readonly T[]) =>
      typeof value === "string" && choices.includes(value as T) ? value as T : undefined;
    const operation = allowed(event.operation, ["phase", "session_detail", "build_evidence", "build_prompt", "create_session",
      "send_prompt", "poll_session", "parse_reply", "validate_citation", "compare_workspace", "interrupt", "restore",
      "validation", "resume", "pause", "failure"] as const) ?? "failure";
    const safe = {
      schemaVersion: 1,
      operation,
      pages: operation === "parse_reply" ? projectPageStats(event.pages) : undefined,
      result: allowed(event.result, ["started", "ok", "error", "uncertain", "paused", "recovered"] as const) ?? "error",
      phase: allowed(event.phase, ["execution", "validation", "verification", "resume"] as const),
      cause: allowed(event.cause, ["timeout", "connection_refused", "connection_closed", "unavailable", "rate_limited",
        "unauthorized", "forbidden", "session_missing", "session_failed", "not_confirmed", "cancelled", "deadline",
        "invalid_contract", "invalid_reference", "incomplete_evidence", "local_prepare", "workspace_changed",
        "workspace_read_error", "unknown"] as const),
      attempt: Number.isSafeInteger(event.attempt) && event.attempt! >= 0 ? event.attempt : undefined,
      cycle: Number.isSafeInteger(event.cycle) && event.cycle! >= 0 ? event.cycle : undefined,
      round: Number.isSafeInteger(event.round) && event.round! >= 0 ? event.round : undefined,
      batch: Number.isSafeInteger(event.batch) && event.batch! >= 0 ? event.batch : undefined,
      durationMs: Number.isFinite(event.durationMs) && event.durationMs! >= 0 ? Math.round(event.durationMs!) : undefined,
      httpStatus: Number.isInteger(event.httpStatus) && event.httpStatus! >= 100 && event.httpStatus! <= 599 ? event.httpStatus : undefined,
      networkCode: event.networkCode && /^[A-Z0-9_]{2,32}$/.test(event.networkCode) ? event.networkCode : undefined,
      dispatch: allowed(event.dispatch, ["prepared", "sending", "confirmed", "uncertain", "not_sent"] as const),
      retryAfterMs: Number.isFinite(event.retryAfterMs) && event.retryAfterMs! >= 0 ? Math.round(event.retryAfterMs!) : undefined,
      detailCount: Number.isSafeInteger(event.detailCount) && event.detailCount! >= 0 ? event.detailCount : undefined,
    };
    const seq = Number((this.db.prepare("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM diagnostic_events WHERE task_id=?")
      .get(id) as { seq: number }).seq);
    this.db.prepare("INSERT INTO diagnostic_events(task_id,seq,at,data) VALUES (?,?,?,?)")
      .run(id, seq, Date.now(), JSON.stringify(safe));
    if (seq % 100 === 0) {
      const removed = this.db.prepare("DELETE FROM diagnostic_events WHERE task_id=? AND seq<=?")
        .run(id, seq - 10_000);
      if (Number(removed.changes) > 0) {
        this.db.prepare(`INSERT INTO diagnostic_meta(task_id,lost_count) VALUES (?,?)
          ON CONFLICT(task_id) DO UPDATE SET lost_count=lost_count+excluded.lost_count`)
          .run(id, Number(removed.changes));
      }
    }
    return seq;
    } catch { return 0; } // telemetry is best-effort and cannot alter task/control flow
  }
  diagnosticEvents(id: string, afterSeq = 0, limit = 10_000) {
    if (!Number.isInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(limit) || limit < 1 || limit > 10_000)
      throw new RangeError("Cursor ou limite de telemetria inválido.");
    return this.db.prepare("SELECT seq, at, data FROM diagnostic_events WHERE task_id=? AND seq>? ORDER BY seq ASC LIMIT ?")
      .all(id, afterSeq, limit) as { seq: number; at: number; data: string }[];
  }
  latestDiagnosticEvents(id: string, limit = 10_000) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new RangeError("Limite de telemetria inválido.");
    return this.db.prepare("SELECT seq, at, data FROM diagnostic_events WHERE task_id=? ORDER BY seq DESC LIMIT ?")
      .all(id, limit).reverse() as { seq: number; at: number; data: string }[];
  }
  diagnosticCoverage(id: string) {
    const rows = this.db.prepare("SELECT COUNT(*) AS retained, MIN(seq) AS first, MAX(seq) AS last FROM diagnostic_events WHERE task_id=?")
      .get(id) as { retained: number; first: number | null; last: number | null };
    const lost = Number((this.db.prepare("SELECT lost_count FROM diagnostic_meta WHERE task_id=?").get(id) as { lost_count: number } | undefined)?.lost_count ?? 0);
    return { retained: Number(rows.retained), first: rows.first, last: rows.last, lost, total: Number(rows.retained) + lost };
  }

  /** Índice B (inventário pós-validação) fora do projeto; retenção das 2 execuções mais recentes. */
  saveValidationBaseline(taskId: string, execId: string, files: Record<string, { hash: string; size: number }>) {
    this.db.prepare("INSERT OR REPLACE INTO validation_baselines VALUES (?, ?, ?)")
      .run(taskId, execId, JSON.stringify(files));
    this.db.prepare(`DELETE FROM validation_baselines WHERE task_id = ? AND rowid NOT IN
      (SELECT rowid FROM validation_baselines WHERE task_id = ? ORDER BY rowid DESC LIMIT 2)`)
      .run(taskId, taskId);
  }

  validationBaseline(taskId: string, execId: string): Record<string, { hash: string; size: number }> | undefined {
    const row = this.db.prepare("SELECT data FROM validation_baselines WHERE task_id = ? AND exec_id = ?")
      .get(taskId, execId) as { data: string } | undefined;
    if (!row) return undefined;
    try {
      const parsed = JSON.parse(row.data) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      for (const value of Object.values(parsed as Record<string, unknown>)) {
        const info = value as { hash?: unknown; size?: unknown } | null;
        if (!info || typeof info.hash !== "string" || typeof info.size !== "number") return undefined;
      }
      return parsed as Record<string, { hash: string; size: number }>;
    } catch { return undefined; }
  }

  event(taskId: string | null, message: string, level: AuditEvent["level"] = "info") {
    this.db.prepare("INSERT INTO events (task_id, at, level, message) VALUES (?, ?, ?, ?)")
      .run(taskId, Date.now(), level, message);
    // The panel reads the latest 150; keep a bounded audit trail instead of
    // growing the database forever.
    this.db.prepare(
      "DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT ?)",
    ).run(MAX_STORED_EVENTS);
    this.notify();
  }

  events(): AuditEvent[] {
    return this.db.prepare("SELECT id, task_id AS taskId, at, level, message FROM events ORDER BY id DESC LIMIT 150").all() as unknown as AuditEvent[];
  }

  get paused(): boolean {
    return (this.db.prepare("SELECT value FROM settings WHERE key = 'paused'").get() as { value: string } | undefined)?.value === "true";
  }

  set paused(value: boolean) {
    if (this.paused === value) return;
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES ('paused', ?)").run(String(value));
    this.notify();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
