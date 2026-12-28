import { ProviderBlocked, waitPlan } from "./provider-limit";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { redact, sensitive } from "./supervised-files";
import type { ProfileScope } from "../shared/runtime-names";
import { legacyName } from "../shared/runtime-names";
import { inventoryHash, normalizeRuntime, runtimeRevision, projectKey } from "./runtime-policy";
import { activityNote, buildCheckpoint, formatValidationDelta, hashText, matchesProof, planResume,
  proofBinding, runtimeActivity, validationDelta, validationPolicy, type ResumeAction, type ResumePlan, type RevisionContext } from "./resume-plan";
import { buildVerifierPrompt, parseVerifierReply, validateReferences, verifierEvidence, type VerifierBundle } from "./verifier";
import { citedPage, contextLimit, recoverPageRequest, requestProgress } from "./etapas-evidence";
import { completionSignal, filterPublicDiffs, reviewDiffs } from "./opencode-public";
import type { Adapter, SessionSnapshot } from "./adapter";
import { Store, type DiagnosticEvent, type NewTask } from "./store";
import { prepareMission, saveBook, rememberVote, pendingProof } from "./mission";
import { validateSeries, type ValidationResult } from "./validator";
import { resolveWorkspace } from "./workspace";
import type { Mode, RevalidationRecurrence, ResumePhase, Task, TaskLimits, TaskSelection, ValidationExecution, ValidationSummaryView } from "../shared/types";
import { selectionEditSchema, type SelectionEdit } from "./selection";
import { ConfigurationError, HttpError } from "./errors";
import { discoverValidationCommand } from "./validation-discovery";
import { Supervisor } from "./supervisor";

const activeTask = (task: Task) => ["running", "validating", "verifying"].includes(task.status);
const objective = (task: Task) => task.instructionsQueue?.find(item => item.status === "running")?.text ?? task.objective;
const consumption = (task: Task, snapshot: Pick<Task, "tokens" | "costUsd">) => ({
  tokens: Math.max(task.tokens, snapshot.tokens + (task.verifierUsage?.tokens ?? 0)),
  costUsd: Math.max(task.costUsd, snapshot.costUsd + (task.verifierUsage?.costUsd ?? 0)),
});
function diagnosticCause(error: unknown): DiagnosticEvent["cause"] {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 4 && current && !seen.has(current); depth++) {
    seen.add(current);
    const e = current as { code?: unknown; diagnosticCause?: unknown; name?: unknown; status?: unknown;
      statusCode?: unknown; response?: { status?: unknown }; cause?: unknown } | null;
    const explicit = e?.diagnosticCause;
    if (typeof explicit === "string" && ["session_missing", "session_failed", "not_confirmed", "cancelled", "deadline"].includes(explicit))
      return explicit as DiagnosticEvent["cause"];
    const code = typeof e?.code === "string" ? e.code.toUpperCase() : "";
    const status = Number(e?.status ?? e?.statusCode ?? e?.response?.status);
    const name = typeof e?.name === "string" ? e.name : "";
    if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || name === "TimeoutError" || status === 408) return "timeout";
    if (code === "ABORT_ERR" || name === "AbortError") return "cancelled";
    if (code === "ECONNREFUSED") return "connection_refused";
    if (["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(code)) return "connection_closed";
    if (["ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code))
      return "unavailable";
    if (status === 429) return "rate_limited";
    if (status === 401) return "unauthorized";
    if (status === 403) return "forbidden";
    if (status === 404) return "session_missing";
    if ([500, 502, 503, 504].includes(status)) return "unavailable";
    current = e?.cause;
  }
  return "unknown";
}

/** Workspace inventory failed in a distinguishable way (read error vs real change). */
class InventoryFailure extends Error {
  constructor(message: string, readonly code: "workspace_read_error" | "workspace_changed") { super(message); }
}


export class Scheduler {
  readonly supervisor: Supervisor;
  connection = { ok: false, message: "Verificando conexão…" };
  private tickPromise?: Promise<void>;
  private phaseBusy = false;
  private stopping = false;
  private timer?: ReturnType<typeof setInterval>;
  /** Leituras consecutivas da sessão que falharam (histerese do status de conexão). */
  private followFailures = 0;
  private healthFailures = 0;
  private interrupting = false;
  private validations = new Map<string, AbortController>();
  private validationJobs = new Map<string, Promise<void>>();
  private validationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private errors = new Map<string, string>();

  constructor(
    readonly store: Store,
    readonly adapter: Adapter,
    readonly mode: Mode,
    readonly workspaceRoot: string,
    /** Liberar projetos em qualquer pasta do PC (AUTOPILOT_ANY_WORKSPACE=1). */
    readonly allowAnyWorkspace = false,
  ) {
    this.supervisor = new Supervisor(store, adapter, workspaceRoot, allowAnyWorkspace, mode === "opencode");
  }

  start() {
    this.stopping = false;
    for (const task of this.store.list()) {
      if (task.status === "verifying") {
        // Phase-aware restart: keep the verifier reference and the proofs; the
        // recovery decision (verify-only) is made by planResume, never by retry.
        const recoverable = this.full(task) && !task.stopRequested && !task.verifier?.manual;
        const reason = "Verificação interrompida por reinicialização. Continuar de onde parou repetirá somente a revisão; executor, resultado e provas serão preservados.";
        this.store.transaction(() => {
          if (!this.full(task) || task.stopRequested) this.store.paused = true;
          const current = this.store.get(task.id);
          const savedReview = current.resume?.review
             ? { invalid: current.resume.review.invalidReviews, transport: current.resume.review.transportErrors,
               collections: current.resume.review.evidenceCollections, collectionRounds: current.resume.review.collectionRounds ?? 0 }
             : { invalid: 0, transport: 0, collections: 0, collectionRounds: 0 };
          this.store.update(task.id, {
            status: task.stopRequested ?? "paused", stopRequested: null, recoverable, reason,
            resume: buildCheckpoint(current, "verification", "service_restart", { review: savedReview,
              revision: current.resume?.basis?.revision, summary: current.resume?.basis?.validationSummary }),
          });
          this.store.event(task.id, reason, "warning");
        });
        if (task.verifier && task.mode === this.mode
          && !["sending", "sent"].includes(task.verifier.dispatch))
          void this.adapter.interrupt(this.verifierSession(task)).catch(() => {});
      } else if (task.status === "validating") {
        const full = task.autonomy !== "supervised" && !task.stopRequested;
        this.store.transaction(() => {
          if (!full) this.store.paused = true;
          const current = this.store.get(task.id);
          this.store.update(task.id, {
            status: task.stopRequested ?? "paused", stopRequested: null, recoverable: full,
            reason: full
              ? "Validação interrompida por reinicialização; a recuperação automática repetirá somente o comando autorizado."
              : "Validação interrompida por reinicialização. Confira os processos antes de liberar a fila.",
            resume: buildCheckpoint(current, "validation", "service_restart"),
          });
          this.store.event(task.id, "Checkpoint recuperado; comando de validação não foi repetido.", "warning");
        });
      } else if (task.status === "running") {
        this.store.event(task.id, "Recuperando sessão existente sem reenviar o objetivo.");
      }
    }
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => void this.tick(), 2_000);
    void this.tick();
  }

  async shutdown() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    // Pause only the active task. A normal shutdown must not persist a
    // global queue pause that silently blocks pending work after restart.
    for (const task of this.store.list()) {
      if (activeTask(task)) {
        try {
          this.stopTask(task.id, "paused");
          // Shutdown não é decisão do usuário: no restart a autonomia retoma.
          // Fases finais (validação/verificação) são reconciliadas por fase via
          // checkpoint; só a execução voltará à fila automaticamente.
          if (task.autonomy !== "supervised" && task.status === "running") this.store.update(task.id, { recoverable: true });
        } catch { /* already settled */ }
      }
    }
    for (const controller of this.validations.values()) controller.abort();
    await this.tickPromise;
    await this.supervisor.shutdown();
    // The persistent stop intent is reconciled on restart if the server is unavailable.
    for (const task of this.store.list().filter(t => t.status === "running" && t.mode === this.mode)) {
      try { await this.adapter.interrupt(task); } catch { /* persisted intent remains */ }
    }
    await Promise.allSettled(this.validationJobs.values());
  }

  stopTask(id: string, target: "paused" | "cancelled" = "cancelled") {
    const task = this.store.get(id);
    if (task.stopRequested === "cancelled") target = "cancelled";
    if (["completed", "cancelled", "failed"].includes(task.status)) throw new HttpError(409, "A tarefa já foi encerrada.");
    this.store.transaction(() => {
      if (task.status === "pending" || (task.status === "paused" && !task.stopRequested)) {
        this.store.update(id, { status: target, providerWait: undefined, recoverable: false, nextAttemptAt: null, reason: target === "paused" ? "Pausada pelo usuário." : "Cancelada pelo usuário." });
      } else {
        this.store.update(id, { stopRequested: target, recoverable: false, nextAttemptAt: null, reason: "Interrupção solicitada; aguardando confirmação." });
      }
      this.store.event(id, target === "paused" ? "Pausa solicitada." : "Cancelamento solicitado.", "warning");
    });
    this.validations.get(id)?.abort();
  }

  pauseAll() {
    this.supervisor.pauseAll();
    this.store.transaction(() => {
      this.store.paused = true;
      for (const task of this.store.list()) {
        if (activeTask(task)) this.stopTask(task.id, "paused");
      }
      this.store.event(null, "Parada global: fila suspensa e interrupção solicitada às tarefas ativas.", "warning");
    });
  }

  resumeQueue() {
    this.store.transaction(() => {
      this.store.paused = false;
      this.store.event(null, "Fila liberada. Tarefas interrompidas exigem nova tentativa explícita.");
    });
  }

  retry(id: string) {
    const task = this.store.get(id);
    if (task.providerWait) throw new HttpError(409, "A tarefa está aguardando o provedor. Suspenda a retomada automática antes de alterar a execução.");
    if (!["failed", "paused"].includes(task.status) || task.stopRequested) throw new HttpError(409, "Aguarde o encerramento antes de tentar novamente.");
    if (task.maxAttempts > 0 && task.attempt >= task.maxAttempts) throw new HttpError(409, "Limite de tentativas atingido.");
    if (task.mode !== this.mode) throw new HttpError(409, "Esta tarefa pertence a outro modo de execução.");
    // Retry manual é uma nova autorização: zera ciclos e orçamento acumulado.
    this.prepareRetry(task, 0, true);
    this.store.event(id, `Nova tentativa autorizada. Sessão anterior: ${task.sessionId ?? "nenhuma"}.`);
  }

  async updateSelection(id: string, selection: SelectionEdit): Promise<Task> {
    const task = this.store.get(id);
    if (task.providerWait) throw new HttpError(409, "A tarefa está aguardando o provedor. Suspenda a retomada automática antes de alterar a execução.");
    const validate = this.adapter.validateSelection?.bind(this.adapter);
    if (task.mode !== "opencode" || task.mode !== this.mode || !validate) {
      throw new HttpError(409, "Esta tarefa não permite alterar seleção de modelos.");
    }
    if (task.status === "cancelled" || (task.status === "completed" && !task.instructionsReady)) {
      throw new HttpError(409, "A tarefa já foi encerrada.");
    }
    if (task.stopRequested) throw new HttpError(409, "A tarefa está sendo interrompida.");
    if (task.status === "verifying") throw new HttpError(409, "Aguarde o verificador ou pause a tarefa para mudar a seleção.");
    if (this.stopping || this.tickPromise) throw new HttpError(409, "O Autopilot está executando um ciclo; tente novamente em instantes.");

    const checkCurrent = () => {
      const current = this.store.get(id);
      if (this.stopping || current.stopRequested || current.status !== task.status || current.sessionId !== task.sessionId
        || current.missionRules !== task.missionRules || current.instructionsReady !== task.instructionsReady || current.attempt !== task.attempt || current.cycles !== task.cycles) {
        throw new HttpError(409, "A tarefa mudou durante a alteração da seleção.");
      }
    };
    const work = Promise.resolve().then(async () => {
      const pick = (key: "model" | "agent" | "verifierModel") =>
        selection[key] === undefined ? task[key] : selection[key];
      const parsed = selectionEditSchema.safeParse({
        model: pick("model"), agent: pick("agent"), verifierModel: pick("verifierModel"),
        subagents: selection.subagents ?? task.subagents ?? [],
        subagentModels: selection.subagentModels ?? task.subagentModels ?? [],
        maxParallelSubagents: selection.maxParallelSubagents ?? task.maxParallelSubagents ?? 3,
      });
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0].message);
      const input = parsed.data;
      if (task.sessionId && (input.model === null || input.agent === null)) {
        throw new HttpError(400, "Não é possível remover o modelo/agente de uma sessão ativa; escolha outro modelo.");
      }
      const model = input.model ?? undefined, agent = input.agent ?? undefined;
      const verifierModel = input.verifierModel ?? undefined;
      if (task.missionRules && !verifierModel)
        throw new HttpError(409, "Desative a matriz na aba Progresso antes de remover o revisor.");
      const subagents = [...new Set(input.subagents)], subagentModels = input.subagentModels ?? [];
      const merged: TaskSelection = { model, agent, verifierModel, subagents, subagentModels, maxParallelSubagents: input.maxParallelSubagents };
      try {
        const orchestrator = { model, agent, subagents, subagentModels };
        await validate(orchestrator, task.workspace);
        for (const item of subagentModels) await validate({ model: item.model }, task.workspace);
        if (verifierModel) await validate({ model: verifierModel }, task.workspace);
      } catch (error) {
        if (error instanceof ConfigurationError) throw new HttpError(400, error.message);
        throw error;
      }
      checkCurrent();
      if (task.sessionId && (task.status === "running" || task.status === "validating")
        && this.adapter.switchSelection && (model !== task.model || agent !== task.agent)) {
        try {
          await this.adapter.switchSelection(task, { ...(model && { model }), ...(agent && { agent }) });
        } catch (error) {
          if (error instanceof ConfigurationError) throw new HttpError(400, error.message);
          throw new HttpError(502, "Falha ao aplicar o modelo na sessão atual; tente novamente.");
        }
        checkCurrent();
      }
      const labels = { model: "modelo", agent: "agente", verifierModel: "verificador", subagents: "subagentes",
        subagentModels: "modelos dos subagentes", maxParallelSubagents: "paralelismo" };
      const describe = (value: TaskSelection[keyof TaskSelection]) => Array.isArray(value)
        ? value.map(item => typeof item === "string" ? item : `${item.agent}: ${item.model}`).join(", ") || "nenhum"
        : value ?? "padrão";
      const changes = (Object.keys(labels) as (keyof TaskSelection)[])
        .filter(key => describe(task[key]) !== describe(merged[key]))
        .map(key => `${labels[key]}: ${describe(task[key])} → ${describe(merged[key])}`);
      return this.store.transaction(() => {
        const updated = this.store.update(id, { ...merged,
          ...(input.verifierModel !== task.verifierModel ? { verifierPageQueue: [], verifierIndexOffset: 0,
            verifierDeliveredPageIds: [], verifierDeliveredPages: [], verifierRequiredPageIds: [], verifierIndexComplete: false,
            verifierEvidenceBlocked: false, verifierContextRevision: undefined,
            verifierDispatchContextHash: undefined } : {}) });
        this.store.event(id, `Seleção de modelos atualizada pelo usuário: ${changes.join("; ") || "sem alterações"}; sessão e consumo preservados. Subagentes/verificador valem a partir do próximo ciclo/etapa.`);
        return updated;
      });
    });
    this.tickPromise = work.then(() => {}, () => {});
    try { return await work; } finally { this.tickPromise = undefined; }
  }

  updateLimits(id: string, limits: Partial<TaskLimits>) {
    const task = this.store.get(id);
    if (task.status === "cancelled" || (task.status === "completed" && !task.instructionsReady)) throw new HttpError(409, "A tarefa já foi encerrada.");
    const updated = this.store.transaction(() => {
      const next = this.store.update(id, limits);
      this.store.event(id, `Limites atualizados pelo usuário (0 = padrão para coletas, pareceres e transporte; demais ilimitados): ${Object.entries(limits).map(([key, value]) => `${key}=${value}`).join(", ")}. Consumo e sessão preservados.`);
      return next;
    });
    const controller = this.validations.get(id);
    if (controller) this.armValidationTimeout(updated, controller);
  }

  addInstructions(id: string, text: string, fileName = "") {
    const task = this.store.get(id);
    if (task.status === "cancelled" || task.mode !== "opencode" || task.mode !== this.mode || !this.adapter.continue) {
      throw new HttpError(409, "Esta tarefa não permite adicionar instruções.");
    }
    const queue = task.instructionsQueue ?? [];
    if (queue.length >= 100) throw new HttpError(409, "Limite de 100 blocos de instruções por tarefa atingido.");
    const item = { id: randomUUID(), text, fileName, status: "pending" as const, createdAt: Date.now() };
    this.store.transaction(() => {
      this.store.update(id, {
        instructionsQueue: [...queue, item],
        ...(task.status === "completed" ? { instructionsReady: true, reason: "Instruções adicionais aguardando execução nesta mesma sessão." } : {}),
      });
      this.store.event(id, "Novas instruções adicionadas à tarefa atual; serão executadas após a etapa em andamento.");
    });
    return item;
  }

  cancelInstructions(id: string, instructionId: string) {
    const task = this.store.get(id);
    const queue = task.instructionsQueue ?? [];
    if (!queue.some(item => item.id === instructionId && item.status === "pending")) {
      throw new HttpError(409, "Somente instruções ainda na fila podem ser removidas.");
    }
    const updated = queue.map(item => item.id === instructionId ? { ...item, status: "cancelled" as const } : item);
    this.store.update(id, { instructionsQueue: updated, instructionsReady: task.instructionsReady && updated.some(item => item.status === "pending") });
    this.store.event(id, "Bloco de instruções pendentes removido pelo usuário.");
  }

  /** Completion belongs to one instruction batch, not necessarily the entire task. */
  private completeStage(task: Task, reason: string, validationOutput = task.validationOutput) {
    this.store.transaction(() => {
      const current = this.store.get(task.id);
      const queue = (current.instructionsQueue ?? []).map(item => item.status === "running"
        ? { ...item, status: "completed" as const, completedAt: Date.now(), result: current.result, validationOutput }
        : item);
      const ready = queue.some(item => item.status === "pending");
      this.store.update(task.id, {
        status: "completed", reason: ready ? "Etapa concluída; próximas instruções aguardando nesta mesma sessão." : reason,
        validationOutput, instructionsQueue: queue, instructionsReady: ready, instructionAwaitingActivity: false,
        resume: null,
      });
      this.store.event(task.id, ready ? "Etapa concluída. A próxima instrução será enviada à mesma sessão." : "Resultado salvo.");
    });
  }

  private async startNextInstructions(task: Task) {
    try {
      await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
      const snapshot = await this.adapter.inspect(task);
      const current = this.store.get(task.id);
      if (this.store.paused || this.stopping || current.stopRequested || !current.instructionsReady
        || !["completed", "paused"].includes(current.status)) return;
      if (snapshot.active) return;
      if (!snapshot.received || !current.sessionId) {
        this.store.transaction(() => {
          this.store.update(task.id, {
            status: "paused", recoverable: false,
            reason: "Sessão anterior indisponível; instruções adicionais preservadas.",
            resume: buildCheckpoint(current, "next_instructions", "session_missing"),
          });
          this.store.event(task.id, "Sessão anterior indisponível; instruções adicionais preservadas.", "warning");
        });
        return;
      }
      const item = current.instructionsQueue?.find(entry => entry.status === "pending");
      if (!item) return;
      const observed = this.store.update(task.id, {
        ...consumption(current, snapshot),
      });
      const maxCycles = this.maxCycles(observed);
      const limit = this.limit(observed, true)
        || (maxCycles > 0 && (observed.cycles ?? 0) >= maxCycles ? "Limite de ciclos atingido." : undefined);
      if (limit) {
        this.store.transaction(() => {
          this.store.update(task.id, {
            status: "paused", recoverable: false,
            reason: `${limit} Edite os limites e retome para iniciar as próximas instruções.`,
            resume: buildCheckpoint(current, "next_instructions", "limit"),
          });
          this.store.event(task.id, `${limit} Instruções adicionais aguardam limites maiores.`, "warning");
        });
        return;
      }
      const hasPreviousBatch = current.instructionsQueue?.some(entry => entry.status === "completed");
      this.store.transaction(() => {
        this.store.update(task.id, {
          status: "running", instructionsReady: false, recoverable: false, verifier: undefined, missionRules: undefined,
          instructionsQueue: current.instructionsQueue!.map(entry => entry.id === item.id
            ? { ...entry, status: "running", startedAt: Date.now() } : entry),
          ...(!hasPreviousBatch ? { initialResult: current.result, initialValidationOutput: current.validationOutput } : {}),
          result: "", validationOutput: "", lastActivityAt: Date.now(), activityKey: snapshot.activityKey,
          cycles: (current.cycles ?? 0) + 1, instructionDispatch: "prepared", instructionAwaitingActivity: true, cycleSent: true,
          reason: "Enviando próximas instruções à mesma sessão.",
          resume: null,
        });
        this.store.event(task.id, "Próximas instruções preparadas na tarefa e sessão atuais.");
      });
    } catch {
      this.error(task, "Não foi possível iniciar as instruções adicionais; contexto preservado, nova tentativa no próximo ciclo.");
    }
  }

  private async deliverInstructions(task: Task) {
    const item = task.instructionsQueue?.find(entry => entry.status === "running");
    if (!item || !this.adapter.continue) return;
    try {
      await this.adapter.continue(task,
        `NOVAS INSTRUÇÕES DO USUÁRIO PARA ESTA MESMA TAREFA${item.fileName ? ` (${item.fileName})` : ""}:\n\n${item.text}\n\nA etapa anterior terminou. Execute agora este novo escopo na mesma sessão, aproveitando o histórico e os arquivos existentes. Confira o estado atual, implemente e valide. Os limites e as fronteiras originais continuam valendo. Responda AUTOPILOT_DONE quando este bloco estiver concluído e verificado, ou AUTOPILOT_CONTINUE se houver pendências.`);
      this.store.update(task.id, { instructionDispatch: "sent" });
      this.store.event(task.id, "Instruções adicionais entregues à mesma sessão.");
      this.errors.delete(task.id);
    } catch {
      // Retain the same persisted cycle/prompt ID for idempotent retry, including after restart.
      this.error(task, "Entrega das novas instruções não confirmada; reconciliando com o mesmo ID, sem criar outra tarefa ou sessão.");
    }
  }

  /** Explicit user action: another 8h in the same session, with cost preserved. */
  async resumeLongRunning(id: string) {
    return this.resumeTask(id, true);
  }

  async resumeTask(id: string, longRunning = false) {
    if (this.phaseBusy) throw new HttpError(409, "Retomada em andamento.");
    return this.resumeSession(id, longRunning);
  }

  private async resumeSession(id: string, longRunning = false) {
    if (this.stopping || this.tickPromise) throw new HttpError(409, "Aguarde a sincronização da fila e tente novamente.");
    const task = this.store.get(id);
    if (task.providerWait) throw new HttpError(409, "A tarefa está aguardando o provedor. Suspenda a retomada automática antes de alterar a execução.");
    if (task.status !== "paused" || task.stopRequested || task.dispatch !== "sent" || !task.sessionId) {
      throw new HttpError(409, "É necessário uma sessão pausada com interrupção confirmada.");
    }
    if (task.mode !== "opencode" || task.mode !== this.mode || !this.adapter.continue) {
      throw new HttpError(409, "Esta tarefa não permite retomar a sessão no modo atual.");
    }
    if (this.store.paused || this.store.list().some(t => activeTask(t) || t.stopRequested)) {
      throw new HttpError(409, "Libere a fila e aguarde a tarefa ativa antes de retomar.");
    }
    // Own the scheduler slot throughout inspection/send: ticks cannot complete
    // the old response or start another task while resume is in flight.
    const work = (async () => {
      await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
      const snapshot = await this.adapter.inspect(task);
      if (snapshot.active) throw new HttpError(409, "A sessão ainda está ativa no OpenCode.");
      if (!snapshot.received) throw new HttpError(409, "A sessão anterior não foi encontrada ou sua entrega não está confirmada.");
      const current = this.store.get(id);
      if (current.generation !== task.generation || current.status !== "paused" || current.stopRequested || this.store.paused || this.stopping) {
        throw new HttpError(409, "A tarefa ou a fila mudou durante a retomada.");
      }
      const { tokens, costUsd } = consumption(current, snapshot);
      if (current.maxCostUsd > 0 && (current.spentCostUsd ?? 0) + costUsd >= current.maxCostUsd) {
        throw new HttpError(409, "O limite de custo configurado foi atingido.");
      }
      if (!longRunning && current.maxTokens > 0 && (current.spentTokens ?? 0) + tokens >= current.maxTokens) {
        throw new HttpError(409, "Edite o limite de tokens antes de retomar.");
      }
      if (!longRunning && this.maxCycles(current) > 0 && (current.cycles ?? 0) >= this.maxCycles(current)) {
        throw new HttpError(409, "Edite o limite de ciclos antes de retomar.");
      }
      // A retomada clássica/8h não contorna a decisão de divergência: entrega
      // terminal com divergência ou recorrência decidida pausa com a decisão
      // de fase, sem revalidar, revisar ou chamar o executor por conta própria.
      const lastValidation = current.lastValidation;
      const diverged = !!lastValidation?.divergedDuring
        && lastValidation.attempt === current.attempt
        && lastValidation.deliveryHash === hashText(current.result);
      if (completionSignal(current.result) === "done"
        && (diverged || current.revalidation?.decided)
        && current.resume?.resumePhase !== "execution") {
        const delta = lastValidation?.deltaAB ? formatValidationDelta(lastValidation.deltaAB) : "";
        const reason = current.revalidation?.decided
          ? `Comando passou. O projeto mudou durante a validação.${delta ? ` Arquivos: ${delta}.` : ""} A mesma divergência se repetiu; a revisão segue bloqueada. Use Conferir estado para liberar uma única revalidação explícita.`
          : `Comando passou. O projeto mudou durante a validação.${delta ? ` Arquivos: ${delta}.` : ""} A revisão segue bloqueada; use Conferir estado.`;
        this.store.transaction(() => {
          const settled = this.store.get(id);
          this.store.update(id, {
            status: "paused", recoverable: false, reason,
            resume: buildCheckpoint(settled, "reconciliation", "validation_diverged",
              { revision: settled.resume?.basis?.revision }),
          });
          this.store.event(id, reason, "warning");
        });
        return;
      }
      // Preserve the verifier reference when the phase-aware path below will
      // repeat only the review: budgets (rounds/counters) must survive, and the
      // stale reviewer session stays interruptible.
      const willResumeVerification = completionSignal(current.result) === "done"
        && ["validation", "verification", "confirmation"].includes(current.resume?.resumePhase ?? "")
        && !!current.verifierModel;
      const resumed = this.store.transaction(() => {
        const next = this.store.update(id, {
          ...(longRunning ? { maxTokens: 0, maxRuntimeMinutes: 480, maxCycles: (current.cycles ?? 0) + 100, autonomy: "full" as const } : {}),
          startedAt: Date.now(), lastActivityAt: Date.now(),
          tokens, costUsd, nextAttemptAt: null,
          ...(!current.verifier?.verdict && !willResumeVerification ? { verifier: undefined } : {}),
          recoverable: false, confirmationPending: false,
        });
        this.store.event(id, longRunning
          ? "Retomada de longa duração autorizada: mais 8h na mesma sessão, sem teto de tokens, até 100 novos ciclos; limite de custo e consumo preservados."
          : "Retomada autorizada na mesma sessão, com os limites atuais e novo prazo de execução. Consumo acumulado preservado.");
        return next;
      });
      if (resumed.instructionsReady) {
        await this.startNextInstructions(resumed);
        return;
      }
      if (resumed.instructionDispatch === "prepared") {
        this.store.update(id, { status: "running" });
        return;
      }
      // Phase-aware resume: with a confirmed delivery and valid proofs, the
      // remaining work is review/validation — never another executor cycle.
      const phase = resumed.resume?.resumePhase;
      const terminal = completionSignal(resumed.result) === "done";
      const proofValid = this.validationProofValid(resumed);
      if (terminal && phase && ["validation", "verification", "confirmation", "reconciliation"].includes(phase)) {
        if (resumed.resume?.pauseCode === "runtime_policy_changed" && !resumed.validationCommand)
          throw new HttpError(409, "Configure uma validação após alterar os arquivos de execução.");
        if (resumed.validationCommand && !proofValid) {
          this.store.event(id, "Retomada por fase: revalidando o necessário antes de revisar (executor preservado).");
          await this.beginValidation(this.store.get(id));
          return;
        }
        if (resumed.verifierModel && resumed.verifier?.verdict !== "approved") {
          this.store.event(id, "Retomada por fase: repetindo somente a revisão independente (executor preservado).");
          await this.resumeVerification(id, true, !this.full(resumed));
          return;
        }
        if (!resumed.verifierModel) {
          if (resumed.validationCommand) {
            const plan = await this.resumePlan(id);
            if (!plan.validationValid || plan.workspaceChanged !== false || plan.workspaceError
              || this.store.get(id).generation !== resumed.generation)
              throw new HttpError(409, "Prova obsoleta; valide a entrega atual.");
          }
          this.store.event(id, "Retomada por fase: entrega e validação válidas sem verificador configurado; concluindo pelo caminho central.");
          const settled = this.store.get(id);
          this.completeStage(settled, "Retomada por fase: provas válidas e conclusão confirmada.", resumed.validationOutput);
          return;
        }
      }
      await this.sendCycle(resumed, longRunning ? "retomada de longa duração" : "retomada da sessão",
        (longRunning ? "O usuário autorizou continuar o objetivo por até mais 8 horas, sem teto de tokens, mantendo o limite de custo. " : "O usuário autorizou retomar o objetivo com os limites configurados no Autopilot. ")
        + "Retome nesta mesma sessão a partir do estado atual do projeto, aproveitando o trabalho já feito. Implemente, teste e corrija até concluir. Encerre quando o objetivo estiver pronto e verificado com AUTOPILOT_DONE; se faltar trabalho, AUTOPILOT_CONTINUE e as pendências. As fronteiras originais de workspace e ações autorizadas continuam valendo.");
    })();
    this.tickPromise = work;
    try { await work; } finally { this.tickPromise = undefined; }
  }

  private full(task: Task): boolean {
    return this.mode === "opencode" && task.autonomy !== "supervised";
  }

  private maxCycles(task: Task): number {
    return Math.max(0, task.maxCycles ?? task.maxAttempts);
  }

  private retryContext(task: Task): string {
    // Redigir ANTES de truncar: cortar primeiro poderia separar o rótulo
    // (`api_key=`) do valor e deixar o segredo reconhecível sem contexto.
    // O armazenamento privado original (prova/hashes) não é mutado.
    const parts = [
      task.reason ? `Motivo do encerramento anterior: ${redact(task.reason)}` : "",
      task.result ? `Resultado parcial anterior:\n${redact(task.result).slice(-4000)}` : "",
      task.validationOutput ? `Saída da validação anterior:\n${redact(task.validationOutput).slice(-4000)}` : "",
    ].filter(Boolean);
    return redact(parts.join("\n\n")).slice(-8000);
  }

  /** Arquiva a tentativa e recoloca na fila (manual ou automática com backoff). */
  private prepareRetry(task: Task, delayMs: number, manual = false) {
    this.store.transaction(() => {
      this.store.db.prepare("INSERT OR REPLACE INTO attempts VALUES (?, ?, ?)").run(task.id, task.attempt, JSON.stringify(task));
      this.store.update(task.id, {
        status: "pending", cycleSent: false, providerWait: undefined, providerFailures: 0, sessionId: null, promptId: null, dispatch: "prepared",
        verifier: undefined, verifierUsage: undefined,
        startedAt: null, lastActivityAt: null, activityKey: "", tokens: 0, costUsd: 0,
        result: "", validationOutput: "", stopRequested: null, recoverable: false, confirmationPending: false,
        instructionDispatch: undefined, instructionAwaitingActivity: false,
        retryContext: this.retryContext(task),
        resume: null, lastValidation: undefined, revalidation: undefined,
        nextAttemptAt: delayMs > 0 ? Date.now() + delayMs : null,
        reason: delayMs > 0 ? `Nova tentativa automática em ${Math.round(delayMs / 1000)}s.` : "",
        ...(manual ? { consecutiveSessionFailures: 0, cycles: 0, spentTokens: 0, spentCostUsd: 0 } : {
          spentTokens: (task.spentTokens ?? 0) + task.tokens,
          spentCostUsd: (task.spentCostUsd ?? 0) + task.costUsd,
        }),
      });
    });
    this.errors.delete(task.id);
  }

  /** Falha recuperável: retry automático com backoff, ou falha final. */
  private autoRetryOrFail(task: Task, reason: string): boolean {
    if (!this.full(task) || (task.maxAttempts > 0 && task.attempt >= task.maxAttempts)) return false;
    const delay = Math.min(60_000, 5_000 * 2 ** Math.max(0, task.attempt - 1));
    const current = this.store.update(task.id, { reason });
    this.prepareRetry(current, delay);
    this.store.event(task.id,
      `Autonomia total: tentativa ${task.attempt} falhou (${reason}) Nova tentativa automática em ${Math.round(delay / 1000)}s, sem aguardar o usuário.`,
      "warning");
    return true;
  }

  /** Envia um ciclo de continuação/reparo/nudge para a mesma sessão. */
  private async sendCycle(task: Task, kind: string, text: string, afterWait = false): Promise<boolean> {
    const maxCycles = this.maxCycles(task);
    if (!this.adapter.continue || (maxCycles > 0 && (task.cycles ?? 0) >= maxCycles)) return false;
    const updated = this.store.transaction(() => {
      const next = this.store.update(task.id, {
        status: "running", stopRequested: null, recoverable: false,
        cycleSent: true, providerWait: undefined,
        ...(afterWait ? { instructionAwaitingActivity: true } : {}),
        cycles: (task.cycles ?? 0) + 1, lastActivityAt: Date.now(),
        reason: `Autonomia total: ${kind} (ciclo ${(task.cycles ?? 0) + 1}/${maxCycles || "ilimitado"}).`,
      });
      this.store.event(task.id, `Autonomia total: ${kind} enviado à mesma sessão (ciclo ${next.cycles}/${maxCycles || "ilimitado"}).`);
      return next;
    });
    try {
      // Última barreira antes do modelo: nenhum ciclo (reparo, continuação,
      // empurrão) entrega padrão reconhecível de cookie/chave ao executor.
      await this.adapter.continue(updated, redact(text));
      return true;
    } catch {
      const current = this.store.get(task.id);
      if (current.stopRequested) return true;
      if (afterWait) {
        this.store.update(task.id, { stopRequested: "paused", recoverable: false,
          reason: "Retomada do provedor sem confirmação de envio. Confira a sessão antes de prosseguir.",
          resume: buildCheckpoint(current, "execution", "delivery_unconfirmed") });
        this.store.event(task.id, "Envio incerto após a espera. Reenvio bloqueado.", "warning");
        return true;
      }
      this.store.transaction(() => {
        this.store.update(task.id, {
          stopRequested: "paused", recoverable: true,
          reason: "Falha ao enviar continuação automática; recuperação automática pendente.",
          resume: buildCheckpoint(current, "execution", "send_failure"),
        });
        this.store.event(task.id, "Falha ao enviar continuação automática; recuperação automática pendente.", "warning");
      });
      return true;
    }
  }

  private error(task: Task, message: string) {
    if (this.errors.get(task.id) !== message) {
      this.errors.set(task.id, message);
      this.store.event(task.id, message, "error");
    }
  }

  private limit(task: Task, awaitingInput = false): string | undefined {
    const now = Date.now();
    if (task.maxRuntimeMinutes > 0 && task.startedAt && now - task.startedAt >= task.maxRuntimeMinutes * 60_000) return "Limite de tempo atingido.";
    // Orçamento é da tarefa inteira, somando tentativas anteriores: retry
    // automático não pode multiplicar o gasto autorizado.
    if (task.maxTokens > 0 && (task.spentTokens ?? 0) + task.tokens >= task.maxTokens) return "Limite de tokens observado.";
    if (task.maxCostUsd > 0 && (task.spentCostUsd ?? 0) + task.costUsd >= task.maxCostUsd) return "Limite de custo observado.";
    // Waiting for the user's authorization is not agent inactivity: the
    // idle clock must not interrupt a session blocked on a human decision.
    if (task.idleTimeoutMinutes > 0 && !awaitingInput && task.status !== "validating" && task.status !== "verifying" && task.lastActivityAt
      && now - task.lastActivityAt >= task.idleTimeoutMinutes * 60_000) return "Limite de inatividade atingido.";
  }

  async tick() {
    if (this.tickPromise || this.phaseBusy || this.stopping) return;
    const work = this.runTick();
    this.tickPromise = work;
    try { await work; } finally { this.tickPromise = undefined; }
  }

  private async wakeProvider(task: Task) {
    const wait = task.providerWait!;
    const id = task.id;
    const unchanged = () => !this.store.paused && !this.stopping
      && this.store.get(id).generation === task.generation;
    const hold = (reason: string) => {
      if (!unchanged()) return;
      this.store.update(id, { providerWait: undefined, recoverable: false, reason });
      this.store.event(id, reason, "warning");
    };
    if (!this.full(task) || task.mode !== this.mode || task.confirmationPending || task.stopRequested
      || !task.resume || task.resume.generation !== task.generation || task.resume.attempt !== task.attempt
      || task.resume.resumePhase !== wait.phase || task.resume.executor.sessionId !== task.sessionId
      || task.resume.pauseCode !== "provider_" + wait.kind || !task.sessionId || wait.kind === "auth")
      return hold("A tarefa mudou durante a espera. Confira o estado antes de retomar.");
    const exceeded = this.limit(task, true);
    if (exceeded) return hold(exceeded);
    try {
      if (wait.phase === "verification") {
        if (task.verifier?.manual || !this.reviewResumable(task) || !task.resume.basis?.revision)
          return hold("A prova de revisão precisa ser conferida antes de retomar.");
        await this.resumeVerification(id, true, false, true);
        return;
      }
      await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
      const snapshot = await this.adapter.inspect(task);
      if (!unchanged()) return;
      if (snapshot.active || snapshot.awaitingInput || !snapshot.received || snapshot.exists === false
        || snapshot.outcome !== "failed" || snapshot.providerLimit?.kind !== wait.kind
        || snapshot.activityKey !== task.activityKey || task.dispatch !== "sent")
        return hold("A sessão mudou durante a espera. Confira o estado antes de retomar.");
      const observed = { ...task, ...consumption(task, snapshot) };
      const limit = this.limit(observed, true);
      if (limit) return hold(limit);
      if (!await this.sendCycle(observed, "retomada após espera pelo provedor",
        "A última resposta foi interrompida pelo provedor. Confira o que já foi feito nesta sessão. Continue apenas as pendências do objetivo autorizado, sem repetir ações concluídas. Valide antes de encerrar com AUTOPILOT_DONE.", true))
        hold("Não há ciclos disponíveis para retomar esta sessão.");
    } catch (error) {
      hold(error instanceof HttpError ? redact(error.message) : "Não foi possível confirmar a sessão após a espera. Confira o estado.");
    }
  }

  private async runTick() {
    const connectionBefore = `${this.connection.ok}:${this.connection.message}`;
    try {
      const active = this.store.list().find(t => activeTask(t) || t.stopRequested);
      if (active) {
        if (active.mode !== this.mode) {
          this.connection = { ok: false, message: `Há uma sessão ${active.mode} pendente. Reinicie nesse modo para reconciliá-la.` };
          return;
        }
        await this.follow(active);
        return;
      }
      if (await this.supervisor.tick()) return;
      try {
        const message = await this.adapter.health();
        this.healthFailures = 0;
        this.connection = { ok: true, message };
      } catch {
        // Serviço ocupado ou reiniciando: evita o pisca-pisca no painel.
        this.healthFailures++;
        // Hysteresis only preserves a previously healthy state; it must
        // not report "connected" before the first successful check.
        this.connection = this.healthFailures < 3 && this.connection.ok
          ? { ok: true, message: "Verificando o OpenCode…" }
          : { ok: false, message: "OpenCode indisponível. Verifique o serviço e a configuração." };
        return;
      }
      if (this.store.paused) return;
      const waiting = this.store.list().find(t => t.mode === this.mode && t.status === "paused"
        && t.providerWait && (t.providerWait.until <= Date.now() || this.limit(t, true))
        && !this.supervisor.blocksWorkspace(t.workspace));
      if (waiting) {
        await this.wakeProvider(waiting);
        return;
      }
      // Pausas recuperáveis (entrega/conexão/shutdown/validação interrompida)
      // voltam sozinhas na autonomia total — agora pela decisão de fase: fases
      // finais repetem a fase (validação/revisão), nunca abrem outra sessão.
      for (const task of this.store.list()) {
        if (!(task.status === "paused" && !task.providerWait && task.recoverable && this.full(task)
          && !task.confirmationPending
          && (task.maxAttempts === 0 || task.attempt < task.maxAttempts))) continue;
        const phase = task.resume?.resumePhase;
        if (phase === "validation") {
          this.store.update(task.id, { recoverable: false });
          this.store.event(task.id, "Autonomia total: repetindo somente o comando de validação autorizado após recuperação.", "warning");
          await this.beginValidation(this.store.get(task.id));
          return;
        }
        if (phase === "verification") {
          this.store.update(task.id, { recoverable: false });
          if (!this.reviewResumable(task)) {
            // Never turn an uncertain review into a retry/new session: the
            // operator decides with the phase preview.
            this.store.event(task.id, "Retomada por fase: a revisão não pode ser repetida automaticamente; decida na prévia de retomada.", "warning");
            continue;
          }
          this.store.event(task.id, "Autonomia total: repetindo somente a revisão independente após recuperação.", "warning");
          try {
            await this.resumeVerification(task.id, true, false);
          } catch (error) {
            this.store.event(task.id, `Retomada automática da revisão não foi possível: ${error instanceof HttpError ? error.message : "falha inesperada"}.`, "warning");
          }
          return;
        }
        this.prepareRetry(task, 0);
        this.store.event(task.id, "Autonomia total: tarefa recuperada automaticamente e recolocada na fila.", "warning");
      }
      const now = Date.now();
      const tasks = this.store.list();
      const additional = tasks.find(t => t.mode === this.mode && t.status === "completed" && t.instructionsReady);
      if (additional) {
        await this.startNextInstructions(additional);
        return;
      }
      const next = tasks
        .filter(t => t.status === "pending" && t.mode === this.mode && (!t.nextAttemptAt || t.nextAttemptAt <= now))
        .filter(t => !this.supervisor.blocksWorkspace(t.workspace))
        .filter(t => !t.dependsOnTaskId || tasks.some(previous => previous.id === t.dependsOnTaskId && previous.mode === this.mode && previous.status === "completed" && !previous.instructionsReady))
        .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)[0];
      if (next) await this.launch(next);
    } finally {
      // Store writes already notify; broadcast here only when the
      // connection status itself changed, not on every 2s tick.
      if (`${this.connection.ok}:${this.connection.message}` !== connectionBefore) {
        this.store.onChange();
      }
    }
  }

  private async launch(task: Task) {
    let workspace: string;
    try {
      workspace = await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
    } catch {
      this.store.update(task.id, { status: "failed", reason: "Workspace indisponível ou fora da raiz autorizada." });
      return;
    }
    task = this.store.get(task.id);
    if (task.status !== "pending" || this.store.paused) return;
    let previousTaskContext = task.previousTaskContext ?? "";
    if (task.dependsOnTaskId) {
      const previous = this.store.get(task.dependsOnTaskId);
      if (previous.status !== "completed" || previous.mode !== this.mode) return;
      previousTaskContext = [
        `Etapa anterior concluída: ${redact(previous.title)}`,
        `Objetivo anterior: ${redact(previous.objective).slice(0, 2000)}`,
        `Resultado público:\n${redact(previous.result).slice(-8000)}`,
        `Validação: ${redact(previous.reason)}\n${redact(previous.validationOutput).slice(-2000)}`,
      ].join("\n\n");
    }
    // IDs and intent are committed before any network call.
    task = this.store.transaction(() => {
      const running = this.store.update(task.id, {
        workspace,
        previousTaskContext,
        status: "running", attempt: task.attempt + 1, startedAt: Date.now(), lastActivityAt: Date.now(),
        nextAttemptAt: null, recoverable: false, reason: "", resume: null,
        sessionId: `ses_${randomUUID().replaceAll("-", "")}`,
        promptId: `msg_${randomUUID().replaceAll("-", "")}`,
      });
      this.store.event(task.id, `Tentativa ${running.attempt}/${running.maxAttempts || "ilimitado"} · criando sessão.`);
      return running;
    });
    try {
      await this.adapter.create(task);
      if (this.store.get(task.id).stopRequested || this.store.paused) return;
      task = this.store.update(task.id, { dispatch: "sending" });
      await this.adapter.send(task);
      this.store.transaction(() => {
        this.store.update(task.id, { dispatch: "sent" });
        this.store.event(task.id, "Objetivo entregue. Acompanhando a sessão.");
      });
    } catch (error) {
      const current = this.store.get(task.id);
      if (error instanceof ConfigurationError && !current.stopRequested) {
        // Unknown model/agent: retrying unchanged cannot fix it, and it is
        // not an unconfirmed delivery. Fail with the specific reason.
        this.store.transaction(() => {
          this.store.update(task.id, { status: "failed", stopRequested: null, reason: error.message });
          this.store.event(task.id, error.message, "error");
        });
        return;
      }
      this.store.transaction(() => {
        this.store.update(task.id, {
          stopRequested: current.stopRequested ?? "paused",
          recoverable: !current.stopRequested && this.full(current),
          reason: current.stopRequested ? current.reason : "Entrega não confirmada. Interrupção pendente; o objetivo não será reenviado.",
        });
        this.error(task, "Falha ao criar ou enviar à sessão. Reconciliando antes de liberar a fila.");
      });
    }
  }

  private async follow(task: Task) {
    const awaiting = task.reason.startsWith("Aguardando autorização") || task.instructionDispatch === "prepared";
    const limit = this.limit(task, awaiting);
    if (!limit && !task.stopRequested && task.instructionDispatch === "prepared") {
      await this.deliverInstructions(task);
      return;
    }
    // Inatividade na autonomia total vira um empurrão, não uma pausa:
    // só pausa quando os ciclos acabam ou o limite é de orçamento/tempo.
    if (limit === "Limite de inatividade atingido." && !task.stopRequested
      && task.status === "running" && this.full(task) && !task.instructionAwaitingActivity) {
      const nudged = await this.sendCycle(task, "empurrão por inatividade",
        "Você ficou inativo sem concluir o objetivo. Continue agora, sem aguardar o usuário: retome de onde parou, decida o que faltar, implemente, teste e corrija até concluir. Termine com AUTOPILOT_DONE somente quando estiver totalmente feito e verificado; se ainda faltar algo, termine com AUTOPILOT_CONTINUE e o que falta.");
      if (nudged) return;
    }
    if (limit && !task.stopRequested) {
      task = this.store.transaction(() => {
        const updated = this.store.update(task.id, {
          stopRequested: "paused", recoverable: false, reason: limit,
          resume: buildCheckpoint(task, "execution", "limit"),
        });
        this.store.event(task.id, limit, "warning");
        return updated;
      });
      this.validations.get(task.id)?.abort();
    }
    if (task.status === "validating" || task.status === "verifying" || this.validationJobs.has(task.id)) return;
    try {
      if (task.stopRequested) {
        this.interrupting = true;
        await this.adapter.interrupt(task);
        this.interrupting = false;
        const snapshot = await this.adapter.inspect(task);
        if (snapshot.active) return;
        const current = this.store.get(task.id);
        const status = current.stopRequested ?? task.stopRequested;
        this.store.transaction(() => {
          // Preserve a phase checkpoint captured earlier (e.g. a manual pause
          // during review); only write a fresh execution-phase checkpoint when
          // the task has none yet.
          this.store.update(task.id, {
            status, stopRequested: null, ...consumption(current, snapshot),
            result: snapshot.result ? redact(snapshot.result) : current.result,
            reason: current.reason === "Interrupção solicitada; aguardando confirmação."
              ? status === "cancelled" ? "Cancelada pelo usuário." : "Pausada pelo usuário."
              : current.reason,
            ...(current.resume ? {} : {
              resume: buildCheckpoint(current, "execution", status === "cancelled" ? "user_cancel" : "user_pause"),
            }),
          });
          this.store.event(task.id, "Interrupção confirmada.");
        });
        return;
      }
      const snapshot = await this.adapter.inspect(task);
      if (this.followFailures > 1) this.store.event(task.id, "Conexão com o OpenCode restabelecida.");
      this.followFailures = 0;
      this.connection = { ok: true, message: this.mode === "demo" ? "Simulador local · sem consumo de IA" : "OpenCode V2 conectado" };
      const current = this.store.get(task.id);
      const activityChanged = snapshot.activityKey !== task.activityKey;
      // While blocked on the user, renew the idle clock periodically
      // (not on every tick, to avoid constant writes and broadcasts).
      const renewIdleClock = snapshot.awaitingInput
        && (!current.lastActivityAt || Date.now() - current.lastActivityAt > 30_000);
      task = this.store.update(task.id, {
        ...consumption(current, snapshot),
        // Persist the public partial result on every snapshot; never erase it
        // when a later page has no assistant text yet.
        result: snapshot.result ? redact(snapshot.result) : current.result,
        ...(activityChanged ? { activityKey: snapshot.activityKey } : {}),
        ...(activityChanged || renewIdleClock ? { lastActivityAt: Date.now() } : {}),
        ...(snapshot.received ? { dispatch: "sent" as const } : {}),
        reason: current.stopRequested ? current.reason
          : snapshot.awaitingInput ? "Aguardando autorização ou resposta no OpenCode." : "",
      });
      // A cancellation can arrive while requests are in flight.
      if (task.stopRequested) return;
      if (task.instructionAwaitingActivity) {
        if (!activityChanged && !snapshot.active) return;
        task = this.store.update(task.id, { instructionAwaitingActivity: false });
      }
      if (snapshot.turnUnconfirmed) {
        const reason = "Falha sem vínculo confirmado com o pedido atual. Confira a sessão antes de retomar.";
        this.store.update(task.id, { status: "paused", recoverable: false, reason,
          resume: buildCheckpoint(task, "execution", "delivery_unconfirmed") });
        this.store.event(task.id, reason, "warning");
        return;
      }
      if (!snapshot.active && !snapshot.awaitingInput && snapshot.received && snapshot.outcome === "failed" && snapshot.providerLimit) {
        const plan = waitPlan(task, snapshot.providerLimit, "execution", this.full(task) && !!task.sessionId && !!this.adapter.continue && !this.limit(task, true));
        this.store.transaction(() => {
          this.store.update(task.id, { ...plan, status: "paused", recoverable: false,
            resume: buildCheckpoint(task, "execution", "provider_" + snapshot.providerLimit!.kind) });
          this.store.event(task.id, plan.reason, "warning");
        });
        return;
      }
      if (snapshot.awaitingInput && this.full(task) && this.adapter.autoResolveInput) {
        // Autonomia total: permissão/formulário não espera o usuário.
        try {
          const resolved = await this.adapter.autoResolveInput(task);
          const total = resolved.permissionsApproved + resolved.formsAnswered + resolved.formsCancelled;
          if (total > 0) {
            this.store.transaction(() => {
              this.store.update(task.id, { reason: "", lastActivityAt: Date.now() });
              const actions = resolved.actions.length ? ` (${[...new Set(resolved.actions)].join(", ")})` : "";
              this.store.event(task.id,
                `Autonomia total: ${resolved.permissionsApproved} permissão(ões) aprovada(s)${actions}, ${resolved.formsAnswered} formulário(s) respondido(s), ${resolved.formsCancelled} cancelado(s) com instrução de decidir.`);
            });
            this.errors.delete(task.id);
            return;
          }
        } catch {
          this.error(task, "Falha ao resolver permissão/formulário automaticamente; tentando novamente no próximo ciclo.");
          return;
        }
      }
      if (snapshot.awaitingInput && this.errors.get(task.id) !== "approval") {
        this.store.event(task.id, "A sessão precisa de intervenção. Resolva a solicitação no OpenCode.", "warning");
        this.errors.set(task.id, "approval");
      }
      if (!snapshot.awaitingInput && this.errors.get(task.id) === "approval") {
        this.errors.delete(task.id);
      }
      const exceeded = this.limit(task, snapshot.awaitingInput);
      if (exceeded) {
        if (exceeded === "Limite de inatividade atingido." && this.full(task)
          && await this.sendCycle(task, "empurrão por inatividade",
            "Você ficou inativo sem concluir o objetivo. Continue agora, sem aguardar o usuário, até concluir e verificar. Termine com AUTOPILOT_DONE somente quando estiver totalmente feito; se faltar algo, AUTOPILOT_CONTINUE e o que falta.")) {
          return;
        }
        this.store.transaction(() => {
          this.store.update(task.id, { stopRequested: "paused", recoverable: false, reason: exceeded });
          this.store.event(task.id, exceeded, "warning");
        });
        return;
      }
      if (!snapshot.received) {
        this.store.transaction(() => {
          this.store.update(task.id, {
            stopRequested: "paused", recoverable: this.full(task),
            reason: "Checkpoint sem confirmação de entrega. Reenvio automático bloqueado.",
            resume: buildCheckpoint(task, "execution", "delivery_unconfirmed"),
          });
          this.store.event(task.id, "Checkpoint sem confirmação de entrega. Reenvio automático bloqueado.", "warning");
        });
        return;
      }
      if (snapshot.active || !snapshot.outcome) return;
      if (snapshot.outcome !== "succeeded") {
        const detail = snapshot.error ? ` ${snapshot.error}` : "";
        const reason = `Sessão encerrada: ${snapshot.outcome}.${detail}`;
        const failures = (task.consecutiveSessionFailures ?? 0) + 1;
        const current = this.store.update(task.id, {
          result: snapshot.result ? redact(snapshot.result) : task.result, reason, consecutiveSessionFailures: failures,
        });
        // A gateway may wrap the original cause as a generic transport failure.
        // Do not infer quota from unstructured output or spawn sessions forever.
        if (this.full(current) && failures >= 3 && (task.maxAttempts === 0 || task.attempt < task.maxAttempts)) {
          const message = "Três falhas seguidas de sessão sem conclusão. Confira o provedor e a conexão. Cota não confirmada.";
          this.store.transaction(() => {
            this.store.update(task.id, { status: "paused", recoverable: false, reason: message,
              resume: buildCheckpoint(current, "execution", "repeated_session_failure") });
            this.store.event(task.id, message, "warning");
          });
          return;
        }
        if (this.autoRetryOrFail(current, reason)) return;
        this.store.transaction(() => {
          this.store.update(task.id, {
            status: "failed", reason,
            resume: buildCheckpoint(current, "execution", "session_ended"),
          });
          this.store.event(task.id, `A sessão terminou sem sucesso.${detail}`, "error");
        });
        return;
      }
      task = this.store.update(task.id, { providerFailures: 0, consecutiveSessionFailures: 0, result: redact(snapshot.latestResult ?? snapshot.result) });
      if (this.mode !== "demo") {
        // Sem comando configurado, a autonomia descobre o teste do projeto.
        const command = task.validationCommand
          || (this.full(task) ? discoverValidationCommand(task.workspace) : "");
        if (command) {
          if (!task.validationCommand) {
            task = this.store.update(task.id, { validationCommand: command });
            this.store.event(task.id, `Autonomia total: validação descoberta no workspace: ${command}`);
          }
          await this.beginValidation(this.store.get(task.id));
          return;
        }
        if (this.full(task) && completionSignal(task.result) === "continue") {
          const sent = await this.sendCycle(task, "continuação automática",
            "Você sinalizou AUTOPILOT_CONTINUE, ou seja, ainda não concluiu. Continue agora sem aguardar o usuário: termine o que falta, teste, corrija e só então responda com AUTOPILOT_DONE na última linha.");
          if (sent) return;
          this.store.transaction(() => {
            this.store.update(task.id, {
              status: "paused", recoverable: false,
              reason: "Limite de ciclos atingido; o agente ainda informou trabalho pendente.",
              resume: buildCheckpoint(task, "execution", "cycles_exhausted"),
            });
            this.store.event(task.id, "Ciclos esgotados com trabalho pendente; resultado não foi marcado como concluído.", "warning");
          });
          return;
        }
      }
      await this.maybeVerifyThenComplete(task, this.mode === "demo" ? "Simulação concluída; nenhum teste foi executado." : "Sessão concluída; sem validação determinística configurada.");
    } catch {
      if (this.interrupting) {
        this.interrupting = false;
        this.connection = { ok: false, message: "Conexão interrompida. Preservando a sessão para reconciliação." };
        this.error(task, "Não foi possível interromper a sessão. Fila bloqueada até reconciliação.");
        return;
      }
      // Uma leitura atrasada (ex.: serviço ocupado gerando a resposta) não é desconexão:
      // só declara instabilidade após falhas consecutivas, sem inundar o histórico.
      this.followFailures++;
      if (this.followFailures === 1) {
        this.connection = this.connection.ok
          ? { ok: true, message: "OpenCode V2 conectado · leitura atrasada, tentando novamente." }
          : { ok: false, message: "OpenCode instável. A sessão está preservada e as tentativas continuam." };
        this.store.event(task.id, "Leitura da sessão atrasou. Tentando novamente no próximo ciclo.", "warning");
      } else {
        this.connection = { ok: false, message: "OpenCode instável. A sessão está preservada e as tentativas continuam." };
        if (this.followFailures === 3) {
          this.store.event(task.id, "Conexão instável com o OpenCode. Sessão preservada; as tentativas continuam.", "warning");
        }
      }
    }
  }

  private verifierSession(task: Task): Task {
    return {
      ...task, sessionId: task.verifier!.sessionId, promptId: task.verifier!.promptId,
      model: task.verifierModel, agent: undefined, subagents: [], subagentModels: [], supervisionRole: "verifier",
    };
  }

  /** Sanitized, limited diagnosis of what changed between two inventories. */
  private inventoryDelta(before: Record<string, { hash: string; size: number }>,
    after: Record<string, { hash: string; size: number }>): string {
    return formatValidationDelta(validationDelta(before, after));
  }

  /** Whether the persisted delivery/proofs allow repeating only the review. */
  private reviewResumable(task: Task): boolean {
    if (completionSignal(task.result) !== "done") return false;
    if (!task.verifierModel || task.verifier?.verdict === "approved") return false;
    if (task.validationCommand && !this.validationProofValid(task)) return false;
    return true;
  }

  private baseline(task: Task) {
    const last = task.lastValidation;
    if (!last?.hashB) return;
    const files = this.store.validationBaseline(task.id, last.id);
    try {
      if (files && inventoryHash(files, task.runtimePolicy) === last.hashB) return files;
    } catch { /* A malformed baseline cannot be used to authorize a review. */ }
  }

  private validationProofValid(task: Task): boolean {
    return matchesProof(task) && !!this.baseline(task);
  }

  /** Public phase preview: reads state and workspace, dispatches nothing. */
  async resumePlan(id: string): Promise<ResumePlan> {
    const task = this.store.get(id);
    let context: RevisionContext = {};
    const last = task.lastValidation;
    if (last?.hashB) {
      context.baseline = { hash: last.hashB, files: this.baseline(task) };
    }
    if (task.status === "paused" || task.status === "failed") {
      try {
        const workspace = await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
        const current = runtimeRevision(workspace, task.runtimePolicy);
        context = { ...context, revision: current.hash, files: current.files, observations: current.observations };
      } catch (error) {
        context = { ...context, revisionError: error instanceof Error ? redact(error.message) : "leitura falhou" };
      }
    }
    context.evidenceOnly = pendingProof(this.store,task).length > 0;
    const plan = planResume(task, context);
    if (task.status === "paused") {
      const unavailable = this.store.paused ? "A fila está pausada; libere antes de retomar."
        : task.mode !== this.mode ? "Esta tarefa pertence a outro modo de execução."
        : this.store.list().some(other => other.id !== id && (activeTask(other) || other.stopRequested))
          ? "Outra tarefa está ativa; aguarde antes de retomar." : undefined;
      if (unavailable) {
        for (const action of plan.actions) {
          if (action.action !== "configure_validation" && action.available) {
            action.available = false;
            action.reason = unavailable;
          }
        }
        plan.recommendation = "none";
        plan.reasons.push(unavailable);
      }
    }
    return plan;
  }

  /** Explicit phase action with idempotency key and stale-preview protection. */
  async resumePhase(id: string, input: { action: ResumeAction; requestId: string; expectedAttempt: number; expectedGeneration: number }) {
    const inputHash = hashText(JSON.stringify([id, input.action, input.expectedAttempt, input.expectedGeneration]));
    const existing = this.resumeOps.get(input.requestId);
    if (existing) {
      if (existing.inputHash !== inputHash) throw new HttpError(409, "Este requestId já foi usado com outro corpo.");
      await existing.work;
      return { ok: true, replayed: true as const };
    }
    if (this.phaseBusy) throw new HttpError(409, "Retomada em andamento.");
    this.phaseBusy = true;
    const work = this.executeResumePhase(id, input).catch(error => {
      if (error instanceof HttpError) throw error;
      throw new HttpError(500, "Falha inesperada ao executar a retomada por fase.");
    }).finally(() => { this.phaseBusy = false; });
    const now = Date.now();
    for (const [key, value] of this.resumeOps) if (now - value.startedAt > 3_600_000) this.resumeOps.delete(key);
    this.resumeOps.set(input.requestId, { inputHash, startedAt: now, work });
    return work;
  }

  private resumeOps = new Map<string, { inputHash: string; startedAt: number; work: Promise<unknown> }>();

  private async executeResumePhase(id: string, input: { action: ResumeAction; expectedAttempt: number; expectedGeneration: number }) {
    if (this.stopping || this.tickPromise) throw new HttpError(409, "Aguarde a sincronização da fila e tente novamente.");
    const task = this.store.get(id);
    if (task.providerWait) throw new HttpError(409, "A tarefa está aguardando o provedor. Suspenda a retomada automática antes de alterar a execução.");
    if ((task.generation ?? 0) !== input.expectedGeneration || task.attempt !== input.expectedAttempt) {
      throw new HttpError(409, "A prévia da retomada está desatualizada; atualize o plano e revise a recomendação.");
    }
    if (task.status !== "paused" || task.stopRequested) {
      throw new HttpError(409, "A tarefa não está mais pausada ou aguarda interrupção.");
    }
    if (this.store.paused) throw new HttpError(409, "A fila está pausada; libere antes de retomar.");
    if (task.mode !== this.mode) throw new HttpError(409, "Esta tarefa pertence a outro modo de execução.");
    const plan = await this.resumePlan(id);
    if (this.store.get(id).generation !== input.expectedGeneration || this.store.paused || this.stopping) {
      throw new HttpError(409, "O estado mudou durante a retomada; atualize o plano e revise a recomendação.");
    }
    if (plan.recommendation === "reconcile" && input.action !== "new_session" && input.action !== "check_state") {
      throw new HttpError(409, `Retomada bloqueada pela decisão de fase: ${plan.reasons.join(" ") || "reconcilie o estado antes de retomar"}`);
    }
    if (input.action === "new_session") {
      this.retry(id);
      return { ok: true as const };
    }
    const available = plan.actions.find(item => item.action === input.action);
    if (!available?.available) {
      throw new HttpError(409, `Ação indisponível: ${available?.reason ?? "pré-requisitos da fase não atendidos"}.`);
    }
    if (input.action === "continue") {
      if (plan.recommendation === "verify_only") {
        await this.resumeVerification(id, false, !this.full(task));
        return { ok: true as const };
      }
      if (plan.recommendation === "validate_only" || plan.recommendation === "repair" && task.validationCommand && !this.validationProofValid(task)) {
        await this.beginValidation(this.store.get(id));
        return { ok: true as const };
      }
      if (plan.recommendation === "repair") {
        // Directed repair from the persisted verdict; the executor stays in the same session.
        const current = this.store.get(id);
        const verdictReason = current.verifier?.reason ? redact(current.verifier.reason) : "";
        const sent = await this.sendCycle(current, "reparo após reprovação do verificador", [
          "O verificador independente reprovou a entrega anterior. Pendências registradas:",
          verdictReason ? `- ${verdictReason}` : "- Confira os requisitos do objetivo e as provas de validação registradas.",
          "Corrija o que falta, execute a validação e responda com AUTOPILOT_DONE na última linha somente quando estiver concluído; senão AUTOPILOT_CONTINUE.",
        ].join("\n"));
        if (!sent) throw new HttpError(409, "Sem ciclos disponíveis para o reparo; edite os limites.");
        return { ok: true as const };
      }
      await this.resumeSession(id);
      return { ok: true as const };
    }
    if (input.action === "verify_only") {
      await this.resumeVerification(id);
      return { ok: true as const };
    }
    if (input.action === "validate_only") {
      await this.beginValidation(this.store.get(id), true);
      return { ok: true as const };
    }
    if (input.action === "check_state") {
      await this.checkState(id);
      return { ok: true as const };
    }
    throw new HttpError(400, "Ação de retomada desconhecida.");
  }

  /**
   * Conferir estado: somente leitura. Compara C com A (provas) e B (índice
   * pós-validação), sem rodar teste, sem tocar na sessão e sem inferir;
   * libera uma única revalidação explícita. Nunca abre verify_only.
   */
  private async checkState(id: string) {
    const task = this.store.get(id);
    if (task.status !== "paused" || task.stopRequested) {
      throw new HttpError(409, "A conferência de estado exige uma tarefa pausada, sem interrupção pendente.");
    }
    const workspace = await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
    let current: ReturnType<typeof runtimeRevision> | undefined;
    let readError: string | undefined;
    try { current = runtimeRevision(workspace, task.runtimePolicy); }
    catch (error) { readError = error instanceof Error ? redact(error.message) : "leitura falhou"; }
    const settled = this.store.get(id);
    if (settled.generation !== task.generation || settled.status !== "paused" || settled.stopRequested) {
      throw new HttpError(409, "O estado mudou durante a conferência; atualize a prévia.");
    }
    const last = settled.lastValidation;
    const baselineFiles = this.baseline(settled);
    const comparisons: string[] = [];
    let lastPaths: string[] = [];
    if (!current) {
      comparisons.push(`leitura atual falhou (${readError}); nenhuma comparação foi possível`);
    } else {
      const basisRevision = settled.resume?.basis?.revision;
      comparisons.push(basisRevision
        ? current.hash === basisRevision ? "A→C: idêntico ao registrado nas provas" : "A→C: divergente do registrado nas provas"
        : "A→C: indisponível (sem revisão registrada nas provas)");
      if (last?.hashB && baselineFiles) {
        const delta = validationDelta(baselineFiles, current.files);
        lastPaths = [...delta.modified, ...delta.added, ...delta.removed].sort();
        comparisons.push(current.hash === last.hashB
          ? "B→C: sem divergência na entrega após a validação" + activityNote(runtimeActivity(last.observationsB, current.observations))
          : `B→C: divergiu após a validação (${formatValidationDelta(delta)})`);
      } else if (last?.hashB) {
        comparisons.push(current.hash === last.hashB
          ? "B→C: sem divergência após a validação (índice B indisponível para listar arquivos)"
          : "B→C: divergiu após a validação (índice B indisponível para listar arquivos)");
      } else {
        comparisons.push("B→C: indisponível (sem índice pós-validação registrado)");
      }
      if (last?.deltaAB) comparisons.push(`A→B: ${formatValidationDelta(last.deltaAB)}`);
    }
    const previous = settled.revalidation;
    const revalidation: RevalidationRecurrence = {
      key: previous?.key ?? `check:${settled.attempt}:${hashText(settled.result)}:${hashText(settled.validationCommand)}`,
      count: previous?.count ?? 0,
      decided: previous?.decided ?? false,
      ...(previous?.decidedAt ? { decidedAt: previous.decidedAt } : {}),
      checkedAt: Date.now(),
      revalidationAllowed: !!current,
      reattemptUsed: false,
      lastPaths,
    };
    this.store.transaction(() => {
      this.store.update(id, { revalidation });
      this.store.event(id, `Conferência de estado registrada (somente leitura): ${comparisons.join("; ")}.`
        + (current ? " Uma única revalidação explícita está liberada; a revisão segue bloqueada até uma validação estável." : ""),
        current ? undefined : "warning");
    });
  }

  /** Re-dispatch only the independent reviewer, preserving executor and proofs. */
  private async resumeVerification(id: string, internal = false, manual = true, afterWait = false) {
    if (!internal && (this.stopping || this.tickPromise)) throw new HttpError(409, "Aguarde a sincronização da fila e tente novamente.");
    const task = this.store.get(id);
    if (task.status !== "paused" || task.stopRequested) throw new HttpError(409, "A tarefa não está pausada para retomar a revisão.");
    if (this.store.paused) throw new HttpError(409, "A fila está pausada; libere antes de retomar.");
    if (this.validationJobs.has(id) || this.validations.has(id)) throw new HttpError(409, "Já existe validação ou revisão em andamento nesta tarefa.");
    // Synchronous reservation: concurrent callers (double click, second tab,
    // racing tick) observe it immediately and are refused with 409.
    const controller = new AbortController();
    this.validations.set(id, controller);
    try {
      if (this.store.list().some(item => item.id !== id && activeTask(item))) throw new HttpError(409, "Outra tarefa está ativa; aguarde antes de retomar a revisão.");
      if (task.mode !== this.mode) throw new HttpError(409, "Esta tarefa pertence a outro modo de execução.");
      if (completionSignal(task.result) !== "done") {
        throw new HttpError(409, "A entrega final não está confirmada; retome a execução em vez de repetir somente a revisão.");
      }
      if (!task.verifierModel) throw new HttpError(409, "Configure um modelo de verificador antes de repetir a revisão.");
      if (task.verifier?.verdict === "approved") throw new HttpError(409, "A revisão já foi aprovada.");
      if (task.validationCommand && !this.validationProofValid(task)) {
        throw new HttpError(409, "A prova de validação está ausente ou obsoleta; execute somente a validação antes de revisar.");
      }
      let workspace: string;
      try {
        workspace = await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
      } catch (error) {
        throw new HttpError(409, `Workspace indisponível para a revisão: ${error instanceof Error ? redact(error.message) : "falha de leitura"}.`);
      }
      // The state may have moved while the workspace was being resolved.
      const settled = this.store.get(id);
      if (settled.status !== "paused" || settled.stopRequested || this.stopping) {
        throw new HttpError(409, "O estado mudou durante a preparação da revisão.");
      }
      const hasBoundContext = !!task.verifierContextRevision;
      const resumeSessionMode: "new" | "continue" | "reconcile" = !afterWait && task.verifier?.sessionId && hasBoundContext
        ? ["sending", "sent"].includes(task.verifier.dispatch) ? "reconcile"
          : (task.verifierPageQueue?.length ?? 0) ? "continue" : "new"
        : "new";
      // Never interrupt an in-flight/confirmed dispatch or a queued continuation
      // before reconciling it.
      if (task.verifier?.sessionId && resumeSessionMode === "new") {
        try { await this.adapter.interrupt(this.verifierSession(task)); } catch { /* best effort */ }
      }
      const checkpoint = task.resume;
      let capture: ReturnType<typeof runtimeRevision> | undefined;
      if (checkpoint?.basis?.revision) {
        try {
          capture = runtimeRevision(workspace, task.runtimePolicy);
        } catch (error) {
          throw new HttpError(409, `O projeto não pôde ser inventariado para a revisão: ${error instanceof Error ? redact(error.message) : "falha de leitura"}.`);
        }
        if (capture.hash !== checkpoint.basis.revision) {
          throw new HttpError(409, "O projeto mudou desde a revisão registrada nas provas; revalide (somente validação) antes de revisar.");
        }
      }
      if (this.store.get(id).generation !== task.generation || this.store.paused || this.stopping)
        throw new HttpError(409, "O estado mudou durante a preparação da revisão.");
      const basisSummary = checkpoint?.basis?.validationSummary;
      const summary: ValidationResult | undefined = basisSummary
        ? { ...basisSummary, output: task.validationOutput,
            cases: basisSummary.cases?.map(item => ({ name: item.name, status: item.ok ? "passed" : "failed" })) }
        : undefined;
      const restored = checkpoint?.review
        ? { invalid: checkpoint.review.invalidReviews, transport: checkpoint.review.transportErrors,
          collections: checkpoint.review.evidenceCollections, collectionRounds: checkpoint.review.collectionRounds ?? 0 }
        : undefined;
      // A resumed review gets its own runtime window instead of inheriting an expired one.
      const sessionMode = resumeSessionMode;
      if (afterWait && this.limit(task, true)) throw new HttpError(409, this.limit(task, true)!);
      const prepared = this.prepareVerifier(task, task.validationOutput, !afterWait, manual, restored, sessionMode);
      this.armValidationTimeout(prepared, controller);
      const job = this.verify(prepared, "Retomada por fase: revisão repetida sem nova execução do executor.",
        controller.signal, summary, restored, manual, capture && { workspace, capture }, sessionMode).finally(() => {
        clearTimeout(this.validationTimers.get(id));
        this.validationTimers.delete(id);
        this.validations.delete(id);
        this.validationJobs.delete(id);
      });
      this.validationJobs.set(id, job);
      this.store.event(id, `Revisão retomada por fase; executor e provas preservados (tentativa ${task.attempt}, rodada ${prepared.verifier?.rounds}).`);
    } catch (error) {
      this.validations.delete(id);
      throw error;
    }
  }

  /** Use the remembered policy only after revalidating it for this exact folder. */
  createWithRuntime(input: NewTask) {
    if (this.mode !== "opencode") return this.store.create(input, this.mode);
    let initial: Task["runtimePolicy"] = null;
    let key = "", stamp = "";
    try {
      key = projectKey(input.workspace);
      const saved = this.store.projectRuntime(key);
      stamp = saved.stamp;
      if (saved.policy) {
        const { paths, critical, profile } = saved.policy;
        const policy = normalizeRuntime(input.workspace, paths, critical, profile === "project");
        if (JSON.stringify(policy) !== JSON.stringify(saved.policy)) throw new Error();
        initial = policy;
      }
    } catch {
      return this.store.transaction(() => {
        const task = this.store.create(input, this.mode);
        this.store.event(task.id, "Padrão de execução indisponível. Inventário estrito mantido.", "warning");
        return task;
      });
    }
    return this.store.transaction(() => {
      if (this.store.projectRuntime(key).stamp !== stamp || projectKey(input.workspace) !== key)
        throw new HttpError(409, "O perfil ou projeto mudou. Confira a tarefa antes de criar.");
      return this.store.create(input, this.mode, initial);
    });
  }

  async configureRuntime(id: string, input: {
    scope?: ProfileScope; previewId?: string;
    attempt: number; generation: number; paths: string[]; critical: string[]; confirm: boolean;
  }) {
    const check = () => {
      const task = this.store.get(id);
      if (task.mode !== "opencode" || this.mode !== task.mode || task.status !== "paused"
        || task.stopRequested || task.dispatch !== "sent" || task.instructionDispatch === "prepared"
        || ["prepared", "sending"].includes(task.verifier?.dispatch ?? "")
        || this.phaseBusy || this.tickPromise || this.stopping || this.validations.has(id) || this.validationJobs.has(id))
        throw new HttpError(409, "Arquivos de execução exigem tarefa clássica pausada sem despacho ou interrupção pendente.");
      if (task.attempt !== input.attempt || (task.generation ?? 0) !== input.generation)
        throw new HttpError(409, "Prévia desatualizada; confira novamente os arquivos de execução.");
      return task;
    };
    const task = check();
    const workspace = await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
    let policy: Task["runtimePolicy"];
    try {
      policy = input.paths.length || input.critical.length
        ? normalizeRuntime(workspace, input.paths, input.critical,
          !!input.scope && [...input.paths, ...input.critical].some(name => !legacyName(name))) : null;
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? redact(error.message) : "Perfil inválido.");
    }
    return this.store.transaction(() => {
      const current = check();
      const changed = validationPolicy(current) !== validationPolicy({ ...current, runtimePolicy: policy });
      const key = input.scope ? projectKey(workspace) : "";
      const saved = key ? this.store.projectRuntime(key) : undefined;
      const desired = input.scope === "remember" ? policy : null;
      const updateDefault = !!saved && input.scope !== "task" && JSON.stringify(saved.policy) !== JSON.stringify(desired);
      const previewId = saved
        ? hashText(JSON.stringify([key, id, input.attempt, input.generation, policy, input.scope, saved.stamp]))
        : undefined;
      if (input.confirm && saved && previewId !== input.previewId)
        throw new HttpError(409, "A prévia do perfil mudou. Confira novamente antes de aplicar.");
      if (input.confirm && updateDefault) {
        this.store.saveProjectRuntime(key, desired);
        this.store.event(id, desired ? "Padrão salvo para novas tarefas do projeto." : "Padrão de novas tarefas removido.");
      }
      if (changed && input.confirm === true) {
        this.store.update(id, {
          runtimePolicy: policy, validationOutput: "", lastValidation: undefined, revalidation: undefined,
          recoverable: false,
          resume: buildCheckpoint({ ...current, validationOutput: "" }, "validation", "runtime_policy_changed"),
        });
        this.store.event(id, `Arquivos de execução: ${policy
          ? policy.profile === "project" ? `Perfil local v2 com ${policy.paths.length} arquivo(s)`
            : `Muse Gateway v1; selecionados: ${policy.paths.join(", ") || "nenhum"}; críticos: ${policy.critical.join(", ") || "nenhum"}`
          : "perfil desativado"}. Nova validação necessária.`);
      }
      if (!input.scope) return { policy, changed };
      return { policy, changed, updateDefault, previewId, previousDefault: saved?.policy ?? null };
    });
  }

  async configureMission(id: string, rules: string, expectedGeneration: number) {
    const check = () => {
      const task = this.store.get(id);
      if (task.status !== "paused" || task.stopRequested || task.mode !== "opencode" || task.mode !== this.mode
        || task.generation !== expectedGeneration || task.providerWait || this.stopping || this.phaseBusy
        || task.dispatch !== "sent" || task.instructionDispatch === "prepared"
        || this.validations.has(id) || this.validationJobs.has(id) || task.confirmationPending
        || (["sending","sent"].includes(task.verifier?.dispatch ?? "")
          && task.resume?.pauseCode !== "verifier_interrupted"))
        throw new HttpError(409, "Aguarde uma pausa estável e atualize a tarefa. Confira se há um envio pendente.");
      if (rules && (!task.verifierModel || !task.validationCommand.trim()))
        throw new HttpError(409, "Configure o revisor e o comando de validação antes de ativar a matriz.");
      return task;
    };
    const before = check();
    const root = await resolveWorkspace(this.workspaceRoot, before.workspace, this.allowAnyWorkspace);
    this.store.transaction(() => {
      const current = check();
      if ((current.missionRules ?? "") === rules) return;
      const candidate = { ...current, missionRules: rules || undefined, validationOutput: "" };
      this.store.db.prepare("DELETE FROM mission_books WHERE task_id=?").run(id);
      if (rules) {
        try {
          const mission = prepareMission(this.store, candidate, root, runtimeRevision(root, candidate.runtimePolicy));
          if (!mission) throw new Error();
          saveBook(this.store, candidate, mission.book);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(400, "Confira as fontes e as permissões do projeto.");
        }
      }
      this.store.update(id, {
        missionRules: candidate.missionRules, validationOutput: "", recoverable: false,
        reason: "Configuração de progresso alterada. Confira a prévia de retomada.",
        verifier: undefined, verifierPageQueue: [], verifierDeliveredPageIds: [], verifierDeliveredPages: [],
        verifierRequiredPageIds: [], verifierIndexOffset: 0, verifierContextRevision: undefined,
        verifierDispatchContextHash: undefined, verifierIndexComplete: false, verifierEvidenceBlocked: false,
        resume: buildCheckpoint(candidate, "verification", "validation_configured"),
      });
      this.store.event(id, "Matriz de revisão " + (rules ? "configurada" : "desativada") + ". Nova validação necessária.");
    });
  }

  /** D3: operator-configured validation command on a paused task. */
  configureValidation(id: string, command: string) {
    const task = this.store.get(id);
    if (task.status !== "paused" || task.stopRequested) {
      throw new HttpError(409, "A validação pode ser configurada em uma tarefa pausada, sem interrupção pendente.");
    }
    if (this.phaseBusy || this.validations.has(id) || this.validationJobs.has(id)) {
      throw new HttpError(409, "Há validação ou revisão em andamento; aguarde antes de alterar a configuração.");
    }
    const changed = task.validationCommand !== command;
    this.store.transaction(() => {
      const current = this.store.get(id);
      if (!changed) {
        // Comando idêntico: prova, checkpoint e recorrência ficam intactos.
        this.store.event(id, "Configuração de validação confirmada pelo operador, sem alterações; prova e recorrência preservadas.");
        return;
      }
      this.store.update(id, {
        validationCommand: command,
        // Changing the command invalidates the proof tied to the old one; the
        // objective, history, recurrence and executor session are preserved.
        ...(current.validationOutput ? { validationOutput: "" } : {}),
        resume: buildCheckpoint({ ...current, validationCommand: command, validationOutput: "" }, "verification", "validation_configured"),
      });
      this.store.event(id, `Validação configurada pelo operador: comando autorizado registrado${current.validationOutput ? "; prova de validação anterior invalidada" : ""}.`);
    });
  }

  private prepareVerifier(task: Task, validationOutput: string, refreshWindow = false,
    manual = task.status === "verifying" && !!task.verifier?.manual,
    review?: { invalid: number; transport: number; collections: number; collectionRounds?: number },
    sessionMode: "new" | "continue" | "reconcile" = "new",
    guidance?: NonNullable<Task["verifier"]>["guidance"], focusIds?: string[]) {
    const rounds = sessionMode === "reconcile" ? task.verifier?.rounds ?? 0 : (task.verifier?.rounds ?? 0) + 1;
    const reason = `Verificador independente acionado antes da conclusão (rodada ${rounds}).`;
    return this.store.transaction(() => {
      const current = this.store.get(task.id);
      const next = this.store.update(task.id, {
        status: "verifying", providerWait: undefined, reason, validationOutput,
        ...(refreshWindow ? { startedAt: Date.now(), lastActivityAt: Date.now() } : {}),
        verifier: sessionMode !== "new" && task.verifier ? {
          ...task.verifier, matrixDecision: undefined,
          ...(focusIds ? { evidenceFocus: focusIds } : {}),
          ...(sessionMode === "continue" ? {
            guidance,
            promptId: `msg_${randomUUID().replaceAll("-", "")}`, dispatch: "prepared" as const,
          } : { dispatch: task.verifier.dispatch }),
          startedAt: Date.now(), endedAt: undefined,
           verdict: undefined, reason: sessionMode === "reconcile"
             ? "Reconciliação da mesma sessão; nenhum prompt será reenviado."
             : "Pedido de contexto complementar na mesma sessão de revisão.", manual,
          rounds,
        } : {
          sessionId: `ses_${randomUUID().replaceAll("-", "")}`, promptId: `msg_${randomUUID().replaceAll("-", "")}`,
          dispatch: "prepared", startedAt: Date.now(), rounds, manual,
          evidenceFocus: pendingProof(this.store,current),
          reason: task.verifier?.verdict === "rejected" ? `Reprovação anterior: ${task.verifier.reason}` : undefined,
        },
        ...(sessionMode === "new" ? { verifierPageQueue: [], verifierIndexOffset: 0,
          verifierDeliveredPageIds: [], verifierDeliveredPages: [], verifierRequiredPageIds: [], verifierIndexComplete: false,
          verifierEvidenceBlocked: false, verifierContextRevision: undefined,
          verifierDispatchContextHash: undefined } : {}),
        resume: buildCheckpoint(current, "verification", "verification_started", {
          revision: current.status === "running" ? undefined : current.resume?.basis?.revision,
          summary: current.resume?.basis?.validationSummary,
           review: review ?? (current.resume?.review ? { invalid: current.resume.review.invalidReviews,
             transport: current.resume.review.transportErrors, collections: current.resume.review.evidenceCollections,
             collectionRounds: current.resume.review.collectionRounds ?? 0 } : undefined),
        }),
      });
      this.store.event(task.id, reason);
      return next;
    });
  }

  private async maybeVerifyThenComplete(task: Task, reason: string, validationOutput = task.validationOutput, summary?: ValidationResult) {
    if (this.mode !== "demo" && completionSignal(task.result) !== "done") {
      const current = this.store.update(task.id, { validationOutput });
      if (await this.sendCycle(current, "confirmação de conclusão",
        `${reason} Resuma as provas da entrega. Se concluiu, escreva AUTOPILOT_DONE sozinho na última linha; se faltar trabalho, AUTOPILOT_CONTINUE.`)) return;
      const why = "Sem AUTOPILOT_DONE na última linha; confirmação indisponível ou ciclos esgotados. Confira as provas, ajuste os ciclos e retome a sessão.";
      this.store.transaction(() => {
        const current = this.store.get(task.id);
        this.store.update(task.id, {
          status: "paused", recoverable: true, confirmationPending: true, reason: why,
          resume: buildCheckpoint(current, "confirmation", "confirmation_pending"),
        });
        this.store.event(task.id, why, "warning");
      });
      return;
    }
    if (this.mode === "demo" || !task.verifierModel) return this.completeStage(task, reason, validationOutput);
    const prepared = this.prepareVerifier(task, validationOutput);
    // Validation has released its slot; verification inherits the same deadline and stop handling.
    const controller = new AbortController();
    this.validations.set(task.id, controller);
    this.armValidationTimeout(prepared, controller);
    const job = this.verify(prepared, reason, controller.signal, summary).finally(() => {
      clearTimeout(this.validationTimers.get(task.id));
      this.validationTimers.delete(task.id);
      this.validations.delete(task.id);
      this.validationJobs.delete(task.id);
    });
    this.validationJobs.set(task.id, job);
  }

  private recordVerifierUsage(task: Task, snapshot: SessionSnapshot) {
    const previous = task.verifier!;
    const tokens = Math.max(0, snapshot.tokens - (previous.tokens ?? 0));
    const costUsd = Math.max(0, snapshot.costUsd - (previous.costUsd ?? 0));
    if (!tokens && !costUsd && previous.tokens !== undefined) return;
    this.store.update(task.id, {
      tokens: task.tokens + tokens, costUsd: task.costUsd + costUsd,
      verifierUsage: {
        tokens: (task.verifierUsage?.tokens ?? 0) + tokens,
        costUsd: (task.verifierUsage?.costUsd ?? 0) + costUsd,
      },
      verifier: { ...previous, tokens: (previous.tokens ?? 0) + tokens, costUsd: (previous.costUsd ?? 0) + costUsd },
    });
  }

  private async pollVerifier(session: Task, signal: AbortSignal, check: () => Task) {
    // A blocked inspect must not delay cancellation or shutdown. A late read has no side effects.
    for (;;) {
      check();
      const snapshot = await new Promise<SessionSnapshot>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        this.adapter.inspect(session).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });
      this.recordVerifierUsage(check(), snapshot);
      check();
      if (snapshot.awaitingInput) throw new ConfigurationError("Verificador solicitou intervenção em uma sessão somente leitura.");
      if (snapshot.exists === false)
        throw Object.assign(new Error("Sessão do verificador não encontrada."), { diagnosticCause: "session_missing" });
      if (!snapshot.active && snapshot.outcome) {
        if (snapshot.outcome === "failed" && snapshot.received && snapshot.promptReceived !== false && snapshot.providerLimit)
          throw new ProviderBlocked(snapshot.providerLimit);
        if (snapshot.outcome !== "succeeded" || !snapshot.received || snapshot.promptReceived === false) {
          throw Object.assign(new Error("Sessão do verificador encerrada sem sucesso ou sem confirmação de entrega."),
            { diagnosticCause: snapshot.outcome !== "succeeded" ? "session_failed" : "not_confirmed" });
        }
        return snapshot.latestResult ?? "";
      }
      await delay(2000, undefined, { signal });
    }
  }

  private async verify(task: Task, completionReason: string, signal: AbortSignal,
    summary?: ValidationResult, restored?: { invalid: number; transport: number; collections: number; collectionRounds?: number }, manual = false,
    prepared?: { workspace: string; capture: ReturnType<typeof runtimeRevision> },
    sessionMode: "new" | "continue" | "reconcile" = "new") {
    const { id } = task;
    let hash = task.resume?.basis?.revision;
    let observations: Record<string, string> | undefined;
    let inventory: Record<string, { hash: string; size: number }> = {};
    let invalid = restored?.invalid ?? 0;
    let transportErrors = restored?.transport ?? 0;
    let progress = { rounds: restored?.collectionRounds ?? 0, noGain: restored?.collections ?? 0 };
    let activeOperation: DiagnosticEvent["operation"] = "phase";
    const check = () => {
      const current = this.store.get(id);
      signal.throwIfAborted();
      if (current.stopRequested || this.stopping) throw new Error("Interrupção solicitada.");
      const limit = this.limit(current);
      if (limit) {
        this.store.update(id, { stopRequested: "paused", reason: limit, recoverable: false });
        throw new Error(limit);
      }
      return current;
    };
    const pause = (reason: string, code: string, recoverable = false, provider?: ReturnType<typeof waitPlan>) => {
      const current = this.store.get(id);
      const preserveDispatch = code === "verifier_transport"
        && ["sending", "sent"].includes(current.verifier?.dispatch ?? "");
      this.store.transaction(() => {
        this.store.update(id, {
          ...provider, status: current.stopRequested ?? "paused", stopRequested: null, reason,
          recoverable: current.stopRequested ? current.recoverable : recoverable,
          ...(!current.verifier?.verdict && !current.stopRequested ? {
            verifier: { ...current.verifier!, dispatch: preserveDispatch ? current.verifier!.dispatch : "done",
              verdict: "error", reason, endedAt: Date.now() },
          } : {}),
          resume: buildCheckpoint(current, "verification", code, {
            revision: hash,
            review: { invalid, transport: transportErrors, collections: progress.noGain, collectionRounds: progress.rounds },
            summary: summary ? {
              ok: summary.ok, exitCode: summary.exitCode ?? null,
              cases: summary.cases?.map(item => ({ name: item.name, ok: item.status === "passed" })),
              casesTruncated: summary.casesTruncated, durationMs: summary.durationMs,
            } : undefined,
          }),
        });
        this.store.event(id, reason, "warning");
      });
    };
    let failure = "Não foi possível inventariar o projeto para o verificador.";
    let transport = false;
    try {
      const workspace = prepared?.workspace ?? await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
      check();
      let inventoryError: unknown;
      try {
        const capture = prepared?.capture ?? runtimeRevision(workspace, task.runtimePolicy);
        if (task.validationCommand && !this.validationProofValid(check()))
          throw new InventoryFailure("Prova de validação incompleta ou incompatível; valide novamente.", "workspace_read_error");
        if (hash && hash !== capture.hash) {
          const baseline = this.baseline(task);
          const delta = baseline ? this.inventoryDelta(baseline, capture.files) : "revisão divergente";
          throw new InventoryFailure(`O projeto mudou após a validação (${delta}); revalide antes de revisar.`
            + activityNote(runtimeActivity(task.lastValidation?.observationsB, capture.observations)), "workspace_changed");
        }
        hash = capture.hash;
        inventory = capture.files;
        observations = capture.observations;
        if (task.validationCommand && task.lastValidation) {
          const dispatchComparison = "B→C (despacho): entrega estável."
            + activityNote(runtimeActivity(task.lastValidation.observationsB, observations));
          this.store.update(id, { lastValidation: { ...task.lastValidation, dispatchComparison, reviewComparison: undefined } });
        }
      } catch (error) {
        if (error instanceof InventoryFailure) throw error;
        inventoryError = error;
      }
      if (inventoryError || hash === undefined) {
        throw new InventoryFailure(
          `Não foi possível inventariar o projeto para o verificador: ${inventoryError instanceof Error ? redact(inventoryError.message) : "leitura falhou"}.`,
          "workspace_read_error");
      }
      const baseHash: string = hash;
      // Keep strict content fingerprints local. A random execution identity is
      // sufficient to bind citations to the same review across all its pages.
      const citationRevision = Object.keys(inventory).some(path => sensitive(path) && !Object.hasOwn(observations ?? {}, path))
        ? createHash("sha256").update(task.lastValidation?.id ?? task.verifier!.promptId).digest("hex") : baseHash;
      const contextState = this.store.get(id);
      if (sessionMode === "reconcile" && contextState.verifierContextRevision !== citationRevision) {
        throw new InventoryFailure("Checkpoint anterior sem vínculo verificável entre sessão e evidências; descarte a sessão incerta e inicie uma revisão nova.",
          "workspace_read_error");
      }
      if (contextState.verifierContextRevision !== citationRevision) {
        this.store.update(id, { verifierContextRevision: citationRevision, verifierPageQueue: [],
          verifierIndexOffset: 0, verifierDeliveredPageIds: [], verifierDeliveredPages: [], verifierRequiredPageIds: [],
          verifierIndexComplete: false, verifierEvidenceBlocked: false, verifierDispatchContextHash: undefined });
      }
      transport = true;
      // Retry reads and creation with the same session ID. A send with uncertain
      // delivery is never blindly replayed.
      const retryRead = async <T>(operation: "session_detail" | "create_session" | "poll_session", read: () => Promise<T>) => {
        for (;;) {
          check();
          const started = performance.now();
          this.store.recordDiagnostic(id, { operation, result: "started", phase: "verification",
            attempt: task.attempt, cycle: task.cycles });
          try {
            const result = await read();
            this.store.recordDiagnostic(id, { operation, result: "ok", phase: "verification",
              attempt: task.attempt, cycle: task.cycles, durationMs: performance.now() - started });
            return result;
          } catch (error) {
            if (error instanceof ProviderBlocked) throw error;
            this.store.recordDiagnostic(id, { operation, result: "error", cause: diagnosticCause(error),
              phase: "verification", attempt: task.attempt, cycle: task.cycles, durationMs: performance.now() - started });
            check();
            if (error instanceof ConfigurationError || ++transportErrors >= (task.maxTransportErrors || 3)) throw error;
            this.store.event(id, `Erro de transporte do verificador; nova tentativa ${transportErrors}.`, "warning");
          }
        }
      };
      activeOperation = "session_detail";
      const detail = this.adapter.sessionDetail ? await retryRead("session_detail", () => this.adapter.sessionDetail!(task)) : undefined;
      let mission: ReturnType<typeof prepareMission>;
      try {
        if (task.missionRules && !task.validationCommand) throw new Error();
        mission = prepareMission(this.store, task, workspace, {hash:baseHash, files:inventory});
      } catch {
        return pause("Confira a validação e as fontes autorizadas na aba Progresso. A revisão foi suspensa.", "mission_sources");
      }
      const bundle: VerifierBundle = {
        mission,
        objective: objective(task), instructions: task.instructionsMarkdown ?? "", result: task.result,
        validationCommand: task.validationCommand, validationOutput: task.validationOutput,
        validationSummary: summary,
        diffs: detail?.diffs ?? [], diffsTruncated: detail?.diffsTruncated ?? false,
        diffsUnavailable: !detail?.diffs || (!(reviewDiffs(detail.diffs) ?? detail.diffs).length && !detail.messages?.length),
        evidenceExclusions: task.evidenceExclusions?.filter(path => !task.runtimePolicy?.critical.includes(path)),
        revision: citationRevision,
        operationalPaths: Object.keys(observations ?? {}),
        projectPaths: task.runtimePolicy?.profile === "project"
          ? [...task.runtimePolicy.paths, ...task.runtimePolicy.critical] : undefined,
      };
      if (!this.adapter.sendText) throw new ConfigurationError("Adaptador sem suporte ao verificador.");
      for (;;) {
        check();
        bundle.indexOffset = this.store.get(id).verifierIndexOffset ?? 0;
        const queueBefore = this.store.get(id).verifierPageQueue ?? [];
        const currentBatch = queueBefore.slice(0, 12);
        const guidance = task.verifier?.guidance;
        const finalRound = guidance === "final";
        bundle.needsPages = currentBatch.length ? currentBatch : undefined;
        activeOperation = "build_evidence";
        let delivery: ReturnType<typeof verifierEvidence>;
        let prompt: string;
        try {
          delivery = verifierEvidence(bundle);
          // Automatic chunks of a single recovered request keep their exact batch sizes.
          const retained = guidance && !bundle.indexOffset ? task.verifier?.supplemental ?? [] : [];
          const supplemental = [...new Set([...currentBatch, ...retained])].slice(0, 12);
          while (supplemental.length > currentBatch.length) {
            try {
              const candidate = verifierEvidence({ ...bundle, needsPages: supplemental });
              if (candidate.counts.pending <= delivery.counts.pending) {
                delivery = candidate;
                bundle.needsPages = supplemental;
                break;
              }
            } catch { /* Drop older optional pages until the requested batch fits. */ }
            supplemental.pop();
          }
          task = this.store.update(id, { verifier: { ...task.verifier!, supplemental } });
          this.store.recordDiagnostic(id, { operation: "build_evidence", result: "ok", phase: "verification",
            attempt: task.attempt, cycle: task.cycles, detailCount: delivery.pages.length });
          activeOperation = "build_prompt";
          prompt = buildVerifierPrompt(bundle, delivery, finalRound);
          if (mission && finalRound) prompt += "\nConfira as fontes atuais e as saídas disponíveis. Reprove se o material atual for insuficiente.";
          if (mission && guidance === "citation") prompt += "\nInclua checks para todos os requisitos. Cada met exige um índice de citação literal de sua própria @fonte, @extra ou @bloco. A aprovação exige citação de validacao.txt.";
          if (guidance && guidance !== "final") prompt += "\n" + ({
            page: "Pedido inválido. Use apenas IDs do índice atual ou emita parecer.",
            citation: "Referência inválida. Copie path e pageId do mesmo cabeçalho e um trecho literal da página entregue.",
            format: "Formato inválido. Responda apenas com o objeto JSON do protocolo, sem Markdown.",
            context: "Confira as páginas entregues. Não repita leituras já atendidas nesta revisão.",
          })[guidance];
          this.store.recordDiagnostic(id, { operation: "build_prompt", result: "ok", phase: "verification",
            attempt: task.attempt, cycle: task.cycles, detailCount: delivery.pages.length });
        } catch {
          this.store.recordDiagnostic(id, { operation: activeOperation, result: "error", cause: "local_prepare",
            phase: "verification", attempt: task.attempt, cycle: task.cycles });
          throw new InventoryFailure("Não foi possível preparar as evidências locais para a revisão.", "workspace_read_error");
        }
        const dispatchContextHash = hashText(prompt);
        if (sessionMode === "reconcile" && contextState.verifierDispatchContextHash !== dispatchContextHash) {
          throw new InventoryFailure("A sessão incerta não corresponde ao contexto enviado; descarte-a antes de iniciar revisão nova.",
            "workspace_read_error");
        }
        transport = true;
        const session = this.verifierSession(task);
        const state = { ...task.verifier!, evidence: { revision: citationRevision,
          pending: delivery.counts.pending, waived: delivery.counts.waived,
          exclusions: delivery.omissions.filter(o => o.source === "config").map(o => ({ path: o.path, source: "config" as const })),
        } };
        if (sessionMode === "new") {
          activeOperation = "create_session";
          await retryRead("create_session", () => this.adapter.create(session, { readOnly: true }));
          check();
        }
        if (sessionMode !== "reconcile") {
          activeOperation = "compare_workspace";
          let beforeSend: ReturnType<typeof runtimeRevision>;
          try { beforeSend = runtimeRevision(workspace, task.runtimePolicy); }
          catch { throw new InventoryFailure("Não foi possível conferir o projeto antes do envio.", "workspace_read_error"); }
          if (beforeSend.hash !== baseHash)
            throw new InventoryFailure("O projeto mudou antes do envio ao revisor. Revalide a entrega.", "workspace_changed");
          check();
          this.store.update(id, { verifierDispatchContextHash: dispatchContextHash,
            verifier: { ...state, dispatch: "sending" } });
          activeOperation = "send_prompt";
          const sendStarted = performance.now();
          this.store.recordDiagnostic(id, { operation: "send_prompt", result: "started", phase: "verification",
            attempt: task.attempt, cycle: task.cycles, dispatch: "sending" });
          try {
            await this.adapter.sendText(session, prompt);
            this.store.recordDiagnostic(id, { operation: "send_prompt", result: "ok", phase: "verification",
              attempt: task.attempt, cycle: task.cycles, durationMs: performance.now() - sendStarted, dispatch: "confirmed" });
          } catch (error) {
            this.store.recordDiagnostic(id, { operation: "send_prompt", result: "uncertain", cause: diagnosticCause(error),
              phase: "verification", attempt: task.attempt, cycle: task.cycles, durationMs: performance.now() - sendStarted,
              dispatch: "uncertain" });
            throw error;
          }
          check();
          this.store.update(id, { verifier: { ...state, dispatch: "sent" } });
          const known = new Set(task.verifierDeliveredPageIds ?? []);
          const fresh = delivery.pages.filter(p => !known.has(p.id)).length;
          this.store.event(id, `Revisor · rodada ${task.verifier!.rounds} · ${fresh} novas · ${delivery.pages.length - fresh} reenviadas · ${delivery.counts.pending} pendentes obrigatórias.`);
        }
        sessionMode = "continue";
        activeOperation = "poll_session";
        const reply = await retryRead("poll_session", () => this.pollVerifier(session, signal, check));
        transport = false;
        const afterPoll = this.store.get(id);
        this.store.update(id, {
          verifierDeliveredPageIds: [...new Set([...(afterPoll.verifierDeliveredPageIds ?? []), ...delivery.pages.map(page => page.id)])],
          verifierDeliveredPages: [...new Map([...(afterPoll.verifierDeliveredPages ?? []), ...delivery.pages]
            .map(page => [page.id, page] as const)).values()].slice(-120),
          verifierRequiredPageIds: [...new Set([...(afterPoll.verifierRequiredPageIds ?? []), ...delivery.requiredExcerpts])],
          verifierIndexComplete: !!afterPoll.verifierIndexComplete
            || (!delivery.nextIndex && !delivery.indexTruncated && delivery.unindexedFiles === 0),
          verifierEvidenceBlocked: !!afterPoll.verifierEvidenceBlocked
            || delivery.omissions.some(item => item.source !== "config") || delivery.unindexedFiles > 0,
        });
        let verdict: ReturnType<typeof validateReferences> | undefined;
        let needsPages: string[] | undefined;
        let recoveredPages: string[] | undefined;
        // Motivo específico do parecer inválido, sem resposta bruta nem segredos:
        // formato fora do esperado ≠ referência/página inválida ≠ transporte.
        let invalidReason = "Resposta ou referências inválidas.";
        activeOperation = "parse_reply";
        try {
          const parsed = parseVerifierReply(reply);
          if (parsed.needsPages) needsPages = parsed.needsPages;
          else if ("approved" in parsed) {
            try {
              const refs = parsed.references;
              const ids = refs.flatMap(ref => ref.pageId ? [ref.pageId] : []);
              const pageStore = this.store.get(id);
              const delivered = new Set(pageStore.verifierDeliveredPageIds ?? []);
              if (parsed.approved && ids.some(pageId => !delivered.has(pageId))) {
                throw new Error("O parecer cita página não confirmada como entregue nesta sessão.");
              }
              if (queueBefore.length > currentBatch.length) {
                throw new Error("Ainda há páginas solicitadas aguardando entrega.");
              }
              const required = pageStore.verifierRequiredPageIds ?? [];
              const complete = !!pageStore.verifierIndexComplete && !pageStore.verifierEvidenceBlocked
                && required.every(pageId => delivered.has(pageId));
              const accumulated = {
                ...delivery,
                counts: { ...delivery.counts, pending: complete ? 0 : 1 },
                indexTruncated: !complete,
                unindexedFiles: pageStore.verifierEvidenceBlocked ? 1 : complete ? 0 : 1,
                nextIndex: complete ? undefined : "pending-review-context",
                omissions: pageStore.verifierEvidenceBlocked
                  ? [...delivery.omissions, { path: "@protegido", reason: "Evidência obrigatória indisponível.", source: "capture" as const }]
                  : delivery.omissions,
                requiredExcerpts: required,
              };
              verdict = validateReferences(parsed, bundle, accumulated);
            }
            catch (error) {
              invalidReason = `Referência ou página inválida no parecer do verificador: ${redact(error instanceof Error ? error.message : "referência não confere").slice(0, 300)}`;
            }
          }
        } catch (error) {
          try { recoveredPages = recoverPageRequest(reply, delivery); }
          catch {
            invalidReason = `Resposta do verificador fora do formato esperado: ${redact(error instanceof Error ? error.message : "formato não reconhecido").slice(0, 300)}`;
          }
        }
        needsPages ??= recoveredPages;
        const knownBefore = new Set(afterPoll.verifierDeliveredPageIds ?? []);
        const novel = delivery.pages.filter(p => !knownBefore.has(p.id)).length;
        const indexed = new Set(delivery.available.map(p => p.id));
        const knownDelivered = new Set(this.store.get(id).verifierDeliveredPageIds ?? []);
        const distinct = [...new Set(needsPages ?? [])];
        const freshRequests = distinct.filter(pageId => indexed.has(pageId) && !knownDelivered.has(pageId)).length;
        const repeated = distinct.filter(pageId => knownDelivered.has(pageId)).length;
        const cursor = distinct.length === 1 && distinct[0] === delivery.nextIndex;
        const decision = needsPages ? cursor ? "cursor" : "request"
          : verdict ? verdict.approved ? "approved" : "rejected" : "invalid";
        this.store.recordDiagnostic(id, { operation: "parse_reply", result: verdict || needsPages ? "ok" : "error",
          cause: verdict || needsPages ? undefined : "invalid_contract", phase: "verification",
          attempt: task.attempt, cycle: task.cycles, round: task.verifier!.rounds,
          pages: { decision, final: finalRound, sent: delivery.pages.length, novel,
            pending: delivery.counts.pending, requested: distinct.length, freshRequests, repeated } });
        const current = check();
        if (task.validationCommand && !this.validationProofValid(current))
          throw new InventoryFailure("Prova incompatível durante a revisão; valide novamente.", "workspace_read_error");
        let final: ReturnType<typeof runtimeRevision>;
        activeOperation = "compare_workspace";
        try {
          final = runtimeRevision(workspace, task.runtimePolicy);
        } catch (error) {
          throw new InventoryFailure(
            `O projeto não pôde ser conferido durante a verificação: ${error instanceof Error ? redact(error.message) : "leitura falhou"}.`,
            "workspace_read_error");
        }
        const activity = activityNote(runtimeActivity(observations, final.observations));
        const comparison = final.hash !== baseHash
          ? `O projeto mudou durante a verificação (${this.inventoryDelta(inventory, final.files)}); o parecer foi descartado.`
          : "Validação preservada. Nenhum arquivo da entrega mudou durante a revisão.";
        this.store.recordDiagnostic(id, { operation: "compare_workspace", result: final.hash === baseHash ? "ok" : "error",
          cause: final.hash === baseHash ? undefined : "workspace_changed", phase: "verification",
          attempt: task.attempt, cycle: task.cycles, round: task.verifier!.rounds });
        if (current.lastValidation && task.validationCommand) {
          this.store.update(id, { lastValidation: { ...current.lastValidation, reviewComparison: `C→D: ${comparison}${activity}` } });
        }
        if (final.hash !== baseHash) {
          throw new InventoryFailure(
            comparison + activity,
            "workspace_changed");
        }
        if (activity) this.store.event(id, comparison + activity);
        if (needsPages) {
          if (finalRound) return pause("O revisor pediu novas páginas na rodada final.", "verifier_no_progress");
          this.store.event(id, cursor ? "Revisor avançou no índice de evidências."
            : `Pedido do revisor · ${freshRequests} novas · ${repeated} já entregues · ${distinct.length - freshRequests - repeated} fora do índice.`);
          let nextGuidance: "context" | "final" | "page" = "context";
          try {
            const progressDelivery = { ...delivery, pages: [...delivery.pages,
              ...[...knownDelivered].filter(pageId => !delivery.pages.some(page => page.id === pageId))
                .map(pageId => ({ id: pageId } as typeof delivery.pages[number]))] };
            const next = requestProgress(needsPages, progressDelivery, progress, task.maxEvidenceCollections);
            if (next.pause) {
              // requestProgress enforces two independent bounds. A seventh request can
              // contain new evidence. Never classify this as repeated reading by default.
              const stalled = next.noGain >= (task.maxEvidenceCollections || 2);
              if (manual || !this.full(current))
                return stalled ? pause(contextLimit, "verifier_no_progress")
                  : pause("Limite de rodadas de leitura atingido na revisão avulsa.", "verifier_round_limit");
              nextGuidance = "final";
            }
            progress = next;
            bundle.indexOffset = next.indexOffset;
            if (!next.indexOffset) {
              const pending = needsPages.filter(pageId => !knownDelivered.has(pageId));
              const queued = queueBefore.slice(currentBatch.length);
              const mergedQueue = [...new Set([...queued, ...pending])];
              if (mergedQueue.length > 120) return pause("Fila de páginas excedeu o teto seguro de 120 IDs recuperáveis.", "verifier_page_queue_limit");
              if (nextGuidance === "final") {
                // The final decision may carry one ordinary batch. Refuse a partial
                // decision with outstanding requests, including oversized recovery.
                if (mergedQueue.length > 12)
                  return pause("O lote final excede 12 páginas. Revisão pausada sem descartar provas obrigatórias.", "verifier_round_limit");
                const stalled = next.noGain >= (task.maxEvidenceCollections || 2);
                this.store.event(id, stalled
                  ? "Leituras repetidas. Solicitando parecer final."
                  : "Limite de rodadas atingido. Solicitando parecer final.");
              }
              this.store.update(id, { verifierPageQueue: mergedQueue, verifierIndexOffset: 0 });
              bundle.needsPages = undefined;
            } else {
              this.store.update(id, { verifierIndexOffset: next.indexOffset, verifierPageQueue: queueBefore.slice(currentBatch.length) });
              bundle.needsPages = undefined;
            }
          } catch {
            if (manual || !this.full(current) || ++invalid >= (task.maxInvalidReviews || 3))
              return pause("Página solicitada fora do índice da revisão.", "verifier_page_invalid");
            nextGuidance = "page";
          }
          task = this.prepareVerifier(current, current.validationOutput, false, manual,
            { invalid, transport: transportErrors, collections: progress.noGain, collectionRounds: progress.rounds }, "continue", nextGuidance);
          sessionMode = "continue";
          continue;
        }
        const remainingQueue = queueBefore.slice(currentBatch.length);
        if (remainingQueue.length) {
          this.store.update(id, { verifierPageQueue: remainingQueue });
          task = this.prepareVerifier(current, current.validationOutput, false, manual,
            { invalid, transport: transportErrors, collections: progress.noGain, collectionRounds: progress.rounds }, "continue");
          sessionMode = "continue";
          continue;
        }
        const missing = verdict?.checks?.filter(c=>c.status === "evidence").map(c=>c.id) ?? [];
        const defect = !!verdict?.checks?.some(c=>c.status === "gap");
        const proofOnly = !!mission && !!verdict && !verdict.approved && !defect && missing.length>0;
        // One bounded, read-only supplement. The same validation, inventory,
        // authorization, page delivery and citation checks still apply.
        if (mission && proofOnly && !manual && !finalRound && !task.verifier?.evidenceFocus?.length
            && this.full(current) && delivery.counts.pending === 0) {
          let expanded: ReturnType<typeof prepareMission>;
          try {
            expanded = prepareMission(this.store,current,workspace,{hash:baseHash,files:inventory},missing);
          } catch {
            return pause("Não foi possível conferir as fontes adicionais. Confira Progresso.", "mission_sources");
          }
          const extra = expanded?.sources.filter(s=>s.path.startsWith("@extra/")).length ?? 0;
          const previouslyMet = mission.book.history.at(-1)?.rows.some(
            (r,i)=>missing.includes(r.id) && r.status==="met" && r.binding===mission?.bindings[i]);
          if (expanded && (extra || previouslyMet)) {
            mission = bundle.mission = expanded;
            this.store.event(id, "Conferência final sem acionar o executor. Requisitos " + missing.join(", ")
              + " · fontes com trechos adicionais " + extra + ".");
            task = this.prepareVerifier(current, current.validationOutput, false, manual,
              {invalid,transport:transportErrors,collections:progress.noGain,collectionRounds:progress.rounds},
              "continue","final",missing);
            sessionMode = "continue";
            continue;
          }
        }
        const outcome = verdict ? verdict.approved ? "approved" : "rejected" : "invalid";
        const explanation = verdict ? redact(verdict.justification) : invalidReason;
        const details = proofOnly && verdict ? verdict.gaps.slice(0,12)
          .map((g,i)=>(i+1)+". "+redact(g).slice(0,700)).join("\n") : "";
        let stalled = false;
        const settled = this.store.transaction(() => {
          if (mission && verdict?.checks) stalled = rememberVote(this.store, current, mission, verdict.checks, current.verifierDeliveredPages);
          const updated = this.store.update(id, {
            verifierPageQueue: [], verifierIndexOffset: 0,
            ...(verdict ? { providerFailures: 0 } : {}),
            verifier: { ...current.verifier!, dispatch: "done", endedAt: Date.now(), verdict: outcome, reason: details ? explanation+"\n\n"+details : explanation,
              matrixDecision: !mission || !verdict ? undefined : proofOnly ? "evidence" : defect ? "gap" : "other",
              references: verdict?.references.map(({ path, pageId }) => ({ path: redact(path), pageId })) },
          });
          if (verdict?.approved) {
            this.store.event(id, `Verificador aprovou: ${explanation}`);
            this.completeStage(updated, `${completionReason} · Verificador aprovou.`, task.validationOutput);
          } else {
            this.store.event(id, `Verificador ${verdict ? "reprovou" : "sem veredito válido"}: ${explanation}`, "warning");
          }
          return updated;
        });
        if (!verdict) {
          if (finalRound) {
            invalid++;
            return pause("Parecer inválido na rodada final. " + explanation, "verifier_invalid_reviews");
          }
          if (++invalid >= (task.maxInvalidReviews || 3)) return pause(`Verificador não produziu veredito válido após ${invalid} respostas inválidas. Último motivo: ${explanation}`, "verifier_invalid_reviews");
          task = this.prepareVerifier(settled, task.validationOutput, false, manual,
            { invalid, transport: transportErrors, collections: progress.noGain, collectionRounds: progress.rounds }, "continue",
            invalidReason.startsWith("Referência") ? "citation" : "format");
          sessionMode = "continue";
          continue;
        }
        if (verdict.approved) return;
        if (proofOnly)
          return pause("Faltam provas para " + missing.join(", ") + ". Confira fontes e validação em Progresso. "
            + "Executor preservado. " + explanation.slice(0,500), "mission_evidence");
        if (stalled && !manual && this.full(current))
          return pause("Requisitos repetidos sem mudança nas fontes selecionadas. Confira os trechos e os comandos em Progresso.", "mission_loop");
        clearTimeout(this.validationTimers.get(id));
        this.validations.delete(id);
        this.store.update(id, { instructionAwaitingActivity: true });
        const refs = verdict.references.map(ref => {
          const page = citedPage(ref, delivery.pages, citationRevision, false);
          return page ? `${ref.path} #${page.id}` : ref.path;
        });
        const changes = filterPublicDiffs(reviewDiffs(bundle.diffs) ?? detail?.diffs ?? [],
          bundle.operationalPaths, bundle.projectPaths).diffs.map(d =>
          `${d.file} (${d.status}, +${d.additions}/-${d.deletions})`).join(", ");
        if (manual) {
          // "Somente verificação": the operator asked for a review, not for
          // editing. Register the veto and hand control back; repair stays
          // available as an explicit phase action.
          return pause("Verificador reprovou a entrega. O reparo exige autorização explícita; use a ação de continuar quando decidir.", "verifier_rejected_manual");
        }
        const sent = await this.sendCycle(settled, "reparo após reprovação do verificador", redact([
          ...(mission ? [
            "Matriz da tarefa. Preserve o que foi resolvido. Não gere relatórios sucessivos, hashes autorreferentes nem alterações cosméticas para entrar no diff.",
            "Para evidence, procure a prova nas fontes indicadas e só altere testes ou código se identificar lacuna real. Se faltar acesso ou comando, descreva exatamente o bloqueio.",
            ...mission.items.map(item => item.id + " " + verdict.checks?.find(r => r.id === item.id)?.status + " · " + item.title + " · " + item.paths.join(", ")),
          ] : []),
          "Pendências do verificador:", ...[explanation, ...verdict.gaps].map((gap, i) => `${i + 1}. ${gap}`),
          `Mudanças na revisão ${citationRevision}: ${changes.slice(0, 3000) || "sem patches disponíveis"}${changes.length > 3000 ? " [truncado]" : ""}`,
          `Referências: ${refs.join(", ") || delivery.pages.slice(0, 8).map(p => `${p.path} #${p.id}`).join(", ")}`,
          "Corrija e valide dentro dos limites originais. Termine com AUTOPILOT_DONE somente ao concluir ou AUTOPILOT_CONTINUE se houver pendências.",
        ].join("\n")));
        if (!sent) return pause("Verificador reprovou e não há ciclos disponíveis.", "verifier_rejected_no_cycles");
        return;
      }
    } catch (error) {
      const current = this.store.get(id);
      const keepForReconciliation = transport
        && !(error instanceof ConfigurationError)
        && ["sending", "sent"].includes(current.verifier?.dispatch ?? "");
      if (!keepForReconciliation || current.stopRequested) {
        try { await this.adapter.interrupt(this.verifierSession(task)); } catch { /* best effort */ }
      }
      if (current.stopRequested) {
        const limitReason = this.limit(current);
        return pause(current.reason === "Interrupção solicitada; aguardando confirmação." ? "Verificação interrompida." : current.reason,
          limitReason ? "limit" : "verifier_interrupted");
      }
      if (error instanceof ProviderBlocked) {
        const plan = waitPlan(current, error.limit, "verification", this.full(current) && !manual && !!hash);
        return pause(plan.reason, "provider_" + error.limit.kind, false, plan);
      }
      if (error instanceof InventoryFailure) {
        if (current.lastValidation && task.validationCommand && error.code === "workspace_read_error") {
          const diagnostic = transport || current.verifier?.dispatch === "sent"
            ? { reviewComparison: `C→D: ${error.message}` }
            : { dispatchComparison: `B→C (despacho): ${error.message}` };
          this.store.update(id, { lastValidation: { ...current.lastValidation, ...diagnostic } });
        }
        return pause(error.message, error.code);
      }
      if (error instanceof ConfigurationError) return pause(error.message, "verifier_config");
      this.store.recordDiagnostic(id, { operation: activeOperation, result: "error",
        cause: error instanceof InventoryFailure ? error.code : diagnosticCause(error),
        phase: "verification", attempt: task.attempt, cycle: task.cycles,
        dispatch: current.verifier?.dispatch === "sent" ? "confirmed" : current.verifier?.dispatch === "sending" ? "uncertain" : undefined });
      if (transport) return pause("Falha ao consultar a comunicação com o verificador. Confira a sessão de revisão antes de retomar.", "verifier_transport");
      return pause(failure, "workspace_read_error");
    }
  }

  private async beginValidation(task: Task, manual = false) {
    if (!task.validationCommand) throw new HttpError(409, "Nenhum comando de validação configurado; use a configuração de validação antes de executar.");
    if (this.validationJobs.has(task.id) || this.validations.has(task.id)) {
      throw new HttpError(409, "Já existe validação ou revisão em andamento nesta tarefa.");
    }
    const controller = new AbortController();
    this.validations.set(task.id, controller);
    let workspace: string;
    try {
      workspace = await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
    } catch {
      this.validations.delete(task.id);
      if (this.store.get(task.id).generation === task.generation)
        this.store.update(task.id, { status: "failed", reason: "Workspace inválido antes da validação." });
      return;
    }
    // A stop may arrive while the workspace is being checked.
    if (this.store.get(task.id).generation !== task.generation || controller.signal.aborted || this.stopping) {
      this.validations.delete(task.id);
      if (manual) throw new HttpError(409, "O estado mudou durante a preparação da validação.");
      return;
    }
    // Medição A: inventário imediatamente antes do comando autorizado.
    const execId = randomUUID();
    const startedAt = Date.now();
    const startGeneration = task.generation ?? 0;
    let before: ReturnType<typeof runtimeRevision> | undefined;
    let readFailure: string | undefined;
    try { before = runtimeRevision(workspace, task.runtimePolicy); }
    catch (error) { readFailure = error instanceof Error ? redact(error.message) : "Falha no inventário inicial."; }
    const basisRevision = before?.hash;
    this.store.transaction(() => {
      const current = this.store.get(task.id);
      // A manual (validate-only) run gets its own runtime window. Uma
      // revalidação liberada pela conferência é consumida já na largada:
      // uma única execução por conferência, mesmo se ela divergir de novo.
      this.store.update(task.id, {
        status: "validating", validationOutput: "",
        ...(manual ? { startedAt: Date.now(), lastActivityAt: Date.now() } : {}),
        ...(current.revalidation?.revalidationAllowed && !current.revalidation.reattemptUsed
          ? { revalidation: { ...current.revalidation, reattemptUsed: true } } : {}),
        resume: buildCheckpoint({ ...current, validationOutput: "" }, "validation", "validation_started", { revision: basisRevision }),
      });
      this.store.event(task.id, manual
        ? "Validação solicitada: executando somente o comando de validação autorizado (retomada por validação)."
        : "Validação solicitada: executando o comando de validação autorizado.");
    });
    this.armValidationTimeout(manual ? this.store.get(task.id) : task, controller);
    const job = validateSeries(task.validationCommand, workspace, controller.signal).then(async result => {
      const { output: _output, ...summary } = result;
      clearTimeout(this.validationTimers.get(task.id));
      this.validationTimers.delete(task.id);
      this.validations.delete(task.id);
      this.validationJobs.delete(task.id);
      const current = this.store.get(task.id);
      // Medição B: inventário imediatamente depois do comando. A prova nunca
      // é substituída por B quando houve divergência durante a execução.
      let after: ReturnType<typeof runtimeRevision> | undefined;
      try { after = runtimeRevision(workspace, task.runtimePolicy); }
      catch (error) { readFailure ??= error instanceof Error ? redact(error.message) : "Falha no inventário final."; }
      const divergedDuring = !!before && !!after && before.hash !== after.hash;
      const deltaAB = before && after ? validationDelta(before.files, after.files)
        : { modified: [], added: [], removed: [], omitted: 0,
            readError: !before ? "antes" : "depois" };
      const execution: ValidationExecution = {
        version: 1, id: execId, attempt: task.attempt, generation: startGeneration,
        startedAt, finishedAt: Date.now(),
        command: redact(task.validationCommand),
        commandHash: hashText(task.validationCommand),
        deliveryHash: hashText(task.result),
        policy: validationPolicy(task), readFailure,
        runtimeAB: runtimeActivity(before?.observations, after?.observations),
        observationsB: after?.observations,
        exitCode: result.exitCode ?? null,
        interrupted: !!current.stopRequested,
        ...(before ? { hashA: before.hash } : {}),
        ...(after ? { hashB: after.hash } : {}),
        deltaAB, divergedDuring,
      };
      execution.binding = proofBinding(task, result.output, execution);
      const affected = [...deltaAB.modified, ...deltaAB.added, ...deltaAB.removed].sort();
      let revalidation: RevalidationRecurrence | undefined = current.revalidation;
      if (result.ok && divergedDuring) {
        const key = [task.attempt, execution.deliveryHash, execution.commandHash, ...affected].join("|");
        const count = current.revalidation?.key === key ? current.revalidation.count + 1 : 1;
        revalidation = {
          ...(current.revalidation?.key === key ? current.revalidation : {}),
          key, count, decided: count >= 2,
          ...(count >= 2 ? { decidedAt: current.revalidation?.decidedAt ?? Date.now() } : {}),
          lastPaths: affected,
        };
      } else if (result.ok && before && after && !divergedDuring) {
        // Uma nova validação estável encerra a recorrência.
        revalidation = {
          key: current.revalidation?.key
            ?? [task.attempt, execution.deliveryHash, execution.commandHash].join("|"),
          count: 0, decided: false,
        };
      }
      const proof = {
        revision: basisRevision,
        summary: {
          ok: result.ok, exitCode: result.exitCode ?? null,
          cases: result.cases?.map(item => ({ name: item.name, ok: item.status === "passed" })),
          casesTruncated: result.casesTruncated, durationMs: result.durationMs,
        } as ValidationSummaryView,
      };
      const divergedReason = `Comando passou. O projeto mudou durante a validação. Arquivos: ${formatValidationDelta(deltaAB)}. A revisão segue bloqueada; use Conferir estado.`
        + activityNote(execution.runtimeAB);
      // Saída, execução medida, recorrência, índice B e histórico na mesma transação.
      let reportRecorded = false;
      let persisted = false;
      const persist = (patch: Partial<Task>) => this.store.transaction(() => {
        persisted = true;
        const updated = this.store.update(task.id, {
          resume: buildCheckpoint({ ...current, validationOutput: result.output }, "verification", "validation_ok", proof),
          ...patch, validationOutput: result.output,
          lastValidation: execution, revalidation,
        });
        if (after) this.store.saveValidationBaseline(task.id, execId, after.files);
        if (!reportRecorded) {
          reportRecorded = true;
          this.store.recordReport(task.id, { kind: "validation", at: Date.now(), attempt: task.attempt,
            command: task.validationCommand, result: summary });
        }
        return updated;
      });
      if (!current.stopRequested && result.ok && (!before || !after || execution.binding !== proofBinding(current, result.output, execution))) {
        const reason = `Validação sem prova utilizável: ${readFailure ?? "estado da tarefa alterado"}. Corrija e valide novamente.`;
        this.store.transaction(() => {
          persist({ status: "paused", recoverable: false, reason,
            resume: buildCheckpoint({ ...current, validationOutput: result.output }, "reconciliation", "workspace_read_error", proof) });
          this.store.event(task.id, reason, "warning");
        });
        return;
      }
      if (manual) {
        // Validate-only: run the authorized command once, record the result and
        // hand control back to the operator; no repair, no verifier, no executor.
        const settled = this.store.get(task.id);
        const diverged = result.ok && divergedDuring && !settled.stopRequested;
        const phase: ResumePhase = diverged ? "reconciliation" : result.ok ? "verification" : "repair";
        const reason = settled.stopRequested
          ? (settled.reason === "Interrupção solicitada; aguardando confirmação." ? "Validação interrompida pelo usuário." : settled.reason)
          : diverged ? divergedReason
          : result.ok
            ? "Validação concluída (só validação). Próxima ação sugerida: repetir somente a revisão, se houver verificador configurado."
            : `Validação (só validação) falhou (código de saída ${result.exitCode ?? "indisponível"}); saída registrada. Nenhum reparo automático foi disparado.`;
        this.store.transaction(() => {
          persist({
            status: settled.stopRequested ?? "paused", stopRequested: null, recoverable: false,
            reason,
            resume: buildCheckpoint({ ...settled, validationOutput: result.output }, phase,
              settled.stopRequested ? "validation_interrupted"
                : diverged ? "validation_diverged" : result.ok ? "validation_ok" : "validation_failed", proof),
          });
          this.store.event(task.id, diverged ? reason
            : result.ok
              ? "Validação por fase concluída; resultado registrado para a próxima revisão."
              : "Validação por fase falhou; saída registrada sem disparar reparo.",
            result.ok && !diverged ? undefined : "warning");
        });
        return;
      }
      // Autonomia total: validação reprovada vira reparo na mesma sessão;
      // aprovada mas agente sinalizou incompleto vira continuação. Divergência
      // durante o comando pausa de forma conservadora, sem verificador nem executor.
      if (!current.stopRequested && result.ok && divergedDuring) {
        this.store.transaction(() => {
          const settledNow = this.store.get(task.id);
          persist({
            status: "paused", stopRequested: null, recoverable: false, reason: divergedReason,
            resume: buildCheckpoint({ ...settledNow, validationOutput: result.output },
              "reconciliation", "validation_diverged", proof),
          });
          this.store.event(task.id, divergedReason, "warning");
        });
        return;
      }
      if (!current.stopRequested && this.full(current)) {
        const withOutput = persist({});
        if (!result.ok) {
          const sent = await this.sendCycle(withOutput, "reparo automático após validação reprovada",
            `A validação determinística falhou (código de saída ${result.exitCode ?? "indisponível"}). Comando: ${redact(current.validationCommand)}\n\nSaída:\n${redact(result.output).slice(-6000)}\n\nCorrija a causa, execute a validação você mesmo até passar e conclua o objetivo sem aguardar o usuário. Termine com AUTOPILOT_DONE na última linha somente quando estiver totalmente feito e a validação passar; se ainda faltar algo, AUTOPILOT_CONTINUE e o que falta.`);
          if (sent) return;
          if (this.autoRetryOrFail(this.store.get(task.id), "Comando de validação falhou.")) return;
        } else if (completionSignal(current.result) === "continue") {
          const sent = await this.sendCycle(withOutput, "continuação automática",
            "A validação passou, mas você sinalizou AUTOPILOT_CONTINUE. Termine o que falta sem aguardar o usuário, revalide e responda com AUTOPILOT_DONE na última linha quando estiver totalmente concluído.");
          if (sent) return;
          this.store.transaction(() => {
            const settledNow = this.store.get(task.id);
            this.store.update(task.id, {
              status: "paused", recoverable: false,
              reason: "Limite de ciclos atingido; validação passou, mas o agente informou trabalho pendente.",
              resume: buildCheckpoint(settledNow, "confirmation", "cycles_exhausted", proof),
            });
            this.store.event(task.id, "Ciclos esgotados com trabalho pendente após validação.", "warning");
          });
          return;
        }
      }
      const settled = this.store.get(task.id);
      if (!settled.stopRequested && result.ok) {
        const ready = persisted ? settled : persist({});
        await this.maybeVerifyThenComplete(ready, "Validação aprovada.", result.output, result);
        return;
      }
      this.store.transaction(() => {
        const settledNow = this.store.get(task.id);
        persist({
          status: settled.stopRequested ?? "failed",
          stopRequested: null,
          reason: settled.stopRequested
            ? settled.reason === "Interrupção solicitada; aguardando confirmação." ? "Validação interrompida pelo usuário." : settled.reason
            : `Comando de validação falhou (código de saída ${result.exitCode ?? "indisponível"}).`,
          resume: buildCheckpoint({ ...settledNow, validationOutput: result.output }, "repair",
            settled.stopRequested ? "validation_interrupted" : "validation_failed", proof),
        });
        this.store.event(task.id, "Validação encerrada sem aprovação.", "warning");
      });
    }).catch(error => {
      clearTimeout(this.validationTimers.get(task.id));
      this.validationTimers.delete(task.id);
      this.validations.delete(task.id);
      this.validationJobs.delete(task.id);
      console.error(`Autopilot: falha ao registrar validação da tarefa ${task.id}.`, error);
    });
    this.validationJobs.set(task.id, job);
  }

  private armValidationTimeout(task: Task, controller: AbortController) {
    clearTimeout(this.validationTimers.get(task.id));
    this.validationTimers.delete(task.id);
    if (task.maxRuntimeMinutes === 0) return;
    const elapsed = task.startedAt ? Date.now() - task.startedAt : 0;
    const remaining = Math.max(1, task.maxRuntimeMinutes * 60_000 - elapsed);
    this.validationTimers.set(task.id, setTimeout(() => {
      if (!this.store.get(task.id).stopRequested) {
        this.store.update(task.id, { stopRequested: "paused", reason: task.status === "verifying" ? "Tempo do verificador esgotado." : "Tempo de validação esgotado." });
      }
      controller.abort();
    }, remaining));
  }
}
