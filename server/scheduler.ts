import { randomUUID } from "node:crypto";
import type { Adapter } from "./adapter";
import { Store } from "./store";
import { validate } from "./validator";
import { resolveWorkspace } from "./workspace";
import type { Mode, Task, TaskLimits } from "../shared/types";
import { ConfigurationError, HttpError } from "./errors";
import { completionSignal } from "./opencode-public";
import { discoverValidationCommand } from "./validation-discovery";
import { Supervisor } from "./supervisor";

export class Scheduler {
  readonly supervisor: Supervisor;
  connection = { ok: false, message: "Verificando conexão…" };
  private tickPromise?: Promise<void>;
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
      if (task.status === "validating") {
        const full = task.autonomy !== "supervised" && !task.stopRequested;
        this.store.transaction(() => {
          if (!full) this.store.paused = true;
          this.store.update(task.id, {
            status: task.stopRequested ?? "paused", stopRequested: null, recoverable: full,
            reason: full
              ? "Validação interrompida por reinicialização; nova tentativa automática conferirá o estado antes de repetir."
              : "Validação interrompida por reinicialização. Confira os processos antes de liberar a fila.",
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
      if (task.status === "running" || task.status === "validating") {
        try {
          this.stopTask(task.id, "paused");
          // Shutdown não é decisão do usuário: no restart a autonomia retoma.
          if (task.autonomy !== "supervised") this.store.update(task.id, { recoverable: true });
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
        this.store.update(id, { status: target, recoverable: false, nextAttemptAt: null, reason: target === "paused" ? "Pausada pelo usuário." : "Cancelada pelo usuário." });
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
        if (task.status === "running" || task.status === "validating") this.stopTask(task.id, "paused");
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
    if (!["failed", "paused"].includes(task.status) || task.stopRequested) throw new HttpError(409, "Aguarde o encerramento antes de tentar novamente.");
    if (task.maxAttempts > 0 && task.attempt >= task.maxAttempts) throw new HttpError(409, "Limite de tentativas atingido.");
    if (task.mode !== this.mode) throw new HttpError(409, "Esta tarefa pertence a outro modo de execução.");
    // Retry manual é uma nova autorização: zera ciclos e orçamento acumulado.
    this.prepareRetry(task, 0, true);
    this.store.event(id, `Nova tentativa autorizada. Sessão anterior: ${task.sessionId ?? "nenhuma"}.`);
  }

  updateLimits(id: string, limits: Partial<TaskLimits>) {
    const task = this.store.get(id);
    if (task.status === "cancelled" || (task.status === "completed" && !task.instructionsReady)) throw new HttpError(409, "A tarefa já foi encerrada.");
    const updated = this.store.transaction(() => {
      const next = this.store.update(id, limits);
      this.store.event(id, `Limites atualizados pelo usuário (0 = ilimitado): ${Object.entries(limits).map(([key, value]) => `${key}=${value}`).join(", ")}. Consumo e sessão preservados.`);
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
        this.store.update(task.id, { status: "paused", recoverable: false, reason: "Sessão anterior indisponível; instruções adicionais preservadas." });
        return;
      }
      const item = current.instructionsQueue?.find(entry => entry.status === "pending");
      if (!item) return;
      const observed = this.store.update(task.id, {
        tokens: Math.max(current.tokens, snapshot.tokens), costUsd: Math.max(current.costUsd, snapshot.costUsd),
      });
      const maxCycles = this.maxCycles(observed);
      const limit = this.limit(observed, true)
        || (maxCycles > 0 && (observed.cycles ?? 0) >= maxCycles ? "Limite de ciclos atingido." : undefined);
      if (limit) {
        this.store.update(task.id, { status: "paused", recoverable: false, reason: `${limit} Edite os limites e retome para iniciar as próximas instruções.` });
        return;
      }
      const hasPreviousBatch = current.instructionsQueue?.some(entry => entry.status === "completed");
      this.store.transaction(() => {
        this.store.update(task.id, {
          status: "running", instructionsReady: false, recoverable: false,
          instructionsQueue: current.instructionsQueue!.map(entry => entry.id === item.id
            ? { ...entry, status: "running", startedAt: Date.now() } : entry),
          ...(!hasPreviousBatch ? { initialResult: current.result, initialValidationOutput: current.validationOutput } : {}),
          result: "", validationOutput: "", lastActivityAt: Date.now(), activityKey: snapshot.activityKey,
          cycles: (current.cycles ?? 0) + 1, instructionDispatch: "prepared", instructionAwaitingActivity: true,
          reason: "Enviando próximas instruções à mesma sessão.",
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
    if (this.stopping || this.tickPromise) throw new HttpError(409, "Aguarde a sincronização da fila e tente novamente.");
    const task = this.store.get(id);
    if (task.status !== "paused" || task.stopRequested || task.dispatch !== "sent" || !task.sessionId) {
      throw new HttpError(409, "É necessário uma sessão pausada com interrupção confirmada.");
    }
    if (task.mode !== "opencode" || task.mode !== this.mode || !this.adapter.continue) {
      throw new HttpError(409, "Esta tarefa não permite retomar a sessão no modo atual.");
    }
    if (this.store.paused || this.store.list().some(t => t.status === "running" || t.status === "validating" || t.stopRequested)) {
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
      if (current.status !== "paused" || current.stopRequested || this.store.paused || this.stopping) {
        throw new HttpError(409, "A tarefa ou a fila mudou durante a retomada.");
      }
      const costUsd = Math.max(current.costUsd, snapshot.costUsd);
      if (current.maxCostUsd > 0 && (current.spentCostUsd ?? 0) + costUsd >= current.maxCostUsd) {
        throw new HttpError(409, "O limite de custo configurado foi atingido.");
      }
      const tokens = Math.max(current.tokens, snapshot.tokens);
      if (!longRunning && current.maxTokens > 0 && (current.spentTokens ?? 0) + tokens >= current.maxTokens) {
        throw new HttpError(409, "Edite o limite de tokens antes de retomar.");
      }
      if (!longRunning && this.maxCycles(current) > 0 && (current.cycles ?? 0) >= this.maxCycles(current)) {
        throw new HttpError(409, "Edite o limite de ciclos antes de retomar.");
      }
      const resumed = this.store.transaction(() => {
        const next = this.store.update(id, {
          ...(longRunning ? { maxTokens: 0, maxRuntimeMinutes: 480, maxCycles: (current.cycles ?? 0) + 100, autonomy: "full" as const } : {}),
          startedAt: Date.now(), lastActivityAt: Date.now(),
          tokens, costUsd, nextAttemptAt: null,
          recoverable: false,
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
    const parts = [
      task.reason ? `Motivo do encerramento anterior: ${task.reason}` : "",
      task.result ? `Resultado parcial anterior:\n${task.result.slice(-4000)}` : "",
      task.validationOutput ? `Saída da validação anterior:\n${task.validationOutput.slice(-4000)}` : "",
    ].filter(Boolean);
    return parts.join("\n\n").slice(-8000);
  }

  /** Arquiva a tentativa e recoloca na fila (manual ou automática com backoff). */
  private prepareRetry(task: Task, delayMs: number, manual = false) {
    this.store.transaction(() => {
      this.store.db.prepare("INSERT OR REPLACE INTO attempts VALUES (?, ?, ?)").run(task.id, task.attempt, JSON.stringify(task));
      this.store.update(task.id, {
        status: "pending", sessionId: null, promptId: null, dispatch: "prepared",
        startedAt: null, lastActivityAt: null, activityKey: "", tokens: 0, costUsd: 0,
        result: "", validationOutput: "", stopRequested: null, recoverable: false,
        instructionDispatch: undefined, instructionAwaitingActivity: false,
        retryContext: this.retryContext(task),
        nextAttemptAt: delayMs > 0 ? Date.now() + delayMs : null,
        reason: delayMs > 0 ? `Nova tentativa automática em ${Math.round(delayMs / 1000)}s.` : "",
        ...(manual ? { cycles: 0, spentTokens: 0, spentCostUsd: 0 } : {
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
  private async sendCycle(task: Task, kind: string, text: string): Promise<boolean> {
    const maxCycles = this.maxCycles(task);
    if (!this.adapter.continue || (maxCycles > 0 && (task.cycles ?? 0) >= maxCycles)) return false;
    const updated = this.store.transaction(() => {
      const next = this.store.update(task.id, {
        status: "running", stopRequested: null, recoverable: false,
        cycles: (task.cycles ?? 0) + 1, lastActivityAt: Date.now(),
        reason: `Autonomia total: ${kind} (ciclo ${(task.cycles ?? 0) + 1}/${maxCycles || "ilimitado"}).`,
      });
      this.store.event(task.id, `Autonomia total: ${kind} enviado à mesma sessão (ciclo ${next.cycles}/${maxCycles || "ilimitado"}).`);
      return next;
    });
    try {
      await this.adapter.continue(updated, text);
      return true;
    } catch {
      const current = this.store.get(task.id);
      if (current.stopRequested) return true;
      this.store.update(task.id, {
        stopRequested: "paused", recoverable: true,
        reason: "Falha ao enviar continuação automática; recuperação automática pendente.",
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
    if (task.idleTimeoutMinutes > 0 && !awaitingInput && task.status !== "validating" && task.lastActivityAt
      && now - task.lastActivityAt >= task.idleTimeoutMinutes * 60_000) return "Limite de inatividade atingido.";
  }

  async tick() {
    if (this.tickPromise || this.stopping) return;
    const work = this.runTick();
    this.tickPromise = work;
    try { await work; } finally { this.tickPromise = undefined; }
  }

  private async runTick() {
    const connectionBefore = `${this.connection.ok}:${this.connection.message}`;
    try {
      const active = this.store.list().find(t => t.status === "running" || t.status === "validating" || t.stopRequested);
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
      // Pausas recuperáveis (entrega/conexão/shutdown/validação interrompida)
      // voltam para a fila sozinhas na autonomia total.
      for (const task of this.store.list()) {
        if (task.status === "paused" && task.recoverable && this.full(task)
          && (task.maxAttempts === 0 || task.attempt < task.maxAttempts)) {
          this.prepareRetry(task, 0);
          this.store.event(task.id, "Autonomia total: tarefa recuperada automaticamente e recolocada na fila.", "warning");
        }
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
        `Etapa anterior concluída: ${previous.title}`,
        `Objetivo anterior: ${previous.objective.slice(0, 2000)}`,
        `Resultado público:\n${previous.result.slice(-8000)}`,
        `Validação: ${previous.reason}\n${previous.validationOutput.slice(-2000)}`,
      ].join("\n\n");
    }
    // IDs and intent are committed before any network call.
    task = this.store.transaction(() => {
      const running = this.store.update(task.id, {
        workspace,
        previousTaskContext,
        status: "running", attempt: task.attempt + 1, startedAt: Date.now(), lastActivityAt: Date.now(),
        nextAttemptAt: null, recoverable: false, reason: "",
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
      && task.status === "running" && this.full(task)) {
      const nudged = await this.sendCycle(task, "empurrão por inatividade",
        "Você ficou inativo sem concluir o objetivo. Continue agora, sem aguardar o usuário: retome de onde parou, decida o que faltar, implemente, teste e corrija até concluir. Termine com AUTOPILOT_DONE somente quando estiver totalmente feito e verificado; se ainda faltar algo, termine com AUTOPILOT_CONTINUE e o que falta.");
      if (nudged) return;
    }
    if (limit && !task.stopRequested) {
      task = this.store.transaction(() => {
        const updated = this.store.update(task.id, { stopRequested: "paused", recoverable: false, reason: limit });
        this.store.event(task.id, limit, "warning");
        return updated;
      });
      this.validations.get(task.id)?.abort();
    }
    if (task.status === "validating") return;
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
          this.store.update(task.id, {
            status, stopRequested: null, tokens: snapshot.tokens, costUsd: snapshot.costUsd,
            result: snapshot.result || current.result,
            reason: current.reason === "Interrupção solicitada; aguardando confirmação."
              ? status === "cancelled" ? "Cancelada pelo usuário." : "Pausada pelo usuário."
              : current.reason,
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
        tokens: snapshot.tokens, costUsd: snapshot.costUsd,
        // Persist the public partial result on every snapshot; never erase it
        // when a later page has no assistant text yet.
        result: snapshot.result || current.result,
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
        this.store.update(task.id, { stopRequested: "paused", recoverable: this.full(task), reason: "Checkpoint sem confirmação de entrega. Reenvio automático bloqueado." });
        return;
      }
      if (snapshot.active || !snapshot.outcome) return;
      if (snapshot.outcome !== "succeeded") {
        const detail = snapshot.error ? ` ${snapshot.error}` : "";
        const reason = `Sessão encerrada: ${snapshot.outcome}.${detail}`;
        const current = this.store.update(task.id, { result: snapshot.result || task.result, reason });
        if (this.autoRetryOrFail(current, reason)) return;
        this.store.transaction(() => {
          this.store.update(task.id, { status: "failed", reason });
          this.store.event(task.id, `A sessão terminou sem sucesso.${detail}`, "error");
        });
        return;
      }
      task = this.store.update(task.id, { result: snapshot.result || task.result });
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
          this.store.update(task.id, { status: "paused", recoverable: false, reason: "Limite de ciclos atingido; o agente ainda informou trabalho pendente." });
          this.store.event(task.id, "Ciclos esgotados com trabalho pendente; resultado não foi marcado como concluído.", "warning");
          return;
        }
      }
      this.completeStage(task, this.mode === "demo" ? "Simulação concluída; nenhum teste foi executado." : "Sessão concluída; sem validação determinística configurada.");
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

  private async beginValidation(task: Task) {
    let workspace: string;
    try {
      workspace = await resolveWorkspace(this.workspaceRoot, task.workspace, this.allowAnyWorkspace);
    } catch {
      this.store.update(task.id, { status: "failed", reason: "Workspace inválido antes da validação." });
      return;
    }
    // A stop may arrive while the workspace is being checked.
    task = this.store.get(task.id);
    if (task.stopRequested) return;
    this.store.transaction(() => {
      this.store.update(task.id, { status: "validating" });
      this.store.event(task.id, "Executando o comando de validação autorizado.");
    });
    const controller = new AbortController();
    this.validations.set(task.id, controller);
    this.armValidationTimeout(task, controller);
    const job = validate(task.validationCommand, workspace, controller.signal).then(async result => {
      clearTimeout(this.validationTimers.get(task.id));
      this.validationTimers.delete(task.id);
      this.validations.delete(task.id);
      this.validationJobs.delete(task.id);
      const current = this.store.get(task.id);
      const approved = result.ok && !current.stopRequested;
      // Autonomia total: validação reprovada vira reparo na mesma sessão;
      // aprovada mas agente sinalizou incompleto vira continuação.
      if (!current.stopRequested && this.full(current)) {
        const withOutput = this.store.update(task.id, { validationOutput: result.output });
        if (!result.ok) {
          const sent = await this.sendCycle(withOutput, "reparo automático após validação reprovada",
            `A validação determinística falhou. Comando: ${current.validationCommand}\n\nSaída:\n${result.output.slice(-6000)}\n\nCorrija a causa, execute a validação você mesmo até passar e conclua o objetivo sem aguardar o usuário. Termine com AUTOPILOT_DONE na última linha somente quando estiver totalmente feito e a validação passar; se ainda faltar algo, AUTOPILOT_CONTINUE e o que falta.`);
          if (sent) return;
          if (this.autoRetryOrFail(this.store.get(task.id), "Comando de validação falhou.")) return;
        } else if (completionSignal(current.result) === "continue") {
          const sent = await this.sendCycle(withOutput, "continuação automática",
            "A validação passou, mas você sinalizou AUTOPILOT_CONTINUE. Termine o que falta sem aguardar o usuário, revalide e responda com AUTOPILOT_DONE na última linha quando estiver totalmente concluído.");
          if (sent) return;
          this.store.update(task.id, { status: "paused", recoverable: false, reason: "Limite de ciclos atingido; validação passou, mas o agente informou trabalho pendente." });
          this.store.event(task.id, "Ciclos esgotados com trabalho pendente após validação.", "warning");
          return;
        }
      }
      const settled = this.store.get(task.id);
      if (!settled.stopRequested && result.ok) {
        this.completeStage(settled, "Validação aprovada.", result.output);
        return;
      }
      this.store.transaction(() => {
        this.store.update(task.id, {
          status: settled.stopRequested ?? (result.ok ? "completed" : "failed"),
          stopRequested: null, validationOutput: result.output,
          reason: settled.stopRequested
            ? settled.reason === "Interrupção solicitada; aguardando confirmação." ? "Validação interrompida pelo usuário." : settled.reason
            : result.ok ? "Validação aprovada." : "Comando de validação falhou.",
        });
        this.store.event(task.id, approved ? "Validação aprovada e resultado salvo." : "Validação encerrada sem aprovação.", approved ? "info" : "warning");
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
        this.store.update(task.id, { stopRequested: "paused", reason: "Tempo de validação esgotado." });
      }
      controller.abort();
    }, remaining));
  }
}
