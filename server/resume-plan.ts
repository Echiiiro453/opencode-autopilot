import { createHash } from "node:crypto";
import { completionSignal } from "./opencode-public";
import type { ResumeCheckpoint, ResumePhase, Task, ValidationSummaryView } from "../shared/types";

export type ResumeAction = "continue" | "verify_only" | "validate_only" | "configure_validation" | "new_session";

export interface ResumePlan {
  taskId: string;
  status: Task["status"];
  attempt: number;
  generation: number;
  savedPhase: ResumePhase | null;
  pauseCode: string | null;
  checkpointStale: boolean;
  terminalConfirmed: boolean;
  executorSessionAvailable: boolean;
  validationRequired: boolean;
  validationConfigured: boolean;
  validationValid: boolean;
  workspaceChecked: boolean;
  workspaceChanged: boolean | null;
  workspaceError: string | null;
  verifierConfigured: boolean;
  verifierVerdict: "approved" | "rejected" | "invalid" | "error" | undefined;
  reviewRounds: number;
  recommendation: ResumeAction | "repair" | "reconcile" | "none";
  reasons: string[];
  actions: { action: ResumeAction; available: boolean; reason?: string }[];
}

/** Short deterministic hash used for checkpoint integrity (result/objective/output). */
export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function validationSummaryView(summary: ValidationSummaryView): ValidationSummaryView {
  return {
    ok: summary.ok,
    exitCode: summary.exitCode ?? null,
    cases: summary.cases?.map(item => ({ name: item.name, ok: item.ok })),
    casesTruncated: summary.casesTruncated,
    durationMs: summary.durationMs,
  };
}

export function buildCheckpoint(
  task: Task,
  resumePhase: ResumePhase,
  pauseCode: string,
  extras?: { revision?: string; review?: { invalid: number; transport: number; collections: number }; summary?: ValidationSummaryView },
): ResumeCheckpoint {
  const executor = {
    sessionId: task.sessionId,
    promptId: task.promptId,
    dispatch: task.dispatch,
    resultHash: hashText(task.result),
    terminalConfirmed: completionSignal(task.result) === "done",
  };
  return {
    version: 1,
    generation: (task.generation ?? 0) + 1,
    attempt: task.attempt,
    instructionId: task.instructionsQueue?.find(item => item.status === "running")?.id ?? null,
    resumePhase,
    pauseCode,
    executor,
    basis: {
      objectiveHash: hashText(task.instructionsQueue?.find(item => item.status === "running")?.text ?? task.objective),
      ...(extras?.revision ? { revision: extras.revision } : {}),
      ...(task.validationCommand ? { validationCommand: task.validationCommand } : {}),
      // The output hash is the durable proof-of-execution; the summary is a
      // view for the panel. Both are saved so a resumed review can trust the
      // validation without re-running the command.
      ...(task.validationOutput ? { validationOutputHash: hashText(task.validationOutput) } : {}),
      ...(extras?.summary ? { validationSummary: validationSummaryView(extras.summary) } : {}),
    },
    ...(extras?.review ? {
      review: {
        model: task.verifierModel ?? "",
        rounds: task.verifier?.rounds ?? 0,
        invalidReviews: extras.review.invalid,
        transportErrors: extras.review.transport,
        evidenceCollections: extras.review.collections,
      },
    } : {}),
    savedAt: Date.now(),
  };
}

export interface RevisionContext {
  /** Current workspace revision hash, when the inventory succeeded. */
  revision?: string;
  /** Diagnostic message when the inventory itself failed. */
  revisionError?: string;
}

/**
 * Deterministic phase decision shared by the UI preview, the HTTP actions and
 * the automatic recovery. Reads state only; it never dispatches anything.
 */
export function planResume(task: Task, context: RevisionContext = {}): ResumePlan {
  const checkpoint = task.resume ?? null;
  const terminalConfirmed = completionSignal(task.result) === "done";
  const validationRequired = task.mode !== "demo" && !!task.validationCommand;
  const basis = checkpoint?.basis;
  const validationValid = !!basis?.validationOutputHash
    && !!task.validationOutput
    && basis.validationOutputHash === hashText(task.validationOutput)
    && (!basis.validationCommand || basis.validationCommand === task.validationCommand)
    && (!basis.validationSummary || basis.validationSummary.ok === true);
  const workspaceChecked = context.revision !== undefined || !!context.revisionError;
  const workspaceChanged = basis?.revision && context.revision !== undefined
    ? context.revision !== basis.revision
    : null;
  const generation = task.generation ?? 0;
  const checkpointStale = !!checkpoint && checkpoint.generation !== generation;
  const executorSessionAvailable = !!task.sessionId && task.dispatch === "sent";

  const reasons: string[] = [];
  let recommendation: ResumePlan["recommendation"] = "none";

  const running = task.status === "running" || task.status === "validating" || task.status === "verifying";
  const blockedStatuses = ["pending", "completed", "cancelled", "failed", "running", "validating", "verifying"];

  if (running) {
    reasons.push("A tarefa está ativa; nenhuma retomada é necessária agora.");
  } else if (task.status === "pending") {
    reasons.push("A tarefa está na fila e será iniciada normalmente.");
  } else if (task.stopRequested) {
    reasons.push("Interrupção ainda em andamento; aguarde a confirmação antes de retomar.");
  } else if (task.status === "cancelled") {
    reasons.push("A tarefa foi cancelada pelo usuário.");
  } else if (task.dispatch === "prepared" || task.dispatch === "sending") {
    recommendation = "reconcile";
    reasons.push("Entrega anterior sem confirmação; reconciliar antes de repetir qualquer efeito.");
  } else if (task.status === "failed") {
    recommendation = "new_session";
    reasons.push("A tentativa falhou; retomada por fase não se aplica a falhas.");
  } else {
    // paused or completed: decide by phase.
    if (checkpointStale) {
      reasons.push("O estado mudou desde que a pausa foi registrada; a prévia será recalculada.");
    }
    if (workspaceChanged === true) {
      recommendation = "reconcile";
      reasons.push("O projeto mudou desde a revisão registrada nas provas; as provas de revisão estão obsoletas.");
    } else if (context.revisionError) {
      reasons.push(`O inventário do projeto falhou: ${context.revisionError}`);
    }
    if (!terminalConfirmed) {
      recommendation = executorSessionAvailable ? "continue" : "new_session";
      reasons.push(executorSessionAvailable
        ? "Execução interrompida sem entrega terminal; continuar o executor na mesma sessão."
        : "Sessão original indisponível; escolher explicitamente uma nova sessão.");
    } else {
      // Final delivery confirmed; the executor must not be called again for review work.
      if (validationRequired && !task.validationCommand) {
        recommendation = "configure_validation";
        reasons.push("A entrega terminou, mas a validação obrigatória não tem comando configurado; o resultado do executor não aprova a tarefa.");
      } else if (workspaceChanged === true) {
        recommendation = validationRequired ? "validate_only" : "reconcile";
        reasons.push(validationRequired
          ? "Com mudança confirmada no projeto, revalide de forma conservadora antes de permitir nova revisão."
          : "Sem validação configurada, a mudança exige reconciliação antes de qualquer aprovação.");
      } else if (validationRequired && !validationValid) {
        recommendation = "validate_only";
        reasons.push("Entrega concluída, mas a prova de validação está ausente, interrompida ou obsoleta; revalidar antes de revisar.");
      } else if (task.verifier?.verdict === "rejected") {
        recommendation = "repair";
        reasons.push("Parecer válido reprovou requisitos concretos; reparo direcionado na mesma sessão do executor.");
      } else if (task.verifierModel && task.verifier?.verdict !== "approved") {
        recommendation = "verify_only";
        reasons.push("Entrega e validação continuam válidas; repetir somente a revisão independente, sem chamar o executor.");
      } else if (!task.verifierModel) {
        recommendation = "none";
        reasons.push("Entrega válida sem verificador configurado; a conclusão não depende de nova revisão.");
      } else {
        reasons.push("Revisão já aprovada; nenhuma retomada pendente.");
      }
    }
    if (task.status === "completed") {
      reasons.push("A tarefa está concluída.");
    }
  }

  const reviewCounters = checkpoint?.review;
  const actions: ResumePlan["actions"] = [
    {
      action: "continue",
      available: task.status === "paused" && !task.stopRequested
        && (recommendation === "continue" || recommendation === "validate_only"
          || recommendation === "verify_only" || recommendation === "repair"),
      reason: recommendation === "configure_validation"
        ? "Configure o comando de validação antes de continuar."
        : recommendation === "reconcile" ? "Reconcilie o estado antes de continuar."
        : undefined,
    },
    {
      action: "verify_only",
      available: task.status === "paused" && !task.stopRequested && terminalConfirmed
        && !!task.verifierModel && task.verifier?.verdict !== "approved"
        && (!validationRequired || validationValid) && workspaceChanged !== true
        && !!basis?.revision,
      reason: !task.verifierModel ? "Nenhum verificador configurado."
        : task.verifier?.verdict === "approved" ? "A revisão já foi aprovada."
        : validationRequired && !validationValid ? "A prova de validação está ausente ou obsoleta; revalide primeiro."
        : workspaceChanged === true ? "O projeto mudou desde a revisão registrada; as provas estão obsoletas."
        : !basis?.revision ? "Sem revisão registrada nas provas desta pausa."
        : undefined,
    },
    {
      action: "validate_only",
      available: task.status === "paused" && !task.stopRequested && terminalConfirmed && !!task.validationCommand,
      reason: !terminalConfirmed ? "A execução ainda não terminou."
        : !task.validationCommand ? "Nenhum comando de validação configurado; use Configurar validação." : undefined,
    },
    {
      action: "configure_validation",
      available: task.status === "paused" && !task.stopRequested && terminalConfirmed,
    },
    {
      action: "new_session",
      available: ["paused", "failed"].includes(task.status) && !task.stopRequested
        && (task.maxAttempts === 0 || task.attempt < task.maxAttempts),
      reason: task.maxAttempts > 0 && task.attempt >= task.maxAttempts ? "Limite de tentativas atingido." : undefined,
    },
  ];

  return {
    taskId: task.id,
    status: task.status,
    attempt: task.attempt,
    generation,
    savedPhase: checkpoint?.resumePhase ?? null,
    pauseCode: checkpoint?.pauseCode ?? null,
    checkpointStale,
    terminalConfirmed,
    executorSessionAvailable,
    validationRequired,
    validationConfigured: !!task.validationCommand,
    validationValid,
    workspaceChecked,
    workspaceChanged,
    workspaceError: context.revisionError ?? null,
    verifierConfigured: !!task.verifierModel,
    verifierVerdict: task.verifier?.verdict,
    reviewRounds: reviewCounters?.rounds ?? task.verifier?.rounds ?? 0,
    recommendation,
    reasons,
    actions,
  };
}
