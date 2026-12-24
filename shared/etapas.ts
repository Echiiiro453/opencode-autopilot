import type { Requirement, TestCommand, Verdict } from "./supervised";

export interface StageReservation {
  id: string;
  stageId: string;
  role: "planning" | "review" | "evidence" | "executing";
  mode: "shared-read" | "exclusive-write";
  revision: string;
  snapshotHash?: string;
  estimate: { tokens: number; costUsd: number; runtimeMs: number };
  createdAt: number;
}

/** The frozen document is SupervisedObjective.content, in the same SQLite row. */
export interface StoredPlan {
  planVersion: number;
  graph: EtapaPlan;
  requirements: EtapaRequirement[];
  constraints: EtapaConstraint[];
  registeredCommands: TestCommand[];
}
export type StageStatus = "waiting" | "ready" | "executing" | "validating" | "reviewing" |
  "evidence-pending" | "correcting" | "approved" | "paused" | "blocked" | "cancelled";
export interface StageVote {
  id: string;
  role: "peer" | "lead" | "verifier" | "backend";
  sessionId: string;
  revision: string;
  verdict: "approved" | "rejected" | "invalid" | "obsolete";
  justification: string;
  at: number;
  verdicts?: Verdict[];
}
export interface EtapaStageRecord {
  id: string;
  planVersion: number;
  requirementIds: string[];
  constraintIds: string[];
  dependsOn: string[];
  status: StageStatus;
  dispatchCounter: number;
  dispatchId?: string;
  sessionId?: string;
  promptId?: string;
  dispatch?: "prepared" | "sending" | "sent" | "done";
  revision?: string;
  counters: { executions: number; corrections: number; evidenceCollections: number; invalidReviews: number; transportErrors?: number; noGain?: number };
  pending?: string[];
  progressKey?: string;
  revalidate?: boolean;
  retryCommands?: string[];
  evidenceIds?: string[];
  changed?: string[];
  footprint?: {
    planVersion: number; revision: string; read: string[]; changed: string[];
    exportsTo: string[]; commands: string[]; tests: string[];
  };
  votes: StageVote[];
  lastTransition: { id?: string; from: StageStatus; to: StageStatus; reason: string; at: number };
  history?: EtapaStageRecord["lastTransition"][];
  pauses?: { reason: string; at: number }[];
  resumeStatus?: StageStatus;
}

export function stageImpact(stages: readonly Pick<EtapaStageRecord, "id" | "dependsOn">[], roots: string[]) {
  const affected = new Set(roots);
  for (let n = -1; n !== affected.size;) {
    n = affected.size;
    for (const s of stages) if (s.dependsOn.some(id => affected.has(id))) affected.add(s.id);
  }
  return [...affected];
}

export interface EtapaPlan {
  version: 1;
  documentVersion: string;
  constraints: string[];
  stages: EtapaStage[];
}

export interface EtapaStage {
  id: string;
  title: string;
  requirements: string[];
  dependsOn: string[];
  commands: string[];
}

/** UTF-16 [start, end) in the stored string; both line numbers are inclusive. */
export interface MarkdownPosition {
  start: number;
  end: number;
  startLine: number;
  endLine: number;
}

export type UnitClassification = "obligation" | "constraint" | "reference" | "example" | "informational";

export interface EtapaRequirement extends Pick<Requirement, "id" | "source" | "acceptance" | "verification" | "testCommandId"> {
  kind: Requirement["kind"] | "reference";
  stageId: string;
  caseNames?: Requirement["caseNames"];
  position: MarkdownPosition;
  unitId: string;
  optionalDecision?: "deferred" | "rejected" | "accepted";
}

export interface EtapaConstraint {
  id: string;
  rule: string;
  verification: Requirement["verification"];
  appliesToAllStages: true;
}
