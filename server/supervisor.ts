import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type { Adapter, SessionSnapshot } from "./adapter";
import type { Store } from "./store";
import type { Task } from "../shared/types";
import type { SupervisedObjective, SupervisedQueue, SupervisedRun, SupervisedLimits, Evidence, MicroReview } from "../shared/supervised";
import { reportedUsage } from "../shared/supervised";
import { SupervisedStore, digest, projectKey } from "./supervised-store";
import { auditSources, backupProject, contained, objectiveReport, redact, revision, sourceChanged, writeViews } from "./supervised-files";
import { addRequirements, decideAudit, parseCases, parseReply, planSchema, protocolPrompt, reviewSchema } from "./supervised-protocol";
import { validate, type ValidationResult } from "./validator";
import { HttpError } from "./errors";
import { projectRoot } from "./config";
import { resolveWorkspace } from "./workspace";

function pendingTasks(q: SupervisedQueue, requirements: SupervisedObjective["requirements"]) {
  return q.rigorous ? requirements.filter(r => r.kind !== "option" && r.status !== "validated").map(r => r.id) : undefined;
}

type Runner = (command: string, workspace: string, signal: AbortSignal) => Promise<ValidationResult>;
const terminal = new Set(["completed", "skipped"]);

/** Persistent state machine. AI messages are proposals; only this engine commits a completion. */
export class Supervisor {
  readonly db: SupervisedStore;
  private working = false;
  notifyObjective?: (objective: SupervisedObjective) => Promise<void>;

  private alert(o: SupervisedObjective) {
    const notify = this.notifyObjective;
    if (!notify) return;
    // Nested transactions may still roll back. Check the committed state first.
    queueMicrotask(() => {
      if (this.store.db.isOpen && this.db.objective(o.id).status === o.status) void notify(o);
    });
  }
  private testJobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  constructor(
    readonly store: Store, readonly adapter: Adapter, readonly root: string, readonly allowAny: boolean,
    readonly enabled: boolean, readonly artifactRoot = join(projectRoot, "data", "supervised"), readonly runner: Runner = validate,
  ) { this.db = new SupervisedStore(store); }

  blocksWorkspace(workspace: string) {
    return this.db.state().objectives.some(o => o.status === "running" || o.stopRequested
      ? projectKey(this.db.queue(o.queueId).workspace) === projectKey(workspace) : false);
  }
  pauseAll() {
    for (const q of this.db.state().queues) this.pauseQueue(q.id);
  }
  pauseQueue(id: string) {
    this.store.transaction(() => {
      const queue = this.db.queue(id);
      this.db.saveQueue({ ...queue, status: "paused", reason: "Pausa solicitada pelo usuário." });
      for (const o of this.db.state().objectives.filter(o => o.queueId === id && o.status === "running")) {
        this.db.update(o.id, { stopRequested: o.stopRequested ?? "paused", reason: "Pausa solicitada pelo usuário." });
        this.testJobs.get(o.id)?.controller.abort();
      }
    });
  }
  resumeQueue(id: string) {
    this.store.transaction(() => {
      const q = this.db.queue(id);
      const blocked = this.db.state().objectives.find(o => o.queueId === id && !terminal.has(o.status) && o.status !== "pending" && o.status !== "running");
      if (blocked) throw new HttpError(409, "Retome, tente novamente ou pule o objetivo bloqueado primeiro.");
      this.db.saveQueue({ ...q, status: "running", reason: "", startedAt: q.startedAt ?? Date.now() });
    });
  }
  controlObjective(id: string, action: "resume" | "retry" | "skip" | "cancel" | "audit", reason = "") {
    this.store.transaction(() => {
      const o = this.db.objective(id);
      const q = this.db.queue(o.queueId);
      if (action === "cancel") {
        if (terminal.has(o.status)) throw new HttpError(409, "Objetivo encerrado.");
        this.db.saveQueue({ ...q, status: "paused" });
        if (o.status === "running" || o.stopRequested) this.db.update(id, { stopRequested: "cancelled", reason: "Cancelamento solicitado." });
        else this.db.update(id, { status: "cancelled", reason: "Cancelado pelo usuário." });
        this.testJobs.get(id)?.controller.abort();
        return;
      }
      if (o.status === "running" || o.stopRequested || this.testJobs.has(id)) throw new HttpError(409, "Pause e aguarde a reconciliação primeiro.");
      if (action === "skip") {
        if (!reason.trim()) throw new HttpError(400, "Informe o motivo para pular.");
        if (o.status === "completed") throw new HttpError(409, "Um objetivo concluído não pode ser pulado.");
        this.db.update(id, { status: "skipped", reason: `Pulado pelo usuário: ${reason}`, report: objectiveReport({ ...o, status: "skipped", reason }) });
        if (this.db.claim(q, o)) this.db.release(q, o);
        this.store.event(id, `Supervisionado: objetivo pulado — ${redact(reason)}`, "warning");
        return;
      }
      if (["completed", "skipped", "cancelled"].includes(o.status)) throw new HttpError(409, "Cadastre uma nova execução para este objetivo encerrado.");
      if (this.db.state().objectives.some(other => other.queueId === o.queueId && other.position < o.position && !terminal.has(other.status))) {
        throw new HttpError(409, "Resolva os objetivos anteriores primeiro.");
      }
      if (action === "audit" && q.rigorous && !["testing", "auditing", "blind"].includes(o.phase)) {
        throw new HttpError(409, "Conclua o planejamento e as microtarefas antes de revalidar.");
      }
      const run = o.runs.at(-1);
      if ((o.limits.maxNoProgress > 0 && o.noProgress >= o.limits.maxNoProgress)
        || (o.limits.maxCorrections > 0 && o.corrections > o.limits.maxCorrections)) {
        throw new HttpError(409, "Edite os limites de correções/ausência de progresso antes de retomar. Os contadores serão preservados.");
      }
      // Retry changes no budget/counter. Reconciliation still runs before a new prompt.
      this.db.update(id, {
        status: "running", reason: reason || "Retomada solicitada; reconciliando checkpoint.",
        ...(action === "retry" ? { replaceExecutor: true } : {}),
        ...(action === "audit" ? { phase: "testing", testCursor: 0 } : {}),
      });
      if (run && run.dispatch === "done" && o.phase === "testing" && action !== "audit") {
        // A command interrupted by a crash must not be rerun implicitly.
        this.db.update(id, { testCursor: o.testCursor });
      }
      this.db.saveQueue({ ...q, status: "running", startedAt: q.startedAt ?? Date.now(), reason: "" });
      this.store.event(id, `Supervisionado: ${action}; limites e consumo preservados.`);
    });
  }
  editLimits(queueId: string, limits: Partial<SupervisedLimits>, objectiveId?: string) {
    if (objectiveId) {
      const o = this.db.objective(objectiveId);
      if (o.queueId !== queueId) throw new HttpError(400, "Objetivo pertence a outra fila.");
      this.db.update(o.id, { limits: { ...o.limits, ...limits } });
    } else {
      const q = this.db.queue(queueId);
      this.db.saveQueue({ ...q, limits: { ...q.limits, ...limits } });
    }
  }
  private checkpoint(o: SupervisedObjective, reason: string) {
    const run = o.runs.at(-1);
    return { at: Date.now(), phase: o.phase, sessionId: run?.sessionId ?? null, lastEventId: run?.lastEventId ?? "", revision: o.revision ?? o.baseline?.hash ?? "", reason };
  }
  private publish(q: SupervisedQueue, o: SupervisedObjective) {
    this.db.update(o.id, { checkpoint: this.checkpoint(o, o.reason) });
    writeViews(q.workspace, q, this.db.state().objectives.filter(item => item.queueId === q.id), this.db.objective(o.id));
  }
  private pause(q: SupervisedQueue, o: SupervisedObjective, reason: string, status: "paused" | "blocked" | "failed" = "paused") {
    this.store.transaction(() => {
      this.db.saveQueue({ ...this.db.queue(q.id), status: "paused", reason });
      const updated = this.db.update(o.id, { status, stopRequested: null, reason });
      this.db.update(o.id, { checkpoint: this.checkpoint(updated, reason), report: objectiveReport(updated) });
      this.alert(updated);
      this.store.event(o.id, `Supervisionado: ${reason}`, "warning");
    });
  }
  private budget(q: SupervisedQueue, o: SupervisedObjective) {
    for (const [limits, items, startedAt, label] of [
      [o.limits, [o], o.startedAt, "objetivo"],
      [q.limits, this.db.state().objectives.filter(item => item.queueId === q.id), q.startedAt, "fila"],
    ] as const) {
      const usage = reportedUsage(items);
      if (limits.maxRuntimeMinutes > 0 && startedAt && Date.now() - startedAt >= limits.maxRuntimeMinutes * 60_000) return `Limite de tempo do ${label} atingido.`;
      if (limits.maxTokens > 0 && usage.tokens >= limits.maxTokens) return `Limite de tokens do ${label} atingido.`;
      if (limits.maxCostUsd > 0 && usage.costUsd >= limits.maxCostUsd) return `Limite de custo do ${label} atingido.`;
      if (limits.maxCorrections > 0 && [...items].reduce((n, item) => n + item.corrections, 0) > limits.maxCorrections) return `Limite de correções do ${label} atingido.`;
      if (limits.maxNoProgress > 0 && [...items].reduce((n, item) => n + item.noProgress, 0) >= limits.maxNoProgress) return `Limite sem progresso do ${label} atingido.`;
    }
    return "";
  }
  private noProgress(q: SupervisedQueue, o: SupervisedObjective, reason: string) {
    o = this.db.update(o.id, { noProgress: o.noProgress + 1, reason });
    if (o.limits.maxNoProgress > 0 && o.noProgress >= o.limits.maxNoProgress) this.pause(q, o, `${reason} Limite de tentativas sem progresso atingido.`);
  }
  async tick(): Promise<boolean> {
    if (!this.enabled || this.working) return false;
    this.working = true;
    let q: SupervisedQueue | undefined;
    let o: SupervisedObjective | undefined;
    try {
      const state = this.db.state();
      // Monitor explicitly registered source files only.
      for (const item of state.objectives.filter(item => item.watchSource)) {
        const changed = sourceChanged(this.db.queue(item.queueId), item);
        if (changed !== item.sourceChanged) this.db.update(item.id, { sourceChanged: changed });
      }
      o = state.objectives.find(item => item.status === "running" || item.stopRequested);
      if (!o) {
        if (this.store.paused) return false;
        for (const queue of state.queues.filter(queue => queue.status !== "paused")) {
          const next = state.objectives.find(item => item.queueId === queue.id && !terminal.has(item.status));
          if (!next) {
            if (queue.status !== "waiting") this.db.saveQueue({ ...queue, status: "waiting" });
            continue;
          }
          if (next.status !== "pending") {
            this.db.saveQueue({ ...queue, status: "paused", reason: next.reason });
            continue;
          }
          q = queue; o = next; break;
        }
      }
      if (!o) return false;
      q = this.db.queue(o.queueId);
      if (!this.db.claim(q, o)) return true;
      await resolveWorkspace(this.root, q.workspace, this.allowAny);
      if (o.status === "pending") {
        this.store.transaction(() => {
          const currentQueue = this.db.queue(q!.id);
          const current = this.db.objective(o!.id);
          if (this.store.paused || currentQueue.status === "paused" || current.status !== "pending") return;
          const previous = this.db.state().objectives.filter(item => item.queueId === q!.id && item.position < o!.position && item.status === "completed")
            .sort((a, b) => a.position - b.position).slice(-3);
          const history = previous.map(item => [
            redact(item.report.slice(0, 2400)),
            "Notas da execução: " + redact(item.memory.slice(-1200)),
          ].join("\n")).join("\n---\n");
          o = this.db.update(o!.id, { status: "running", phase: "baseline", startedAt: Date.now(), previousReport: history, leadNotes: currentQueue.dualReview ? previous.at(-1)?.leadNotes : undefined });
          q = { ...currentQueue, status: "running", startedAt: currentQueue.startedAt ?? Date.now() };
          this.db.saveQueue(q);
        });
        if (this.db.objective(o.id).status !== "running") return true;
      }
      o = this.db.objective(o.id);
      const budget = this.budget(q, o);
      if (budget && !o.stopRequested) o = this.db.update(o.id, { stopRequested: "paused", reason: budget });
      if ((this.store.paused || this.db.queue(q.id).status === "paused") && !o.stopRequested) {
        o = this.db.update(o.id, { stopRequested: "paused", reason: "Fila pausada." });
      }
      if (o.stopRequested) {
        await this.stop(q, o);
        return true;
      }
      if (o.phase === "baseline") {
        const baseline = backupProject(q.workspace, this.artifactRoot, o);
        o = this.db.update(o.id, { baseline, revision: baseline.hash, phase: "planning", reason: "Backup inicial salvo; extraindo requisitos." });
        this.publish(q, o);
        return true;
      }
      if (o.phase === "testing") {
        await this.test(q, o);
        return true;
      }
      if (!["planning", "secondPlan", "peer", "lead", "blind", "coverage", "executing", "auditing"].includes(o.phase)) return true;
      let run = o.runs.at(-1);
      if (!run || run.dispatch === "done" || run.role !== o.phase) {
        await this.prepare(q, o);
        return true;
      }
      await this.follow(q, o, run);
      return true;
    } catch (error) {
      if (o && q) {
        const current = this.db.objective(o.id);
        // Transport uncertainty keeps the project reserved until an explicit reconciliation.
        const run = current.runs.at(-1);
        if (run && run.dispatch !== "done") {
          const detail = redact(error instanceof Error ? error.message : String(error));
          this.db.update(o.id, { stopRequested: current.stopRequested ?? "paused", reason: `Estado da sessão incerto; reconciliação necessária antes de outra chamada. Origem: ${detail}` });
          this.db.saveQueue({ ...this.db.queue(q.id), status: "paused" });
        } else this.pause(q, current, redact(error instanceof Error ? error.message : "Falha de preparação."), "blocked");
      }
      return !!o;
    } finally { this.working = false; }
  }
  private task(q: SupervisedQueue, o: SupervisedObjective, run: SupervisedRun): Task {
    return {
      id: o.id, title: `${o.sourcePath} · ${run.role}`, objective: o.content, workspace: q.workspace,
      mode: "opencode", priority: 0, status: "running", sessionId: run.sessionId, promptId: run.promptId, dispatch: "sent",
      attempt: 1, maxAttempts: 0, maxCycles: 0, maxRuntimeMinutes: o.limits.maxRuntimeMinutes, idleTimeoutMinutes: 0,
      maxTokens: o.limits.maxTokens, maxCostUsd: o.limits.maxCostUsd, validationCommand: "",
      model: run.role === "executing" ? q.model
        : run.role === "lead" ? q.leadModel || q.plannerModel || q.reviewerModel || q.model
        : (run.role === "planning" && q.plannerModel) || q.reviewerModel || q.model,
      agent: run.role === "executing" ? q.agent : undefined,
      createdAt: o.createdAt, updatedAt: o.updatedAt, startedAt: o.startedAt, lastActivityAt: null, activityKey: "",
      tokens: run.tokens ?? 0, costUsd: run.costUsd ?? 0, result: "", validationOutput: "", reason: "",
      stopRequested: o.stopRequested, autonomy: "supervised", supervisionRole: run.role,
    };
  }
  private saveRun(id: string, run: SupervisedRun) {
    const o = this.db.objective(id);
    return this.db.update(id, { runs: o.runs.map(r => r.id === run.id ? run : r) });
  }
  private async prepare(q: SupervisedQueue, o: SupervisedObjective) {
    if (!this.adapter.sendText) throw new Error("Adaptador sem envio explícito de mensagens supervisionadas.");
    const role = o.phase as SupervisedRun["role"];
    let sources: unknown;
    if (role === "auditing" || role === "blind" || role === "peer" || role === "lead") {
      const current = revision(q.workspace);
      if (current.hash !== o.revision) {
        this.db.update(o.id, { phase: "testing", testCursor: 0, reason: "Código mudou; repetindo validação obrigatória.", evidence: o.evidence.map(e => ({ ...e, valid: false })) });
        return;
      }
      const captured = auditSources(q.workspace, current, o.baseline);
      const before: Record<string, string> = {};
      for (const [path, file] of Object.entries(o.baseline?.files ?? {})) {
        if (file.hash === current.files[path]?.hash || /(^|\/)\.env|\.(pem|key|pfx)$/i.test(path)) continue;
        const raw = readFileSync(contained(this.artifactRoot, `${o.id}/original/files/${path}`));
        if (!raw.includes(0) && raw.length < 200_000) before[path] = redact(raw.toString("utf8"));
      }
      sources = { revision: current.hash, ...captured, originalChangedFiles: before, evidence: role === "peer" || role === "lead"
          ? o.evidence.slice(o.evidence.length - o.testCursor).filter(e => e.revision === current.hash)
          : o.evidence.filter(e => e.revision === current.hash),
        ...(role === "auditing" ? { executorReport: o.memory } : {}) };
    }
    const previous = role === "executing" && !q.rigorous && !o.replaceExecutor ? o.runs.filter(r => r.role === "executing").at(-1) : undefined;
    const run: SupervisedRun = {
      id: randomUUID(), role, sessionId: previous?.sessionId ?? `ses_${randomUUID().replaceAll("-", "")}`,
      promptId: `msg_${randomUUID().replaceAll("-", "")}`, prompt: protocolPrompt(role, q, o, sources),
      dispatch: previous ? "created" : "prepared", startedAt: Date.now(),
      tokens: previous?.tokens ?? null, costUsd: previous?.costUsd ?? null, lastEventId: "", result: "",
      turnIds: previous?.turnIds ?? [], remindedTurns: previous?.remindedTurns ?? 0, compactionId: previous?.compactionId ?? "",
    };
    this.db.update(o.id, { runs: [...o.runs, run], replaceExecutor: false, reason: `Etapa ${role} preparada; checkpoint salvo antes do envio.` });
    this.publish(q, this.db.objective(o.id));
  }
  private async follow(q: SupervisedQueue, o: SupervisedObjective, run: SupervisedRun) {
    const task = this.task(q, o, run);
    if (run.dispatch === "prepared") {
      this.saveRun(o.id, { ...run, dispatch: "creating" });
      await this.adapter.create(task, { readOnly: run.role !== "executing" });
      this.saveRun(o.id, { ...run, dispatch: "created" });
      return;
    }
    if (run.dispatch === "creating") {
      const observed = await this.adapter.inspect(task);
      if (!observed.exists) {
        this.saveRun(o.id, { ...run, dispatch: "done" });
        this.pause(q, this.db.objective(o.id), "Criação da sessão não confirmada. Confira no OpenCode antes de tentar novamente.");
        return;
      }
      this.saveRun(o.id, { ...run, dispatch: "created" });
      return;
    }
    if (run.dispatch === "created") {
      // A previously used executor must be idle before accepting another stage.
      if (o.runs.some(r => r.id !== run.id && r.sessionId === run.sessionId)) {
        const observed = await this.adapter.inspect(task);
        if (observed.active) return;
      }
      if (!this.canCall(q, o)) return;
      this.saveRun(o.id, { ...run, dispatch: "sending" });
      await this.adapter.sendText!(task, run.prompt);
      this.saveRun(o.id, { ...run, dispatch: "sent" });
      return;
    }
    const snapshot = await this.adapter.inspect(task);
    if (snapshot.exists === false) {
      this.saveRun(o.id, { ...run, dispatch: "done" });
      this.pause(q, this.db.objective(o.id), "Sessão não encontrada; objetivo preservado. Use nova tentativa após conferir o OpenCode.");
      return;
    }
    if (run.dispatch === "sending") {
      if (!snapshot.promptReceived) {
        this.db.update(o.id, { stopRequested: "paused", reason: "Entrega não confirmada; reconciliando antes de qualquer reenvio." });
        return;
      }
      run = { ...run, dispatch: "sent" };
    }
    run = this.observe(run, snapshot);
    o = this.saveRun(o.id, run);
    const budget = this.budget(this.db.queue(q.id), o);
    if (budget) { this.db.update(o.id, { stopRequested: "paused", reason: budget }); return; }
    if (!this.canCall(q, o)) return;
    if (snapshot.awaitingInput) {
      this.db.update(o.id, { reason: "Aguardando permissão/esclarecimento no OpenCode; configurações do usuário preservadas." });
      return;
    }
    if (run.role === "executing" && snapshot.active) {
      await this.remind(q, o, run, snapshot);
      return;
    }
    if (snapshot.active) return;
    if (!snapshot.promptReceived || !snapshot.outcome) {
      this.db.update(o.id, { stopRequested: "paused", reason: "Sessão inativa sem término confirmado; sucesso não presumido." });
      return;
    }
    this.saveRun(o.id, { ...run, dispatch: "done", result: redact(snapshot.latestResult ?? "") });
    o = this.db.objective(o.id);
    if (snapshot.outcome !== "succeeded") {
      this.pause(q, o, `Sessão encerrada sem sucesso: ${snapshot.outcome}.`, "failed");
      return;
    }
    await this.settle(q, o, run, snapshot.latestResult ?? "");
    this.publish(q, this.db.objective(o.id));
  }
  private observe(run: SupervisedRun, s: SessionSnapshot): SupervisedRun {
    return {
      ...run, lastEventId: s.activityKey,
      tokens: s.tokensAvailable === false ? run.tokens : Math.max(run.tokens ?? 0, s.tokens),
      costUsd: s.costAvailable === false ? run.costUsd : Math.max(run.costUsd ?? 0, s.costUsd),
      turnIds: [...new Set([...run.turnIds, ...(s.completedTurnIds ?? [])])],
    };
  }
  private canCall(q: SupervisedQueue, o: SupervisedObjective) {
    const current = this.db.objective(o.id);
    return current.status === "running" && !current.stopRequested && !this.store.paused
      && this.db.queue(q.id).status !== "paused" && this.db.owns(q, o) && !this.budget(this.db.queue(q.id), current);
  }
  private async remind(q: SupervisedQueue, o: SupervisedObjective, run: SupervisedRun, s: SessionSnapshot) {
    const compacted = !!s.compactionId && s.compactionId !== run.compactionId;
    if (!run.reminder && (compacted || run.turnIds.length - run.remindedTurns >= 15)) {
      run = {
        ...run, remindedTurns: run.turnIds.length, compactionId: s.compactionId ?? run.compactionId,
        reminder: { id: `msg_${randomUUID().replaceAll("-", "")}`, text: protocolPrompt("executing", q, o) },
      };
      this.saveRun(o.id, run); // durable before the network call
    }
    if (run.reminder && this.canCall(q, o)) {
      await this.adapter.sendText!({ ...this.task(q, o, run), promptId: run.reminder.id }, run.reminder.text);
      this.saveRun(o.id, { ...run, reminder: undefined });
    }
    if (compacted || (s.contextPercent ?? 0) >= 75) {
      const current = this.db.objective(o.id);
      this.db.update(o.id, { checkpoint: this.checkpoint(current, compacted ? "Contexto restaurado após compactação." : "Alerta de contexto ≥75%.") });
    }
  }
  private async settle(q: SupervisedQueue, o: SupervisedObjective, run: SupervisedRun, result: string) {
    if (!this.canCall(q, o)) return;
    if (run.role === "executing") {
      o = this.db.update(o.id, { memory: redact(result).slice(-30_000) });
      if (!/\bAUTOPILOT_AUDIT\s*$/.test(result)) {
        if (o.noProgress >= 1) this.db.update(o.id, { replaceExecutor: true });
        this.noProgress(q, o, "Executora encerrou sem solicitar auditoria. Restaurando objetivo e pendências.");
        return;
      }
      if (q.rigorous && !q.dualReview && o.microtasks?.length) {
        const remaining = o.microtasks.slice(1);
        this.db.update(o.id, { microtasks: remaining, reason: `${o.microtasks[0]} entregue para revisão. Restam ${remaining.length} microtarefas.` });
        if (remaining.length) return;
      }
      this.db.update(o.id, { phase: "testing", testCursor: 0, reason: "Executora solicitou auditoria; validando evidências reais." });
      return;
    }
    try {
      if (run.role === "planning" || run.role === "secondPlan") {
        const plan = parseReply(result, planSchema);
        if (plan.ambiguity) { this.pause(q, o, plan.ambiguity, "blocked"); return; }
        const requirements = addRequirements(o, plan.requirements, q);
        if (q.rigorous && run.role === "planning") {
          this.db.update(o.id, { requirements, phase: "secondPlan", reason: "Primeiro plano salvo. Extraindo segundo plano sem acesso ao primeiro." });
          return;
        }
        this.db.update(o.id, { requirements, phase: "coverage", reason: "Checklist extraído; segunda leitura independente." });
        return;
      }
      const review = parseReply(result, reviewSchema);
      if (review.ambiguity) { this.pause(q, o, review.ambiguity, "blocked"); return; }
      if (run.role === "coverage") {
        if (review.verdicts.length) throw new Error("Conferência inicial não pode aprovar execução inexistente.");
        if (review.omissions.length) {
          const requirements = addRequirements(o, review.omissions, q);
          this.db.update(o.id, { requirements, reason: "Omissões recuperadas; conferindo cobertura novamente." });
          this.noProgress(q, this.db.objective(o.id), "Conferência de cobertura encontrou omissões.");
        } else this.db.update(o.id, { phase: "executing", microtasks: pendingTasks(q, o.requirements), noProgress: 0, reason: "Cobertura conferida. Executando pendências." });
        return;
      }
      const current = revision(q.workspace);
      if (current.hash !== o.revision) {
        this.db.update(o.id, { phase: "testing", testCursor: 0, evidence: o.evidence.map(e => ({ ...e, valid: false })), reason: "Código mudou durante auditoria; parecer descartado." });
        return;
      }
      if (run.role === "peer" || run.role === "lead") {
        const item = o.requirements.find(r => r.id === o.microtasks?.[0]);
        if (!item || !q.dualReview || review.omissions.length) throw new Error("Parecer fora da microtarefa ativa.");
        const { sources } = auditSources(q.workspace, current, o.baseline);
        const { audit } = decideAudit({ ...o, requirements: [item] }, review, current, sources, run.sessionId);
        if (revision(q.workspace).hash !== current.hash) {
          this.db.update(o.id, { phase: "testing", peerVote: undefined, testCursor: 0, reason: "Revisão mudou; repetindo a dupla." });
          return;
        }
        const vote: MicroReview = { role: run.role, revision: current.hash, sessionId: run.sessionId,
          verdict: review.verdicts[0], accepted: audit.decision === "completed", reason: audit.reason };
        if (run.role === "peer") {
          this.db.update(o.id, { peerVote: vote, phase: "lead", reason: "Aguardando análise independente do orquestrador." });
          return;
        }
        const peer = o.peerVote;
        if (!peer || peer.revision !== current.hash || peer.sessionId === run.sessionId || peer.verdict.requirementId !== item.id) {
          this.db.update(o.id, { phase: "testing", peerVote: undefined, testCursor: 0, reason: "Parecer independente ausente ou desatualizado." });
          return;
        }
        const accepted = peer.accepted && vote.accepted;
        const notes = [o.leadNotes, o.sourcePath + " · " + item.id + " · " + (vote.accepted ? "aprovado" : "rever") + " · " + redact(vote.verdict.justification)].filter(Boolean).join("\n").slice(-4000);
        const remaining = accepted ? o.microtasks!.slice(1) : o.microtasks!;
        const key = digest(item.id + current.hash);
        const updated = this.db.update(o.id, {
          microReviews: [...(o.microReviews ?? []), peer, vote], leadNotes: notes, peerVote: undefined,
          microtasks: remaining, phase: remaining.length ? "executing" : "testing", testCursor: 0,
          progressKey: accepted ? "" : key, noProgress: !accepted && key === o.progressKey ? o.noProgress + 1 : 0,
          corrections: o.corrections + (accepted ? 0 : 1),
          reason: accepted ? item.id + " aprovado pela dupla." : item.id + " devolvido para correção. Consulte os dois pareceres.",
        });
        const limit = this.budget(q, updated);
        if (limit) this.pause(q, updated, limit);
        return;
      }
      if (run.role === "blind") {
        const technical = o.audits.findLast(a => a.decision !== "invalid");
        if (technical?.decision !== "technical" || technical.revision !== current.hash || technical.sessionId === run.sessionId) {
          this.db.update(o.id, { phase: "auditing", reason: "Falta aprovação técnica independente para esta revisão." });
          return;
        }
      }
      const captured = auditSources(q.workspace, current, o.baseline);
      const { audit, requirements } = decideAudit(o, review, current, captured.sources, run.sessionId);
      if (q.commands.some(command => !o.evidence.some(e => e.commandId === command.id && e.valid && e.revision === current.hash && e.afterRevision === current.hash))) {
        audit.decision = "correct";
        audit.reason = "Há comandos obrigatórios sem resultados válidos na revisão atual.";
      }
      const merged = addRequirements({ ...o, requirements }, review.omissions, q);
      // Hash once more immediately before the synchronous decision commit.
      if (revision(q.workspace).hash !== current.hash) throw new Error("Código mudou antes da decisão.");
      this.store.transaction(() => {
        const latest = this.db.objective(o.id);
        if (!this.canCall(q, latest)) return;
        if (q.rigorous && run.role === "auditing" && audit.decision === "completed") {
          audit.decision = "technical";
          audit.reason = "Parecer técnico favorável. Aguardando revisão às cegas.";
          this.db.update(o.id, { phase: "blind", audits: [...latest.audits, audit], reason: audit.reason });
          return;
        }
        const updated = this.db.update(o.id, { requirements: merged, audits: [...latest.audits, audit], reason: audit.reason });
        if (audit.decision === "completed") {
          const completed = this.db.update(o.id, { status: "completed", phase: "completed", reason: audit.reason });
          this.db.update(o.id, { report: objectiveReport(completed), checkpoint: this.checkpoint(completed, audit.reason) });
          this.db.release(q, completed);
          this.alert(completed);
          this.store.event(o.id, "Supervisionado: backend aprovou todas as obrigações. Próximo arquivo liberado.");
        } else {
          const key = digest(JSON.stringify(merged.filter(r => r.status === "validated").map(r => r.id)) + JSON.stringify(
            updated.evidence.filter(e => e.valid).map(e => [e.commandId, e.cases.filter(c => c.status === "passed").map(c => c.name)])));
          const noProgress = key === updated.progressKey ? updated.noProgress + 1 : 0;
          const corrections = updated.corrections + 1;
          const tasks = pendingTasks(q, merged);
          // A failed command can require a repair even when all individual verdicts passed.
          if (q.dualReview && tasks && !tasks.length) {
            const target = merged.find(r => r.kind !== "option" && r.verification === "test")
              ?? merged.find(r => r.kind !== "option");
            if (target) tasks.push(target.id);
          }
          const corrected = this.db.update(o.id, { progressKey: key, noProgress, corrections, phase: "executing", microtasks: tasks });
          if ((corrected.limits.maxCorrections > 0 && corrections > corrected.limits.maxCorrections)
            || (corrected.limits.maxNoProgress > 0 && noProgress >= corrected.limits.maxNoProgress)) {
            this.pause(q, corrected, "Limite de correções/ausência de progresso atingido. Pendências e relatório preservados.");
          }
        }
      });
    } catch (error) {
      const reason = redact(error instanceof Error ? error.message : "Parecer inválido.");
      const audit = { id: randomUUID(), sessionId: run.sessionId, at: Date.now(), revision: o.revision ?? "", omissions: [], verdicts: [], decision: "invalid" as const, reason };
      this.db.update(o.id, { audits: [...this.db.objective(o.id).audits, audit] });
      this.noProgress(q, this.db.objective(o.id), `Resposta inválida/incompleta: ${reason}`);
    }
  }
  private async test(q: SupervisedQueue, o: SupervisedObjective) {
    if (this.testJobs.has(o.id)) return;
    const unfinished = o.evidence.find(e => !e.endedAt);
    if (unfinished) {
      this.db.update(o.id, { evidence: o.evidence.map(e => e.id === unfinished.id ? { ...e, endedAt: Date.now(), valid: false, reason: "Execução interrompida; resultado desconhecido." } : e) });
      this.pause(q, this.db.objective(o.id), "Teste interrompido por reinício. Confira processos antes de Retomar.");
      return;
    }
    const current = revision(q.workspace);
    const micro = q.dualReview && o.microtasks?.[0];
    const item = micro && o.requirements.find(r => r.id === micro);
    const commands = item ? q.commands.filter(c => item.verification === "test" && c.id === item.testCommandId) : q.commands;
    if (o.testCursor === 0) o = this.db.update(o.id, { peerVote: undefined, revision: current.hash, evidence: o.evidence.map(e => ({ ...e, valid: false })) });
    if (o.testCursor >= commands.length) {
      if (micro) {
        this.db.update(o.id, { phase: "peer", reason: "Revisando " + micro + " antes de avançar." });
        return;
      }
      this.db.update(o.id, { phase: "auditing", reason: "Evidências registradas; iniciando auditoria em sessão limpa." });
      return;
    }
    if (current.hash !== o.revision) {
      this.db.update(o.id, { testCursor: 0, reason: "Projeto mudou entre comandos; repetindo suíte obrigatória." });
      this.noProgress(q, this.db.objective(o.id), "Revisão instável durante testes.");
      return;
    }
    const command = commands[o.testCursor];
    const evidence: Evidence = {
      id: randomUUID(), commandId: command.id, command: command.command, startedAt: Date.now(),
      revision: current.hash, exitCode: null, cases: [], output: "", valid: false, reason: "Teste em execução.",
    };
    this.db.update(o.id, { evidence: [...o.evidence, evidence] });
    const controller = new AbortController();
    const timer = setInterval(() => {
      const current = this.db.objective(o.id);
      const limit = this.budget(this.db.queue(q.id), current);
      if (limit && !current.stopRequested) this.db.update(o.id, { stopRequested: "paused", reason: limit });
      if (limit || current.stopRequested || this.store.paused || this.db.queue(q.id).status === "paused") controller.abort();
    }, 250);
    const promise = this.runner(command.command, q.workspace, controller.signal).then(result => {
      const after = revision(q.workspace);
      const latest = this.db.objective(o.id);
      const cases = parseCases(result.output, command.parser);
      const valid = result.ok && result.exitCode === 0 && !controller.signal.aborted && !latest.stopRequested
        && after.hash === evidence.revision && cases.some(c => c.status === "passed") && !cases.some(c => c.status === "failed");
      const completed = { ...evidence, endedAt: Date.now(), afterRevision: after.hash, exitCode: result.exitCode ?? null,
        cases, output: redact(result.output), valid,
        reason: valid ? "Comando executado pelo backend; casos individuais serão conferidos na auditoria."
          : !cases.length ? "Nenhum caso reconhecido; saída zero não comprova teste." : cases.every(c => c.status === "skipped") ? "Todos os casos foram ignorados."
          : "Teste falhou, foi interrompido ou a revisão mudou.",
      };
      this.db.update(o.id, { evidence: latest.evidence.map(e => e.id === evidence.id ? completed : e), testCursor: latest.testCursor + 1 });
    }).catch(() => {
      const latest = this.db.objective(o.id);
      this.db.update(o.id, { evidence: latest.evidence.map(e => e.id === evidence.id ? { ...e, endedAt: Date.now(), reason: "Executor de testes falhou.", valid: false } : e) });
      this.pause(q, this.db.objective(o.id), "Falha ao executar/registrar os testes.", "failed");
    }).finally(() => {
      clearInterval(timer);
      this.testJobs.delete(o.id);
    });
    this.testJobs.set(o.id, { controller, promise });
  }
  private async stop(q: SupervisedQueue, o: SupervisedObjective) {
    const job = this.testJobs.get(o.id);
    if (job) { job.controller.abort(); return; }
    const run = o.runs.at(-1);
    if (run && run.dispatch !== "done") {
      const task = this.task(q, o, run);
      await this.adapter.interrupt(task);
      const snapshot = await this.adapter.inspect(task);
      if (snapshot.active) return;
      this.saveRun(o.id, { ...this.observe(run, snapshot), dispatch: "done", result: redact(snapshot.latestResult ?? "") });
    }
    const current = this.db.objective(o.id);
    const status = current.stopRequested === "cancelled" ? "cancelled" : "paused";
    this.db.update(o.id, { status, stopRequested: null });
    this.db.saveQueue({ ...this.db.queue(q.id), status: "paused", reason: current.reason });
    this.publish(q, this.db.objective(o.id));
  }
  async shutdown() {
    this.pauseAll();
    await Promise.allSettled([...this.testJobs.values()].map(job => { job.controller.abort(); return job.promise; }));
    for (const o of this.db.state().objectives.filter(o => o.stopRequested)) {
      const q = this.db.queue(o.queueId);
      if (this.db.owns(q, o)) {
        try { await this.stop(q, o); } catch { /* durable stop intent; next owner must reconcile */ }
      }
    }
    for (const o of this.db.state().objectives.filter(o => o.status !== "running" && !o.stopRequested)) {
      const q = this.db.queue(o.queueId);
      if (this.db.owns(q, o)) this.db.release(q, o);
    }
  }
}
