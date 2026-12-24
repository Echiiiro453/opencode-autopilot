import { randomUUID, createHash } from "node:crypto";
import { hostname } from "node:os";
import type { Store } from "./store";
import type { Delivery } from "./etapas-evidence";
import { HttpError } from "./errors";
import type { EtapaStageRecord, StageReservation, StageStatus, StageVote, StoredPlan } from "../shared/etapas";
import { reportedUsage } from "../shared/supervised";
import { readMarkdown } from "./etapas-markdown";
import { validatePlan } from "./etapas-plan";
import type { MarkdownInput, SupervisedObjective, SupervisedQueue, SupervisedState } from "../shared/supervised";

export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const projectKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const ownerHost = hostname();

function verifyPlan(o: SupervisedObjective, plan: StoredPlan) {
  const { units, version } = readMarkdown(o.content);
  if (version !== plan.graph.documentVersion || version !== o.contentHash) throw new Error("Documento alterado");
  validatePlan(plan.graph, {
    storedText: o.content, units, registeredCommandIds: plan.registeredCommands.map(c => c.id),
    existingRequirementIds: o.requirements.map(r => r.id), requirements: plan.requirements, constraints: plan.constraints,
  });
}

/** Additive migration: classic tasks/attempts remain untouched. All reservations use BEGIN IMMEDIATE. */
export class SupervisedStore {
  readonly owner = randomUUID();
  constructor(readonly store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS supervised_queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS supervised_objectives (id TEXT PRIMARY KEY, queue_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS supervised_requests (id TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stage_reservations (
        id TEXT PRIMARY KEY, objective_id TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS review_artifacts (
        prompt_id TEXT PRIMARY KEY, objective_id TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS supervised_projects (
        project TEXT PRIMARY KEY, objective_id TEXT NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL, host TEXT NOT NULL
      );
    `);
  }
  saveDelivery(objectiveId: string, promptId: string, delivery: Delivery) {
    this.expireDeliveries();
    this.store.db.prepare("INSERT INTO review_artifacts VALUES (?,?,?,?)")
      .run(promptId, objectiveId, Date.now(), JSON.stringify(delivery));
  }
  reservations(objectiveId: string): StageReservation[] {
    return this.store.db.prepare("SELECT data FROM stage_reservations WHERE objective_id=?").all(objectiveId)
      .map(row => JSON.parse(String(row.data)));
  }
  beginReservation(objectiveId: string, request: Omit<StageReservation, "createdAt">) {
    return this.store.transaction(() => {
      const o = this.objective(objectiveId), q = this.queue(o.queueId);
      const stage = o.stages?.find(s => s.id === request.stageId);
      const write = request.mode === "exclusive-write";
      if (!q.staged || !stage || !this.owns(q, o) || this.store.paused || o.stopRequested
        || o.status !== "running" || q.status !== "running" || !request.revision || request.revision !== o.revision
        || write !== (request.role === "executing")
        || !stage.dependsOn.every(id => o.stages!.some(s => s.id === id && s.status === "approved"))
        || !(write ? ["ready", "executing", "correcting"] : ["ready", "reviewing"]).includes(stage.status)
        || ![request.estimate.tokens, request.estimate.costUsd, request.estimate.runtimeMs].every(n => Number.isFinite(n) && n >= 0)) return false;
      const active = this.reservations(o.id);
      const held = active.find(r => r.id === request.id);
      if (held) return held.role === request.role && held.stageId === stage.id && held.revision === request.revision
        && held.snapshotHash === request.snapshotHash;
      const cap = q.readConcurrency ?? 1;
      if (!Number.isInteger(cap) || active.length >= Math.min(cap, 4)
        || active.some(r => write || r.mode === "exclusive-write" || r.revision !== request.revision
          || !request.snapshotHash || r.snapshotHash !== request.snapshotHash)) return false;
      const createdAt = Date.now();
      const total = active.reduce((sum, { estimate }) => ({
        tokens: sum.tokens + estimate.tokens, costUsd: sum.costUsd + estimate.costUsd, runtimeMs: sum.runtimeMs + estimate.runtimeMs,
      }), request.estimate);
      for (const [limits, items, start] of [
        [o.limits, [o], o.startedAt],
        [q.limits, this.state().objectives.filter(item => item.queueId === q.id), q.startedAt],
      ] as const) {
        const usage = reportedUsage(items);
        if ((limits.maxTokens && usage.tokens + total.tokens > limits.maxTokens)
          || (limits.maxCostUsd && usage.costUsd + total.costUsd > limits.maxCostUsd)
          || (limits.maxRuntimeMinutes && createdAt - (start ?? createdAt) + total.runtimeMs > limits.maxRuntimeMinutes * 60_000)) return false;
      }
      this.store.db.prepare("INSERT INTO stage_reservations VALUES (?,?,?)")
        .run(request.id, o.id, JSON.stringify({ ...request, createdAt }));
      return true;
    });
  }
  finishReservation(objectiveId: string, id: string) {
    this.store.transaction(() => {
      const o = this.objective(objectiveId);
      if (this.owns(this.queue(o.queueId), o)) {
        this.store.db.prepare("DELETE FROM stage_reservations WHERE objective_id=? AND id=?").run(o.id, id);
      }
    });
  }
  expireDeliveries(now = Date.now()) {
    this.store.db.prepare(`DELETE FROM review_artifacts WHERE created_at < ? AND objective_id IN
      (SELECT id FROM supervised_objectives WHERE json_extract(data,'$.status') IN ('completed','skipped','cancelled'))`)
      .run(now - 7 * 86_400_000);
  }
  delivery(promptId: string): Delivery {
    const row = this.store.db.prepare("SELECT data FROM review_artifacts WHERE prompt_id=?").get(promptId);
    if (!row) throw new Error("Evidência da sessão indisponível.");
    return JSON.parse(String(row.data));
  }
  state(): SupervisedState {
    const queues = this.store.db.prepare("SELECT data FROM supervised_queues ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.data)) as SupervisedQueue);
    const objectives = this.store.db.prepare("SELECT data FROM supervised_objectives ORDER BY rowid").all()
      .map(row => this.decode(String(row.data))).sort((a, b) => a.position - b.position);
    return { queues, objectives };
  }
  publicState(): SupervisedState {
    const state = this.state();
    const staged = new Set(state.queues.filter(q => q.staged).map(q => q.id));
    return { queues: state.queues, objectives: state.objectives.map(o => ({
      ...o, pauseHistory: undefined, leadNotes: undefined, peerVote: undefined, content: "", memory: "", previousReport: "", report: "",
      ...(staged.has(o.queueId) ? {
        plan: undefined, requirements: [], audits: [], microReviews: undefined,
        observedRevision: undefined, missingTest: undefined,
        stages: o.stages?.map(s => ({ ...s, votes: [], pauses: undefined, footprint: undefined, changed: undefined, pending: undefined,
          history: undefined, lastTransition: { ...s.lastTransition, reason: "" } })),
      } : {
        audits: o.audits.map(a => ({ ...a, verdicts: a.verdicts.map(v => ({ ...v, references: [] })) })),
        microReviews: o.microReviews?.map(m => ({ ...m, verdict: { ...m.verdict, references: [] } })),
      }),
      baseline: o.baseline ? { hash: o.baseline.hash, files: {} } : undefined,
      evidence: staged.has(o.queueId) ? [] : o.evidence.map(e => ({ ...e, output: e.output.slice(-4000) })),
      runs: o.runs.map(r => ({ ...r, prompt: "", result: "", reminder: undefined })),
    })) };
  }
  queue(id: string): SupervisedQueue {
    const row = this.store.db.prepare("SELECT data FROM supervised_queues WHERE id=?").get(id);
    if (!row) throw new HttpError(404, "Fila supervisionada não encontrada.");
    return JSON.parse(String(row.data));
  }
  objective(id: string): SupervisedObjective {
    const row = this.store.db.prepare("SELECT data FROM supervised_objectives WHERE id=?").get(id);
    if (!row) throw new HttpError(404, "Objetivo não encontrado.");
    return this.decode(String(row.data));
  }
  private decode(data: string): SupervisedObjective {
    const o: SupervisedObjective = JSON.parse(data);
    if (!o.plan) return o;
    try {
      verifyPlan(o, o.plan);
      if (o.plan.planVersion !== o.planVersion || !o.stages || o.stages.length !== o.plan.graph.stages.length
        || o.plan.graph.stages.some((s, i) => {
          const stage = o.stages![i];
          return stage.id !== s.id || stage.planVersion !== o.planVersion
            || JSON.stringify(stage.requirementIds) !== JSON.stringify(s.requirements)
            || JSON.stringify(stage.dependsOn) !== JSON.stringify(s.dependsOn);
        })) throw new Error("Etapas incompatíveis com o plano");
    } catch (e) {
      const reason = e instanceof Error && e.message === "Documento alterado" ? e.message : "Plano persistido inválido";
      if (o.status !== "blocked" || o.reason !== reason) {
        o.status = "blocked";
        o.reason = reason;
        // A concurrent writer may have repaired/replaced this exact snapshot.
        this.store.db.prepare("UPDATE supervised_objectives SET data=? WHERE id=? AND data=?")
          .run(JSON.stringify(o), o.id, data);
      }
    }
    return o;
  }
  savePlan(id: string, plan: StoredPlan) {
    return this.store.transaction(() => {
      const o = this.objective(id), q = this.queue(o.queueId);
      if (!q.staged || o.stopRequested || !["pending", "running"].includes(o.status)
        || (o.status === "running" && (o.phase !== "coverage" || !this.owns(q, o)))
        || plan.planVersion !== (o.planVersion ?? 0) + 1
        || JSON.stringify(plan.registeredCommands) !== JSON.stringify(q.commands)) {
        throw new HttpError(409, "Plano ou comandos incompatíveis com o objetivo.");
      }
      verifyPlan(o, plan);
      const stages = plan.graph.stages.map((s): EtapaStageRecord => {
        const status = s.dependsOn.length ? "waiting" : "ready";
        return {
          id: s.id, planVersion: plan.planVersion, requirementIds: s.requirements,
          constraintIds: plan.graph.constraints, dependsOn: s.dependsOn, status, dispatchCounter: 0,
          counters: { executions: 0, corrections: 0, evidenceCollections: 0, invalidReviews: 0 }, votes: [],
          lastTransition: { from: "waiting", to: status, reason: "Plano validado", at: Date.now() },
        };
      });
      const requirements = plan.requirements.map(r => ({
        id: r.id, source: r.source, acceptance: r.acceptance, verification: r.verification,
        kind: r.kind === "reference" ? "option" as const : r.optionalDecision === "accepted" ? "obligation" as const : r.kind,
        testCommandId: r.testCommandId, caseNames: r.caseNames ?? [], status: "pending" as const, evidenceIds: [],
      }));
      this.store.event(id, `Plano ${plan.planVersion} validado: ${stages.length} etapas.`);
      if (q.pauseForPlan && o.status === "running") {
        const reason = "Plano validado. Confira as etapas e use Retomar para iniciar.";
        this.saveQueue({ ...q, status: "paused", reason });
        return this.update(id, { plan, planVersion: plan.planVersion, stages, requirements,
          phase: "executing", status: "paused", reason });
      }
      return this.update(id, { plan, planVersion: plan.planVersion, stages, requirements,
        phase: o.status === "pending" ? "queued" : "executing", reason: "Plano validado." });
    });
  }
  transition(o: SupervisedObjective, stage: EtapaStageRecord, to: StageStatus, reason: string) {
    const at = Date.now();
    if (to === "paused" || to === "blocked") {
      stage.resumeStatus ??= stage.status;
      (stage.pauses ??= []).push({ at, reason });
    } else delete stage.resumeStatus;
    stage.lastTransition = { id: randomUUID(), from: stage.status, to, reason, at };
    (stage.history ??= []).push(stage.lastTransition);
    stage.status = to;
    this.store.event(o.id, `Etapa ${stage.id}: ${to}`);
  }
  updateStage(id: string, stageId: string,
    patch: Partial<Pick<EtapaStageRecord, "revision" | "dispatch" | "counters">>,
    transition: { planVersion: number; from: StageStatus; to: Exclude<StageStatus, "approved" | "ready">; reason: string }) {
    return this.store.transaction(() => {
      const o = this.objective(id), stage = o.stages?.find(s => s.id === stageId);
      if (!stage || o.activeStageId !== stageId || stage.planVersion !== transition.planVersion || stage.status !== transition.from
        || ["approved", "cancelled"].includes(stage.status) || o.stopRequested || o.status !== "running"
        || !this.owns(this.queue(o.queueId), o)) return false;
      Object.assign(stage, patch);
      this.transition(o, stage, transition.to, transition.reason);
      this.save(o);
      return true;
    });
  }
  recordVote(id: string, stageId: string, planVersion: number, vote: StageVote) {
    return this.store.transaction(() => {
      const o = this.objective(id), stage = o.stages?.find(s => s.id === stageId);
      if (!stage) throw new HttpError(404, "Etapa inexistente.");
      const existing = stage.votes.find(v => v.id === vote.id);
      if (existing) return existing;
      const current = stage.planVersion === planVersion && stage.status === "reviewing"
        && stage.revision === vote.revision && o.revision === vote.revision
        && o.activeStageId === stageId && !o.stopRequested && o.status === "running";
      const recorded: StageVote = current ? vote : { ...vote, verdict: "obsolete" };
      stage.votes.push(recorded);
      this.save(o);
      return recorded;
    });
  }
  saveQueue(queue: SupervisedQueue) {
    this.store.db.prepare("INSERT OR REPLACE INTO supervised_queues VALUES (?,?)").run(queue.id, JSON.stringify(queue));
    this.store.notify();
  }
  save(objective: SupervisedObjective) {
    objective.updatedAt = Math.max(Date.now(), objective.updatedAt + 1);
    if (["blocked", "failed", "paused"].includes(objective.status) &&
        this.store.db.prepare("SELECT json_extract(data,'$.status') AS status FROM supervised_objectives WHERE id=?")
          .get(objective.id)?.status !== objective.status) {
      (objective.pauseHistory ??= []).push({ at: objective.updatedAt, reason: objective.reason });
    }
    this.store.db.prepare("INSERT OR REPLACE INTO supervised_objectives VALUES (?,?,?)")
      .run(objective.id, objective.queueId, JSON.stringify(objective));
    this.store.notify();
  }
  update(id: string, patch: Partial<SupervisedObjective>) {
    const result = { ...this.objective(id), ...patch, id };
    this.save(result);
    return result;
  }
  idempotent<T>(key: string, input: unknown, work: () => T): T {
    return this.store.transaction(() => {
      const hash = digest(JSON.stringify(input));
      const existing = this.store.db.prepare("SELECT hash,result FROM supervised_requests WHERE id=?").get(key);
      if (existing) {
        if (existing.hash !== hash) throw new HttpError(409, "A chave de solicitação já foi usada com outro conteúdo.");
        return JSON.parse(String(existing.result));
      }
      const result = work();
      this.store.db.prepare("INSERT INTO supervised_requests VALUES (?,?,?)").run(key, hash, JSON.stringify(result));
      return result;
    });
  }
  add(queue: SupervisedQueue, files: MarkdownInput[]) {
    const current = this.state().objectives.filter(o => o.queueId === queue.id);
    if (queue.staged && files.length !== 1) throw new HttpError(400, "Por etapas aceita um Markdown por cadastro.");
    if (current.length + files.length > 500) throw new HttpError(400, "Limite de 500 objetivos por fila.");
    let position = Math.max(0, ...current.map(o => o.position));
    return files.map(file => {
      const objective: SupervisedObjective = {
        id: randomUUID(), queueId: queue.id, position: ++position, sourcePath: file.path,
        content: file.content, contentHash: digest(file.content), watchSource: file.watchSource, sourceChanged: false,
        status: "pending", phase: "queued", createdAt: Date.now(), startedAt: null, updatedAt: Date.now(),
        stopRequested: null, requirements: [], runs: [], evidence: [], audits: [], corrections: 0, noProgress: 0,
        progressKey: "", reason: "", memory: "", previousReport: "", report: "", limits: { ...queue.objectiveLimits },
        testCursor: 0, checkpoint: null,
      };
      this.save(objective);
      return objective;
    });
  }
  /** A live owner is never evicted on a timeout. A dead owner is reconciled using persisted session IDs. */
  claim(queue: SupervisedQueue, objective: SupervisedObjective): boolean {
    return this.store.transaction(() => {
      const key = projectKey(queue.workspace);
      const row = this.store.db.prepare("SELECT * FROM supervised_projects WHERE project=?").get(key);
      if (row && row.owner !== this.owner) {
        if (row.host !== ownerHost) return false;
        try { process.kill(Number(row.pid), 0); return false; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
        }
        if (row.objective_id !== objective.id) return false;
      }
      if (row && row.objective_id !== objective.id) return false;
      this.store.db.prepare("INSERT OR REPLACE INTO supervised_projects VALUES (?,?,?,?,?)")
        .run(key, objective.id, this.owner, process.pid, ownerHost);
      return true;
    });
  }
  owns(queue: SupervisedQueue, objective: SupervisedObjective) {
    const row = this.store.db.prepare("SELECT owner,objective_id FROM supervised_projects WHERE project=?").get(projectKey(queue.workspace));
    return row?.owner === this.owner && row?.objective_id === objective.id;
  }
  release(queue: SupervisedQueue, objective: SupervisedObjective) {
    this.store.db.prepare(`DELETE FROM supervised_projects WHERE project=? AND objective_id=? AND owner=?
      AND NOT EXISTS (SELECT 1 FROM stage_reservations r WHERE r.objective_id=supervised_projects.objective_id)`)
      .run(projectKey(queue.workspace), objective.id, this.owner);
  }
  reorder(queueId: string, ids: string[]) {
    this.store.transaction(() => {
      const pending = this.state().objectives.filter(o => o.queueId === queueId && o.status === "pending");
      if (ids.length !== pending.length || new Set(ids).size !== ids.length || ids.some(id => !pending.some(o => o.id === id))) {
        throw new HttpError(409, "Reordene exatamente os itens ainda em espera.");
      }
      const positions = pending.map(o => o.position).sort((a, b) => a - b);
      ids.forEach((id, i) => this.update(id, { position: positions[i] }));
    });
  }
}
