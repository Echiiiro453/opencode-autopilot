import { randomUUID, createHash } from "node:crypto";
import { hostname } from "node:os";
import type { Store } from "./store";
import { HttpError } from "./errors";
import type { MarkdownInput, SupervisedObjective, SupervisedQueue, SupervisedState } from "../shared/supervised";

export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const projectKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const ownerHost = hostname();

/** Additive migration: classic tasks/attempts remain untouched. All reservations use BEGIN IMMEDIATE. */
export class SupervisedStore {
  readonly owner = randomUUID();
  constructor(readonly store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS supervised_queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS supervised_objectives (id TEXT PRIMARY KEY, queue_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS supervised_requests (id TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS supervised_projects (
        project TEXT PRIMARY KEY, objective_id TEXT NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL, host TEXT NOT NULL
      );
    `);
  }
  state(): SupervisedState {
    const queues = this.store.db.prepare("SELECT data FROM supervised_queues ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.data)) as SupervisedQueue);
    const objectives = this.store.db.prepare("SELECT data FROM supervised_objectives ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.data)) as SupervisedObjective).sort((a, b) => a.position - b.position);
    return { queues, objectives };
  }
  publicState(): SupervisedState {
    const state = this.state();
    return { queues: state.queues, objectives: state.objectives.map(o => ({
      ...o, leadNotes: undefined, peerVote: undefined, content: "", memory: "", previousReport: "", report: "",
      baseline: o.baseline ? { hash: o.baseline.hash, files: {} } : undefined,
      evidence: o.evidence.map(e => ({ ...e, output: e.output.slice(-4000) })),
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
    return JSON.parse(String(row.data));
  }
  saveQueue(queue: SupervisedQueue) {
    this.store.db.prepare("INSERT OR REPLACE INTO supervised_queues VALUES (?,?)").run(queue.id, JSON.stringify(queue));
    this.store.notify();
  }
  save(objective: SupervisedObjective) {
    objective.updatedAt = Date.now();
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
    this.store.db.prepare("DELETE FROM supervised_projects WHERE project=? AND objective_id=? AND owner=?")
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
