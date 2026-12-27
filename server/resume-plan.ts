import { createHash } from "node:crypto";
import { completionSignal } from "./opencode-public";
import { redact, sensitive } from "./supervised-files";
import type { ResumeCheckpoint, ResumePhase, Task, ValidationDeltaSummary, ValidationSummaryView } from "../shared/types";

export type ResumeAction = "continue" | "verify_only" | "validate_only" | "configure_validation" | "new_session" | "check_state";

export const VALIDATION_POLICY = "workspace-revision/v2";

export function validationPolicy(task: Task) {
  const base = task.runtimePolicy ? `${VALIDATION_POLICY}/${hashText(JSON.stringify(task.runtimePolicy))}` : VALIDATION_POLICY;
  return task.missionRules ? base + "/matrix/" + hashText(task.missionRules) : base;
}

export function proofBinding(task: Task, output: string, execution: NonNullable<Task["lastValidation"]>) {
  const instruction = task.instructionsQueue?.find(item => item.status === "running");
  return hashText(JSON.stringify([task.id, task.workspace, task.attempt, task.sessionId, task.promptId,
    task.objective, task.instructionsMarkdown, instruction?.id, instruction?.text, task.result,
    task.validationCommand, output, execution.id, execution.exitCode, execution.interrupted,
    execution.hashA, execution.hashB, validationPolicy(task)]));
}

export function matchesProof(task: Task) {
  const basis = task.resume?.basis;
  const last = task.lastValidation;
  return !!last && !!basis?.revision && !!basis.validationOutputHash
    && basis.validationOutputHash === hashText(task.validationOutput)
    && basis.validationCommand === task.validationCommand && basis.validationSummary?.ok === true
    && basis.validationSummary.exitCode === 0 && task.resume?.attempt === task.attempt
    && task.resume.instructionId === (task.instructionsQueue?.find(item => item.status === "running")?.id ?? null)
    && task.resume.executor.resultHash === hashText(task.result)
    && last.attempt === task.attempt && last.deliveryHash === hashText(task.result)
    && last.commandHash === hashText(task.validationCommand) && last.policy === validationPolicy(task)
    && last.hashA === basis.revision && last.hashB === last.hashA && last.exitCode === 0
    && !last.interrupted && !last.divergedDuring && !!last.deltaAB && !last.deltaAB.readError
    && !task.revalidation?.decided && last.binding === proofBinding(task, task.validationOutput, last);
}

export function runtimeActivity(from?: Record<string, string>, to?: Record<string, string>) {
  if (!from || !to) return [];
  return Object.keys(from).filter(path => Object.hasOwn(to, path) && from[path] !== to[path]);
}

export function activityNote(paths?: string[]) {
  return paths?.length ? ` Atividade tolerada (metadados): ${paths.join(", ")}.` : "";
}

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
  /** Existe execução medida com hashA e hashB para a entrega atual. */
  historyAvailable: boolean;
  divergedDuring: boolean;
  divergedAfter: boolean;
  deltaDuring: string | null;
  deltaAfter: string | null;
  recurred: boolean;
  comparisons: string[];
}

/** Short deterministic hash used for checkpoint integrity (result/objective/output). */
export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/**
 * Delta estruturado entre dois inventários: no máximo 10 nomes por categoria,
 * caminhos sensíveis nunca são nomeados (contam como omitidos) e todo nome
 * passa por redact(). Renomeação aparece como removido + adicionado.
 */
export function validationDelta(before: Record<string, { hash: string; size: number }>,
  after: Record<string, { hash: string; size: number }>): ValidationDeltaSummary {
  const modified: string[] = [], added: string[] = [], removed: string[] = [];
  for (const [path, info] of Object.entries(after)) {
    const previous = Object.hasOwn(before, path) ? before[path] : undefined;
    if (!previous) added.push(path);
    else if (previous.hash !== info.hash) modified.push(path);
  }
  for (const path of Object.keys(before)) if (!Object.hasOwn(after, path)) removed.push(path);
  let omitted = 0;
  const cap = (items: string[]) => {
    const named = items.filter(path => !sensitive(path) && !/[\\:\x00-\x1f\x7f]/.test(path)).sort();
    omitted += items.length - Math.min(named.length, 10);
    return named.slice(0, 10).map(path => redact(path));
  };
  const summary: ValidationDeltaSummary = {
    modified: cap(modified), added: cap(added), removed: cap(removed), omitted: 0,
  };
  summary.omitted = omitted;
  const protectedCount = [...modified, ...added, ...removed].filter(sensitive).length;
  if (protectedCount) summary.protectedCount = protectedCount;
  return summary;
}

export function formatValidationDelta(delta: ValidationDeltaSummary): string {
  if (delta.readError) return `leitura ${delta.readError} da validação falhou; comparação indisponível`;
  const parts = [
    delta.modified.length ? `modificados (${delta.modified.length}): ${delta.modified.join(", ")}` : "",
    delta.added.length ? `adicionados (${delta.added.length}): ${delta.added.join(", ")}` : "",
    delta.removed.length ? `removidos (${delta.removed.length}): ${delta.removed.join(", ")}` : "",
    delta.omitted ? `e mais ${delta.omitted} nome(s) omitido(s)` : "",
    delta.protectedCount ? `${delta.protectedCount} arquivo(s) protegido(s) com alteração fora da tolerância autorizada` : "",
  ].filter(Boolean);
  return parts.join("; ") || "nenhuma diferença de arquivo identificada na entrega";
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
  extras?: { revision?: string; review?: { invalid: number; transport: number; collections: number; collectionRounds?: number }; summary?: ValidationSummaryView },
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
        collectionRounds: extras.review.collectionRounds ?? 0,
        invalidReviews: extras.review.invalid,
        transportErrors: extras.review.transport,
        evidenceCollections: extras.review.collections,
      },
    } : {}),
    savedAt: Date.now(),
  };
}

export interface RevisionContext {
  evidenceOnly?: boolean;
  observations?: Record<string, string>;
  /** Current workspace revision hash, when the inventory succeeded. */
  revision?: string;
  /** Current workspace inventory (C), for the B→C delta. */
  files?: Record<string, { hash: string; size: number }>;
  /** Diagnostic message when the inventory itself failed. */
  revisionError?: string;
  /** Índice B salvo pelo scheduler (hash e arquivos pós-validação). */
  baseline?: { hash?: string; files?: Record<string, { hash: string; size: number }> };
}

/**
 * Deterministic phase decision shared by the UI preview, the HTTP actions and
 * the automatic recovery. Reads state only; it never dispatches anything.
 * A decisão de divergência é única: mede A→B (durante o comando) e B→C
 * (depois dele), bloqueia a revisão sobre prova divergente e, após duas
 * coletas idênticas, troca a repetição por reconciliação explícita.
 */
export function planResume(task: Task, context: RevisionContext = {}): ResumePlan {
  const checkpoint = task.resume ?? null;
  const terminalConfirmed = completionSignal(task.result) === "done";
  const validationRequired = task.mode !== "demo" && (!!task.validationCommand || checkpoint?.pauseCode === "runtime_policy_changed");
  const basis = checkpoint?.basis;
  const validationValid = matchesProof(task) && !!context.baseline?.files && !context.revisionError
    && context.revision === basis?.revision;
  const workspaceChecked = context.revision !== undefined || !!context.revisionError;
  const workspaceChanged = basis?.revision && context.revision !== undefined
    ? context.revision !== basis.revision
    : null;
  const generation = task.generation ?? 0;
  const checkpointStale = !!checkpoint && checkpoint.generation !== generation;
  const executorSessionAvailable = !!task.sessionId && task.dispatch === "sent";

  // A última execução só decide sobre a entrega/tentativa/comando atuais.
  const recorded = task.lastValidation ?? undefined;
  const last = recorded && recorded.attempt === task.attempt
    && recorded.deliveryHash === hashText(task.result)
    && recorded.commandHash === hashText(task.validationCommand) ? recorded : undefined;
  const historyAvailable = !!last?.hashA && !!last?.hashB;
  const divergedDuring = !!last?.divergedDuring || (!!last?.hashA && !!last.hashB && last.hashA !== last.hashB);
  const recurred = task.revalidation?.decided === true;
  const reattemptAvailable = task.revalidation?.revalidationAllowed === true && !task.revalidation?.reattemptUsed;
  const baselineHash = context.baseline?.hash ?? last?.hashB;
  const divergedAfter = !!last && !divergedDuring && !!last.hashA && last.hashA === last.hashB
    && !!baselineHash && context.revision !== undefined && context.revision !== baselineHash;
  const deltaDuring = last?.deltaAB ? formatValidationDelta(last.deltaAB) : null;
  const deltaAfter = divergedAfter && context.baseline?.files && context.files
    ? formatValidationDelta(validationDelta(context.baseline.files, context.files)) : null;
  const validationFailed = !!last && (last.interrupted || last.exitCode !== 0);
  const policyMismatch = !!last && last.policy !== validationPolicy(task);
  const baselineMissing = !!last?.hashB && !!context.baseline && !context.baseline.files;
  const historyProblem = !!last && (!!last.deltaAB?.readError || policyMismatch || baselineMissing
    || (!historyAvailable && !validationFailed));
  const legacyHistory = terminalConfirmed && !recorded
    && (workspaceChanged === true || (!checkpoint && !!task.validationOutput));

  const comparisons: string[] = [];
  if (historyAvailable) {
    comparisons.push(divergedDuring
      ? `A→B: divergiu durante a validação (${deltaDuring ?? "sem detalhe de arquivos"})`
      : "A→B: sem divergência durante a validação");
  } else if (last?.deltaAB?.readError) {
    comparisons.push(`A→B: comparação indisponível (leitura ${last.deltaAB.readError} da validação falhou)`);
  } else if (policyMismatch) {
    comparisons.push(`A→B: comparação indisponível (política de inventário incompatível: ${redact(last!.policy)})`);
  } else if (last) {
    comparisons.push("A→B: comparação indisponível (hash antes/depois ausente no registro da execução)");
  } else {
    comparisons.push("A→B: comparação indisponível (sem execução de validação registrada nesta versão)");
  }
  if (context.revisionError) {
    comparisons.push(`B→C: comparação indisponível (leitura atual do projeto falhou: ${context.revisionError})`);
  } else if (!last?.hashB) {
    comparisons.push("B→C: comparação indisponível (sem índice pós-validação registrado)");
  } else if (context.revision === undefined) {
    comparisons.push("B→C: comparação indisponível (estado atual não conferido nesta prévia)");
  } else if (baselineMissing) {
    comparisons.push("B→C: índice pós-validação ausente ou corrompido; comparação indisponível");
  } else if (context.revision === baselineHash) {
    comparisons.push("B→C: sem divergência após a validação");
  } else if (deltaAfter) {
    comparisons.push(`B→C: divergiu após a validação (${deltaAfter})`);
  } else {
    comparisons.push("B→C: divergiu após a validação, mas o índice B está indisponível para listar os arquivos");
  }
  if (basis?.revision && context.revision !== undefined) {
    comparisons.push(context.revision === basis.revision
      ? "A→C: estado atual idêntico ao registrado nas provas"
      : "A→C: estado atual divergente do registrado nas provas");
  } else {
    comparisons.push("A→C: comparação indisponível (revisão das provas ou leitura atual ausente)");
  }

  if (last?.runtimeAB?.length) comparisons.push(`A→B:${activityNote(last.runtimeAB)}`);
  if (last?.readFailure) comparisons.push(`A→B: ${last.readFailure}`);
  const activity = runtimeActivity(last?.observationsB, context.observations);
  if (activity.length) comparisons.push(`B→C:${activityNote(activity)}`);
  if (last?.dispatchComparison) comparisons.push(last.dispatchComparison);
  if (last?.reviewComparison) comparisons.push(last.reviewComparison);
  const reasons: string[] = [];
  let recommendation: ResumePlan["recommendation"] = "none";

  const running = task.status === "running" || task.status === "validating" || task.status === "verifying";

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
    const divergenceDecision = divergedDuring || divergedAfter || recurred || legacyHistory;
    if (workspaceChanged === true && !divergenceDecision) {
      recommendation = "reconcile";
      reasons.push("O projeto mudou desde a revisão registrada nas provas; as provas de revisão estão obsoletas.");
    } else if (context.revisionError && !terminalConfirmed) {
      reasons.push(`O inventário do projeto falhou: ${context.revisionError}`);
    }
    if (!terminalConfirmed) {
      recommendation = executorSessionAvailable ? "continue" : "new_session";
      reasons.push(executorSessionAvailable
        ? "Execução interrompida sem entrega terminal; continuar o executor na mesma sessão."
        : "Sessão original indisponível; escolher explicitamente uma nova sessão.");
    } else if (task.status === "completed" && !task.instructionsReady) {
      recommendation = "none";
      reasons.push(task.verifier?.verdict === "approved"
        ? "Revisão já aprovada; nenhuma retomada pendente."
        : "Entrega concluída; nenhuma retomada pendente.");
    } else if (task.runtimePolicy && !(task.runtimePolicy.version === 1 && task.runtimePolicy.profile === "muse-gateway"
      || task.runtimePolicy.version === 2 && task.runtimePolicy.profile === "project")) {
      recommendation = "reconcile";
      reasons.push("Versão do perfil incompatível. Confirme ou desative Arquivos de execução e valide novamente.");
    } else if (validationRequired && !task.validationCommand) {
      recommendation = "configure_validation";
      reasons.push("A entrega terminou, mas a validação obrigatória não tem comando configurado; o resultado do executor não aprova a tarefa.");
    } else if (validationFailed) {
      recommendation = task.validationCommand ? "validate_only" : "reconcile";
      reasons.push(last!.interrupted
        ? "A validação foi interrompida; a prova não foi promovida e a revisão segue bloqueada."
        : `O comando de validação falhou (código de saída ${last!.exitCode ?? "indisponível"}); a prova não foi promovida e a revisão segue bloqueada.`);
    } else if (recurred) {
      reasons.push(`Comando passou. O projeto mudou durante a validação.${deltaDuring ? ` Arquivos: ${deltaDuring}.` : ""}`);
      reasons.push("Duas coletas bem-sucedidas com a mesma divergência; a repetição deixou de ser a ação principal.");
      if (reattemptAvailable) {
        recommendation = "validate_only";
        reasons.push("Conferência de estado registrada: uma única revalidação explícita está liberada; a revisão segue bloqueada até uma validação estável.");
      } else {
        recommendation = "reconcile";
        reasons.push("A revisão segue bloqueada; use Conferir estado para liberar uma única revalidação explícita.");
      }
    } else if (divergedDuring) {
      recommendation = "validate_only";
      reasons.push(`Comando passou. O projeto mudou durante a validação.${deltaDuring ? ` Arquivos: ${deltaDuring}.` : ""} A revisão segue bloqueada; revalide de forma conservadora ou use Conferir estado.`);
    } else if (divergedAfter) {
      recommendation = "validate_only";
      reasons.push(`O projeto mudou após a validação.${deltaAfter ? ` Arquivos: ${deltaAfter}.` : ""} A revisão segue bloqueada; revalide antes de revisar.`);
    } else if (context.revisionError && !historyProblem) {
      recommendation = "reconcile";
      reasons.push(`A comparação B→C não foi possível: o inventário atual do projeto falhou (${context.revisionError}). Aprovação suspensa sem inferir inofensividade.`);
    } else if (historyProblem) {
      recommendation = task.validationCommand ? "validate_only" : "reconcile";
      reasons.push(last!.deltaAB?.readError
        ? `A comparação A→B não foi possível: a leitura ${last!.deltaAB.readError} da validação falhou. Aprovação suspensa sem inferir inofensividade; revalide de forma controlada.`
        : policyMismatch
          ? "A comparação A→B não foi possível: a política de inventário da execução registrada é incompatível com esta versão. Aprovação suspensa; revalide de forma controlada."
          : baselineMissing
            ? "A comparação B→C não foi possível: o índice pós-validação (B) está ausente ou corrompido. Aprovação suspensa; revalide de forma controlada."
            : "A comparação A→B não foi possível: hash antes/depois ausente no registro da execução. Aprovação suspensa; revalide de forma controlada.");
    } else if (legacyHistory) {
      reasons.push("Histórico de arquivos indisponível nesta versão.");
      if (workspaceChanged === true) {
        reasons.push("A mudança foi confirmada: o projeto mudou desde a revisão registrada nas provas; sem o histórico A→B não é possível dizer quando mudou.");
      }
      if (reattemptAvailable) {
        recommendation = "validate_only";
        reasons.push("Conferência de estado registrada: uma única validação controlada está liberada nesta tentativa.");
      } else {
        recommendation = "reconcile";
        reasons.push("Use Conferir estado ou configure a validação para liberar uma validação controlada nesta tentativa, sem repetir a execução.");
      }
    } else if (workspaceChanged === true) {
      recommendation = validationRequired ? "validate_only" : "reconcile";
      reasons.push(validationRequired
        ? "Com mudança confirmada no projeto, revalide de forma conservadora antes de permitir nova revisão."
        : "Sem validação configurada, a mudança exige reconciliação antes de qualquer aprovação.");
    } else if (validationRequired && !validationValid) {
      recommendation = "validate_only";
      reasons.push("Entrega concluída, mas a prova de validação está ausente, interrompida ou obsoleta; revalidar antes de revisar.");
    } else if (task.verifierModel && !basis?.revision && task.verifier?.verdict !== "approved") {
      recommendation = task.validationCommand ? "validate_only" : "configure_validation";
      reasons.push("Sem revisão registrada nas provas desta pausa; configure e execute a validação.");
    } else if (task.missionRules && task.verifier?.verdict === "rejected"
      && (context.evidenceOnly || task.verifier.matrixDecision === "evidence" || checkpoint?.pauseCode === "mission_evidence")) {
      recommendation = "verify_only";
      reasons.push("Faltam provas, sem defeito indicado na matriz. Confira as fontes autorizadas. A próxima revisão busca outros trechos e preserva o executor.");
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
    if (task.status === "completed") {
      reasons.push("A tarefa está concluída.");
    }
  }

  const reviewCounters = checkpoint?.review;
  const paused = task.status === "paused" && !task.stopRequested;
  const verifyBlocked = recommendation === "reconcile" || divergedDuring || divergedAfter || recurred || validationFailed
    || historyProblem || legacyHistory || !!context.revisionError;
  const actions: ResumePlan["actions"] = [
    {
      action: "continue",
      available: paused && (recommendation === "continue" || recommendation === "validate_only"
        || recommendation === "verify_only" || recommendation === "repair"),
      reason: recommendation === "configure_validation"
        ? "Configure o comando de validação antes de continuar."
        : recommendation === "reconcile" ? "Reconcilie o estado antes de continuar."
        : !paused ? "A tarefa não está pausada sem interrupção pendente."
        : recommendation === "none" ? "Nenhuma continuação é necessária nesta fase."
        : recommendation === "new_session" ? "A sessão original não está disponível; escolha uma nova sessão."
        : undefined,
    },
    {
      action: "verify_only",
      available: paused && terminalConfirmed
        && !!task.verifierModel && task.verifier?.verdict !== "approved"
        && (!validationRequired || validationValid) && workspaceChanged !== true
        && !!basis?.revision && !verifyBlocked,
      reason: !paused ? "A tarefa não está pausada sem interrupção pendente."
        : !terminalConfirmed ? "A entrega final não está confirmada."
        : !task.verifierModel ? "Nenhum verificador configurado."
        : task.verifier?.verdict === "approved" ? "A revisão já foi aprovada."
        : recurred ? "A mesma divergência se repetiu; use Conferir estado e uma revalidação estável antes de revisar."
        : divergedDuring ? `O projeto mudou durante a validação${deltaDuring ? ` (${deltaDuring})` : ""}; revalide de forma estável antes de revisar.`
        : divergedAfter ? `O projeto mudou após a validação${deltaAfter ? ` (${deltaAfter})` : ""}; revalide antes de revisar.`
        : validationFailed ? "A última validação falhou ou foi interrompida; a prova não foi promovida."
        : historyProblem || legacyHistory ? "Histórico de arquivos indisponível ou incompleto; valide de forma controlada antes de revisar."
        : context.revisionError ? "O inventário atual do projeto falhou; aprovação suspensa."
        : validationRequired && !validationValid ? "A prova de validação está ausente ou obsoleta; revalide primeiro."
        : workspaceChanged === true ? "O projeto mudou desde a revisão registrada; as provas estão obsoletas."
        : !basis?.revision ? "Sem revisão registrada nas provas desta pausa."
        : undefined,
    },
    {
      action: "validate_only",
      available: paused && terminalConfirmed && !!task.validationCommand
        && (!recurred || reattemptAvailable),
      reason: !paused ? "A tarefa não está pausada sem interrupção pendente."
        : !terminalConfirmed ? "A execução ainda não terminou."
        : !task.validationCommand ? "Nenhum comando de validação configurado; use Configurar validação."
        : recurred && !reattemptAvailable
          ? "A mesma divergência já se repetiu; use Conferir estado para liberar uma única revalidação explícita."
          : undefined,
    },
    {
      action: "configure_validation",
      available: paused && terminalConfirmed,
      reason: !paused ? "A tarefa não está pausada sem interrupção pendente."
        : !terminalConfirmed ? "A execução ainda não terminou." : undefined,
    },
    {
      action: "check_state",
      available: paused && workspaceChecked
        && (workspaceChanged === true || divergedAfter || recurred || divergedDuring || legacyHistory),
      reason: !paused ? "A tarefa não está pausada sem interrupção pendente."
        : !workspaceChecked ? "O estado atual do projeto ainda não foi conferido nesta prévia."
        : "Nenhuma divergência registrada para conferir; o estado atual coincide com as provas."
    },
    {
      action: "new_session",
      available: ["paused", "failed"].includes(task.status) && !task.stopRequested
        && (task.maxAttempts === 0 || task.attempt < task.maxAttempts),
      reason: task.stopRequested ? "Interrupção ainda em andamento."
        : !["paused", "failed"].includes(task.status) ? "Nova sessão só se aplica a tarefa pausada ou falhada."
        : task.maxAttempts > 0 && task.attempt >= task.maxAttempts ? "Limite de tentativas atingido." : undefined,
    },
  ];
  // Motivo de ação desabilitada sempre preenchido; ação disponível sem motivo.
  for (const item of actions) {
    if (item.available) item.reason = undefined;
    else if (!item.reason) item.reason = "Pré-requisitos da fase não atendidos.";
  }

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
    historyAvailable,
    divergedDuring,
    divergedAfter,
    deltaDuring,
    deltaAfter,
    recurred,
    comparisons,
  };
}
