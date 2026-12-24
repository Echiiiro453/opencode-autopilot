export type ObjectivePhase = "queued" | "baseline" | "planning" | "secondPlan" | "peer" | "lead" | "blind" | "coverage" | "executing" | "testing" | "auditing" | "completed";
export type ObjectiveStatus = "pending" | "running" | "paused" | "blocked" | "failed" | "cancelled" | "skipped" | "completed";
export interface SupervisedLimits {
  maxRuntimeMinutes: number;
  maxTokens: number;
  maxCostUsd: number;
  maxCorrections: number;
  maxNoProgress: number;
  maxEvidenceCollections?: number;
  maxInvalidReviews?: number;
  maxTransportErrors?: number;
}
export interface TestCommand {
  id: string;
  command: string;
  /** Only output from the backend's command is accepted as test evidence. */
  parser: "tap" | "node" | "pytest" | "vitest";
}
export interface MarkdownInput { path: string; content: string; watchSource: boolean }
export interface Requirement {
  id: string;
  source: string;
  kind: "obligation" | "option" | "constraint";
  acceptance: string;
  verification: "test" | "review";
  testCommandId?: string;
  caseNames: string[];
  status: "pending" | "validated";
  evidenceIds: string[];
}
export interface TestCase { name: string; status: "passed" | "failed" | "skipped" }
export interface Evidence {
  stageId?: string;
  durationMs?: number;
  casesTruncated?: boolean;
  id: string;
  commandId: string;
  command: string;
  startedAt: number;
  endedAt?: number;
  revision: string;
  afterRevision?: string;
  exitCode: number | null;
  cases: TestCase[];
  output: string;
  valid: boolean;
  reason: string;
}
export interface Verdict {
  requirementId: string;
  approved: boolean;
  justification: string;
  evidenceIds: string[];
  references: { path: string; quote: string; pageId?: string }[];
}
export interface Audit {
  id: string;
  sessionId: string;
  at: number;
  revision: string;
  omissions: string[];
  verdicts: Verdict[];
  decision: "technical" | "completed" | "correct" | "paused" | "invalid";
  reason: string;
}
export interface SupervisedRun {
  snapshotHash?: string;
  review?: {
    pageIds: string[];
    counts: { requested: number; captured: number; omitted: number; pending: number; waived: number };
    indexOffset?: number;
    requestedPages?: string[];
    needsPages?: string[];
    rounds: number;
    noGain: number;
  };
  interrupted?: boolean;
  stageId?: string;
  planVersion?: number;
  revision?: string;
  id: string;
  role: "planning" | "secondPlan" | "peer" | "lead" | "blind" | "coverage" | "executing" | "auditing";
  sessionId: string;
  promptId: string;
  prompt: string;
  dispatch: "prepared" | "creating" | "created" | "sending" | "sent" | "done";
  startedAt: number;
  tokens: number | null;
  costUsd: number | null;
  lastEventId: string;
  result: string;
  turnIds: string[];
  remindedTurns: number;
  compactionId: string;
  reminder?: { id: string; text: string };
}
export interface FileRevision { hash: string; size: number }
export interface ProjectRevision {
  hash: string;
  files: Record<string, FileRevision>;
}
export interface MicroReview {
  role: "peer" | "lead";
  sessionId: string;
  revision: string;
  verdict: Verdict;
  accepted: boolean;
  reason: string;
}
export interface SupervisedObjective {
  finalAudit?: boolean;
  pauseHistory?: { at: number; reason: string }[];
  observedRevision?: ProjectRevision;
  missingTest?: { source: string; commandId?: string };
  plan?: import("./etapas").StoredPlan;
  stages?: import("./etapas").EtapaStageRecord[];
  activeStageId?: string;
  planVersion?: number;
  id: string;
  queueId: string;
  position: number;
  sourcePath: string;
  content: string;
  contentHash: string;
  watchSource: boolean;
  sourceChanged: boolean;
  status: ObjectiveStatus;
  phase: ObjectivePhase;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  stopRequested: "paused" | "cancelled" | null;
  requirements: Requirement[];
  runs: SupervisedRun[];
  reviewPair?: { peer: string; lead: string; serialFirst?: "peer" | "lead" };
  evidence: Evidence[];
  audits: Audit[];
  baseline?: ProjectRevision;
  revision?: string;
  corrections: number;
  noProgress: number;
  progressKey: string;
  reason: string;
  memory: string;
  microtasks?: string[];
  peerVote?: MicroReview;
  microReviews?: MicroReview[];
  leadNotes?: string;
  previousReport: string;
  report: string;
  limits: SupervisedLimits;
  testCursor: number;
  checkpoint: { at: number; phase: ObjectivePhase; sessionId: string | null; lastEventId: string; revision: string; reason: string } | null;
  replaceExecutor?: boolean;
}
export interface SupervisedQueue {
  pauseForPlan?: boolean;
  evidenceExclusions?: string[];
  staged?: boolean;
  /** Absent on pre-E06 queues: always serial. */
  readConcurrency?: number;
  id: string;
  name: string;
  workspace: string;
  status: "paused" | "running" | "waiting";
  model?: string;
  agent?: string;
  rigorous?: boolean;
  dualReview?: boolean;
  leadModel?: string;
  plannerModel?: string;
  reviewerModel?: string;
  commands: TestCommand[];
  limits: SupervisedLimits;
  objectiveLimits: SupervisedLimits;
  createdAt: number;
  startedAt: number | null;
  reason: string;
}
export interface SupervisedState { queues: SupervisedQueue[]; objectives: SupervisedObjective[] }
export const defaultSupervisedLimits: SupervisedLimits = {
  maxEvidenceCollections: 2, maxInvalidReviews: 3, maxTransportErrors: 3,
  maxRuntimeMinutes: 480, maxTokens: 0, maxCostUsd: 0, maxCorrections: 3, maxNoProgress: 3,
};
export function reportedUsage(objectives: readonly SupervisedObjective[], classic: readonly import("./types").Task[] = []) {
  // A continued session's metrics are cumulative; never add that session twice.
  const sessions = new Map<string, { tokens: number | null; costUsd: number | null }>();
  const byRole = {
    planner: { tokens: 0, costUsd: 0 }, executor: { tokens: 0, costUsd: 0 },
    reviewer: { tokens: 0, costUsd: 0 }, auditor: { tokens: 0, costUsd: 0 }, verifier: { tokens: 0, costUsd: 0 },
  };
  function record(id: string, role: keyof typeof byRole, tokens: number | null, costUsd: number | null) {
    const old = sessions.get(id);
    byRole[role].tokens += Math.max(0, (tokens ?? 0) - (old?.tokens ?? 0));
    byRole[role].costUsd += Math.max(0, (costUsd ?? 0) - (old?.costUsd ?? 0));
    sessions.set(id, {
      tokens: tokens === null ? old?.tokens ?? null : Math.max(old?.tokens ?? 0, tokens),
      costUsd: costUsd === null ? old?.costUsd ?? null : Math.max(old?.costUsd ?? 0, costUsd),
    });
  }
  for (const objective of objectives) for (const run of objective.runs) {
    const role = run.role === "executing" ? "executor" : run.role === "peer" ? "reviewer"
      : ["planning", "secondPlan", "coverage"].includes(run.role) ? "planner" : "auditor";
    record(run.sessionId, role, run.tokens, run.costUsd);
  }
  for (const task of classic) {
    const v = task.verifierUsage;
    if (v) record(`verifier:${task.id}:${task.attempt}`, "verifier", v.tokens, v.costUsd);
    record(task.sessionId ?? task.id, "executor", task.tokens - (v?.tokens ?? 0), task.costUsd - (v?.costUsd ?? 0));
  }
  return {
    byRole,
    tokens: [...sessions.values()].reduce((n, s) => n + (s.tokens ?? 0), 0),
    costUsd: [...sessions.values()].reduce((n, s) => n + (s.costUsd ?? 0), 0),
    tokensAvailable: [...sessions.values()].every(s => s.tokens !== null),
    costAvailable: [...sessions.values()].every(s => s.costUsd !== null),
  };
}

export function strategyMetrics({ queues, objectives }: SupervisedState) {
  return queues.map(q => {
    const finished = objectives.filter(o => o.queueId === q.id && o.status === "completed");
    const usage = reportedUsage(finished);
    const validated = finished.reduce((sum, o) => sum + o.requirements.filter(
      r => r.kind !== "option" && r.status === "validated").length, 0);
    return {
      queue: q, count: finished.length, validated,
      corrections: finished.reduce((n, o) => n + o.corrections, 0),
      perRequirement: validated && usage.tokensAvailable && finished.every(o => o.runs.length)
        ? Math.round(usage.tokens / validated) : null,
    };
  }).filter(row => row.count);
}
