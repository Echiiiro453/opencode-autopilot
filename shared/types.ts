export type TaskStatus = "pending" | "running" | "validating" | "verifying" | "completed" | "paused" | "failed" | "cancelled";

export interface VerifierState {
  manual?: boolean;
  guidance?: "final" | "page" | "citation" | "format" | "context";
  supplemental?: string[];
  evidenceFocus?: string[];
  matrixDecision?: "evidence" | "gap" | "other";
  references?: { path: string; pageId?: string }[];
  evidence?: { revision: string; pending: number; waived: number; exclusions: { path: string; source: "config" }[] };
  sessionId: string;
  promptId: string;
  dispatch: "prepared" | "sending" | "sent" | "done";
  startedAt: number;
  rounds: number;
  verdict?: "approved" | "rejected" | "invalid" | "error";
  reason?: string;
  endedAt?: number;
  tokens?: number | null;
  costUsd?: number | null;
}

export function verifierSummary(task: Task, short = false): string {
  if (!task.verifierModel) return "não configurado";
  const { verdict, reason } = task.verifier ?? {};
  const label = verdict === "approved" ? "aprovado" : verdict === "rejected" ? "reprovado"
    : short || !verdict ? "sem veredito" : verdict === "invalid" ? "inválido" : "erro";
  const detail = short && reason && reason.length > 160 ? `${reason.slice(0, 160)}…` : reason;
  return [task.verifierModel, label, detail].filter(Boolean).join(" · ");
}
export type Mode = "demo" | "opencode";
/** full = o Autopilot decide e se recupera sozinho; supervised = espera o usuário. */
export type Autonomy = "full" | "supervised";

/** Phase in which a paused task stopped; drives phase-aware resume decisions. */
export type ResumePhase =
  | "execution" | "validation" | "verification" | "repair"
  | "confirmation" | "next_instructions" | "reconciliation";

/** Summary of a finished validation run, without the raw output text. */
export interface ValidationSummaryView {
  ok: boolean;
  exitCode?: number | null;
  cases?: { name: string; ok: boolean }[];
  casesTruncated?: boolean;
  durationMs?: number;
}

/**
 * Persistent checkpoint of where a classic task stopped, written in the same
 * transaction as the state transition. Session/prompt identity stays on Task
 * (single source of truth); the checkpoint only mirrors it for verification.
 */
export interface ResumeCheckpoint {
  version: 1;
  /** Task generation at the moment the checkpoint was written. */
  generation: number;
  attempt: number;
  instructionId: string | null;
  resumePhase: ResumePhase;
  /** Stable machine code of the pause cause; never derived from reason text. */
  pauseCode: string;
  executor: {
    sessionId: string | null;
    promptId: string | null;
    dispatch: "prepared" | "sending" | "sent";
    resultHash?: string;
    terminalConfirmed: boolean;
  };
  basis?: {
    objectiveHash: string;
    revision?: string;
    validationCommand?: string;
    validationOutputHash?: string;
    validationSummary?: ValidationSummaryView;
  };
  /** Durable verifier counters, so a resumed review keeps its budgets. */
  review?: {
    model: string;
    rounds: number;
    collectionRounds?: number;
    invalidReviews: number;
    transportErrors: number;
    evidenceCollections: number;
  };
  savedAt: number;
}


/** Resumo sanitizado do que mudou entre dois inventários. */
export interface ValidationDeltaSummary {
  protectedCount?: number;
  modified: string[]; added: string[]; removed: string[]; // máx. 10 por categoria, caminhos com redact()
  omitted: number; // quantos nomes ficaram fora do limite
  readError?: string; // fase em que a leitura falhou ("antes"/"depois")
}
/** Uma execução autorizada de validação, com medição antes/depois. */
export interface ValidationExecution {
  binding?: string;
  runtimeAB?: string[];
  observationsB?: Record<string, string>;
  dispatchComparison?: string;
  reviewComparison?: string;
  readFailure?: string;
  version: 1; id: string; attempt: number; generation: number;
  startedAt: number; finishedAt?: number;
  command: string; commandHash: string; deliveryHash: string;
  policy: string; // "workspace-revision/v2"
  exitCode: number | null; interrupted: boolean;
  hashA?: string; hashB?: string;
  deltaAB?: ValidationDeltaSummary;
  divergedDuring: boolean; // A→B divergiu
}
export interface RevalidationRecurrence {
  key: string; count: number; decided: boolean; decidedAt?: number;
  checkedAt?: number; revalidationAllowed?: boolean; reattemptUsed?: boolean;
  lastPaths?: string[];
}

export interface TaskInstruction {
  id: string;
  text: string;
  fileName: string;
  status: "pending" | "running" | "completed" | "cancelled";
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  result?: string;
  validationOutput?: string;
}

export const MUSE_RUNTIME_FILES = ["cookies-muse.txt", "metrics_history.jsonl"] as const;

export interface RuntimePolicy {
  /** Unknown persisted versions stay readable but cannot authorize tolerance. */
  version: number;
  profile: "muse-gateway" | "project";
  root: string;
  paths: string[];
  critical: string[];
}

export interface Task {
  missionRules?: string;
  runtimePolicy?: RuntimePolicy | null;
  evidenceExclusions?: string[];
  maxEvidenceCollections?: number;
  maxInvalidReviews?: number;
  maxTransportErrors?: number;
  confirmationPending?: boolean;
  /** Internal transport projection used by the supervised engine, not a classic task setting. */
  supervisionRole?: "planning" | "secondPlan" | "peer" | "lead" | "blind" | "coverage" | "executing" | "auditing" | "verifier";
  id: string;
  title: string;
  objective: string;
  /** Optional Markdown instructions loaded from a .md file in the panel. */
  instructionsMarkdown?: string;
  /** Original .md file name, for display/audit only. */
  instructionsFileName?: string;
  /** Extracted transcript from an attached OpenCode session export (.json). */
  sessionContext?: string;
  /** Original session export file name, for display/audit only. */
  sessionExportFileName?: string;
  /** Title of the exported session, when the export carries one. */
  sessionExportTitle?: string;
  /** Run only after this predecessor completes successfully. */
  dependsOnTaskId?: string;
  /** Public predecessor result captured when this stage starts. */
  previousTaskContext?: string;
  /** Additional instruction batches executed in this task's existing session. */
  instructionsQueue?: TaskInstruction[];
  initialResult?: string;
  initialValidationOutput?: string;
  instructionsReady?: boolean;
  instructionDispatch?: "prepared" | "sent";
  instructionAwaitingActivity?: boolean;
  workspace: string;
  mode: Mode;
  priority: number;
  status: TaskStatus;
  sessionId: string | null;
  promptId: string | null;
  dispatch: "prepared" | "sending" | "sent";
  attempt: number;
  /** Execution ceilings below use 0 = unlimited. */
  maxAttempts: number;
  /** Continuation/repair cycles, independent of new-session retry attempts. */
  maxCycles?: number;
  maxRuntimeMinutes: number;
  idleTimeoutMinutes: number;
  /** 0 disables the token ceiling; time and cost limits still apply. */
  maxTokens: number;
  maxCostUsd: number;
  validationCommand: string;
  /** Orchestrator model ("provider/model"); falls back to OPENCODE_MODEL. */
  model?: string;
  /** Orchestrator agent id (primary/all). */
  agent?: string;
  /** Subagent ids the orchestrator may delegate to. Empty = no forced delegation. */
  subagents?: string[];
  /** Model preferences sent to the orchestrator, not enforced by the backend. */
  subagentModels?: { agent: string; model: string }[];
  /** Cap on simultaneous subagents the orchestrator should run. */
  maxParallelSubagents?: number;
  /** Separate AI that will double-check completion before the task ends. */
  verifierModel?: string;
  verifier?: VerifierState;
  /** Durable allowlisted page IDs requested by the current independent review. */
  verifierPageQueue?: string[];
  verifierIndexOffset?: number;
  verifierDeliveredPageIds?: string[];
  verifierDeliveredPages?: Array<{ id: string; revision: string; path: string; start: number; end: number;
    startLine: number; endLine: number; text: string }>;
  verifierRequiredPageIds?: string[];
  verifierIndexComplete?: boolean;
  verifierEvidenceBlocked?: boolean;
  verifierContextRevision?: string;
  verifierDispatchContextHash?: string;
  /** Total das sessões de verificação desta tentativa, separado do contador do executor. */
  verifierUsage?: { tokens: number; costUsd: number };
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  lastActivityAt: number | null;
  activityKey: string;
  tokens: number;
  costUsd: number;
  result: string;
  validationOutput: string;
  reason: string;
  stopRequested: "paused" | "cancelled" | null;
  /** Default "full" para registros antigos e tarefas novas. */
  autonomy?: Autonomy;
  /** Ciclos autônomos de continuação/reparo/nudge já usados nesta tarefa. */
  cycles?: number;
  /** Backoff da próxima tentativa automática (epoch ms), quando houver. */
  nextAttemptAt?: number | null;
  cycleSent?: boolean;
  providerFailures?: number;
  consecutiveSessionFailures?: number;
  providerWait?: { phase: "execution" | "verification"; until: number; kind: "quota" | "rate" | "auth"; count: number };
  /** Contexto da tentativa anterior entregue à próxima sessão automática. */
  retryContext?: string;
  /** Pausa recuperável automaticamente (entrega/conexão), não decisão do usuário. */
  recoverable?: boolean;
  /** Consumo acumulado das tentativas anteriores (orçamento total da tarefa). */
  spentTokens?: number;
  spentCostUsd?: number;
  /** Monotonic counter bumped on every persisted change; preconditions for phase actions. */
  generation?: number;
  /** Phase-aware checkpoint of where a paused task stopped (version 1). */
  resume?: ResumeCheckpoint | null;
  /** Última execução de validação medida (A antes, B depois do comando). */
  lastValidation?: ValidationExecution;
  /** Recorrência de divergência idêntica entre validações bem-sucedidas. */
  revalidation?: RevalidationRecurrence;
}

export interface AuditEvent {
  id: number;
  taskId: string | null;
  at: number;
  level: "info" | "warning" | "error";
  message: string;
}

export type TaskLimits = Pick<Task, "maxAttempts" | "maxCycles" | "maxRuntimeMinutes" | "idleTimeoutMinutes" | "maxTokens" | "maxCostUsd" | "maxEvidenceCollections" | "maxInvalidReviews" | "maxTransportErrors">;

/** AI selection of a task: orchestrator model/agent, delegation and the future verifier. */
export type TaskSelection = Pick<Task, "model" | "agent" | "subagents" | "subagentModels" | "maxParallelSubagents" | "verifierModel">;

export interface Snapshot {
  supervised?: import("./supervised").SupervisedState;
  tasks: Task[];
  events: AuditEvent[];
  paused: boolean;
  mode: Mode;
  workspaceRoot: string;
  /** true quando AUTOPILOT_ANY_WORKSPACE libera qualquer pasta do PC. */
  allowAnyWorkspace: boolean;
  connection: { ok: boolean; message: string };
}

/** Strict public projection of a chat model. Never carries settings/headers. */
export interface ModelOption {
  id: string;
  name: string;
  provider: string;
}

export interface AgentOption {
  id: string;
  name: string;
  description?: string;
}

export interface OpenCodeOptions {
  models: ModelOption[];
  /** Primary/all agents: candidates for orchestrator. */
  agents: AgentOption[];
  /** Subagent/all agents: candidates for delegation. */
  subagents: AgentOption[];
  defaultModel: string | null;
}

export interface SessionMessageView {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
}

export interface PermissionView {
  id: string;
  action: string;
  resources: string[];
}

export interface DiffView {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

export interface TaskSessionDetail {
  activity?: { at: number; action: string; status: string; exit?: number }[];
  messages: SessionMessageView[];
  permissions: PermissionView[];
  diffs: DiffView[];
  awaitingForms: boolean;
  /** Older messages exist beyond the ones shown. */
  messagesTruncated?: boolean;
  /** More files changed than the ones shown, or a patch was capped. */
  diffsTruncated?: boolean;
}
