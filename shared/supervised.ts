export type ObjectivePhase = "queued" | "baseline" | "planning" | "secondPlan" | "peer" | "lead" | "blind" | "coverage" | "executing" | "testing" | "auditing" | "completed";
export type ObjectiveStatus = "pending" | "running" | "paused" | "blocked" | "failed" | "cancelled" | "skipped" | "completed";
export interface SupervisedLimits {
  maxRuntimeMinutes: number;
  maxTokens: number;
  maxCostUsd: number;
  maxCorrections: number;
  maxNoProgress: number;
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
  references: { path: string; quote: string }[];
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
  maxRuntimeMinutes: 480, maxTokens: 0, maxCostUsd: 0, maxCorrections: 3, maxNoProgress: 3,
};
export function reportedUsage(objectives: readonly SupervisedObjective[]) {
  // A continued session's metrics are cumulative; never add that session twice.
  const sessions = new Map<string, { tokens: number | null; costUsd: number | null }>();
  for (const objective of objectives) for (const run of objective.runs) {
    const old = sessions.get(run.sessionId);
    sessions.set(run.sessionId, {
      tokens: run.tokens === null ? old?.tokens ?? null : Math.max(old?.tokens ?? 0, run.tokens),
      costUsd: run.costUsd === null ? old?.costUsd ?? null : Math.max(old?.costUsd ?? 0, run.costUsd),
    });
  }
  return {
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
