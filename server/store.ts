import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuditEvent, Mode, Task } from "../shared/types";
import { HttpError } from "./errors";
import type { ValidationResult } from "./validator";

export type ReportEntry = { at: number; attempt: number } & (
  { kind: "validation"; command: string; result: Omit<ValidationResult, "output"> } |
  { kind: "pause" | "repair"; reason: string } |
  { kind: "verification"; verdict: string; revision?: string; pending?: number; reason: string }
);

export type NewTask = Pick<Task, "title" | "objective" | "instructionsMarkdown" | "instructionsFileName" | "sessionContext" | "sessionExportFileName" | "sessionExportTitle" | "dependsOnTaskId" | "workspace" | "priority" | "maxAttempts" | "maxCycles" | "maxRuntimeMinutes" | "idleTimeoutMinutes" | "maxTokens" | "maxCostUsd" | "validationCommand" | "model" | "agent" | "subagents" | "subagentModels" | "maxParallelSubagents" | "verifierModel" | "autonomy" | "evidenceExclusions" | "maxEvidenceCollections" | "maxInvalidReviews" | "maxTransportErrors">;

const finite = z.number().refine(Number.isFinite, "número inválido");
const nullableFinite = finite.nullable().default(null);

/**
 * Stored tasks are validated on read. Fields added after the first version
 * carry defaults, so an old record migrates in memory instead of crashing
 * the whole snapshot; a truly corrupt record is isolated by list().
 */
const taskRecordSchema = z.object({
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
    references: z.array(z.object({ path: z.string(), pageId: z.string().optional() })).optional(),
    evidence: z.object({ revision: z.string(), pending: finite, waived: finite,
      exclusions: z.array(z.object({ path: z.string(), source: z.literal("config") })) }).optional(),
    sessionId: z.string(), promptId: z.string(), dispatch: z.enum(["prepared", "sending", "sent", "done"]),
    startedAt: z.number(), rounds: z.number(),
    verdict: z.enum(["approved", "rejected", "invalid", "error"]).optional(),
    reason: z.string().optional(), endedAt: z.number().optional(),
    tokens: z.number().nullable().optional(), costUsd: z.number().nullable().optional(),
  }).optional(),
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
    }).optional(),
    savedAt: finite,
  }).nullable().default(null),
  runtimePolicy: z.object({
    version: z.number().int().positive(), profile: z.literal("muse-gateway"), root: z.string(),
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

  create(input: NewTask, mode: Mode): Task {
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
      generation: 0, resume: null, runtimePolicy: null,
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
