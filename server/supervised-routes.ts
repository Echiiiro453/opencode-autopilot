import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Supervisor } from "./supervisor";
import { defaultSupervisedLimits, type SupervisedQueue } from "../shared/supervised";
import { resolveWorkspace } from "./workspace";
import { HttpError } from "./errors";
import { evidenceExclusions } from "./etapas-evidence";
import { panelDetail, recoverStage } from "./etapas-panel";
import { objectiveReport, relativePath, restoreFile, revision, redact } from "./supervised-files";

const limits = z.object({
  maxRuntimeMinutes: z.number().min(0).max(43_200),
  maxTokens: z.number().int().min(0).max(1_000_000_000),
  maxCostUsd: z.number().min(0).max(100_000),
  maxCorrections: z.number().int().min(0).max(1000),
  maxNoProgress: z.number().int().min(0).max(1000),
  maxEvidenceCollections: z.number().int().min(0).max(1000).optional(),
  maxInvalidReviews: z.number().int().min(0).max(1000).optional(),
  maxTransportErrors: z.number().int().min(0).max(1000).optional(),
}).strict();
const model = z.string().trim().max(200).regex(/^[^/\s]+\/[^\s]+$/).optional();
const files = z.array(z.object({
  path: z.string().max(500).refine(p => {
    try { relativePath(p); return /\.(md|markdown)$/i.test(p); } catch { return false; }
  }, "Informe um caminho relativo .md válido."),
  content: z.string().refine(s => s.trim().length >= 10 && !s.includes("\0") && !s.includes("\uFFFD"), "Markdown vazio/ilegível."),
  watchSource: z.boolean().default(false),
}).strict()).min(1).max(50);
const command = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  command: z.string().trim().min(1).max(2000),
  parser: z.enum(["tap", "node", "pytest", "vitest"]),
}).strict();
const commands = z.array(command).max(20).refine(c => new Set(c.map(item => item.id)).size === c.length, "IDs dos comandos devem ser únicos.");
const createSchema = z.object({
  evidenceExclusions,
  staged: z.boolean().optional(),
  pauseForPlan: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  readConcurrency: z.number().int().min(1).max(4).optional(),
  requestId: z.string().uuid(), name: z.string().trim().min(3).max(120), workspace: z.string().min(1).max(4096),
  files, rigorous: z.boolean().optional(), dualReview: z.boolean().optional(), leadModel: model, model, plannerModel: model, reviewerModel: model, agent: z.string().regex(/^[A-Za-z0-9._-]+$/).max(100).optional(),
  commands: commands.default([]),
  limits: limits.default(defaultSupervisedLimits), objectiveLimits: limits.default(defaultSupervisedLimits),
}).strict();
export function supervisedRoutes(app: Express, engine: Supervisor) {
  const db = engine.db;
  app.get("/api/supervised", (_req, res) => res.json(db.publicState()));
  app.post("/api/supervised/queues", async (req, res) => {
    if (!engine.enabled) throw new HttpError(409, "Ative o modo OpenCode para cadastrar a fila supervisionada.");
    const input = createSchema.parse(req.body);
    if (!input.staged && (input.autoStart !== undefined || input.pauseForPlan !== undefined)) {
      throw new HttpError(400, "Início automático e pausa do plano exigem Por etapas.");
    }
    if (!input.staged && input.readConcurrency !== undefined) throw new HttpError(400, "Concorrência de leitura exige fila por etapas.");
    if (input.staged && input.files.length !== 1) throw new HttpError(400, "Por etapas inicia com exatamente um Markdown.");
    const workspace = await resolveWorkspace(engine.root, input.workspace, engine.allowAny);
    await engine.adapter.validateSelection?.({ model: input.model, agent: input.agent }, workspace);
    await engine.adapter.validateSelection?.({ model: input.reviewerModel }, workspace);
    if (!input.staged && input.dualReview && !input.rigorous) throw new HttpError(400, "A dupla revisão exige revisão rigorosa.");
    if (input.leadModel) await engine.adapter.validateSelection?.({ model: input.leadModel }, workspace);
    if (input.plannerModel) await engine.adapter.validateSelection?.({ model: input.plannerModel }, workspace);
    const result = db.idempotent(input.requestId, input, () => {
      const queue: SupervisedQueue = {
        id: randomUUID(), name: input.name, workspace, status: "paused",
        evidenceExclusions: input.evidenceExclusions,
        rigorous: input.rigorous, dualReview: input.dualReview, leadModel: input.leadModel, model: input.model, plannerModel: input.plannerModel, reviewerModel: input.reviewerModel, agent: input.agent, commands: input.commands,
        ...(input.staged ? { staged: true, rigorous: true, dualReview: true, readConcurrency: input.readConcurrency ?? 2,
          pauseForPlan: input.pauseForPlan ?? false } : {}),
        limits: input.limits, objectiveLimits: input.objectiveLimits, createdAt: Date.now(), startedAt: null,
        reason: "Confira a ordem dos arquivos e inicie a fila.",
      };
      if (input.autoStart) Object.assign(queue, { status: "running", startedAt: Date.now(), reason: "" });
      db.saveQueue(queue);
      const objectives = db.add(queue, input.files);
      engine.store.event(null, input.autoStart ? "Fila Por etapas liberada." : "Fila Supervisionada cadastrada; aguardando início explícito.");
      return { queue, objectives };
    });
    res.status(201).json(result);
  });
  app.post("/api/supervised/queues/:id/files", (req, res) => {
    const input = z.object({ requestId: z.string().uuid(), files }).strict().parse(req.body);
    const queue = db.queue(req.params.id);
    if (queue.staged && input.files.length !== 1) throw new HttpError(400, "Por etapas aceita um Markdown por cadastro.");
    res.status(201).json(db.idempotent(input.requestId, { queueId: queue.id, ...input }, () => db.add(queue, input.files)));
  });
  app.post("/api/supervised/queues/:id/reorder", (req, res) => {
    const { ids } = z.object({ ids: z.array(z.string().uuid()).max(500) }).strict().parse(req.body);
    db.queue(req.params.id);
    db.reorder(req.params.id, ids);
    res.json({ ok: true });
  });
  app.post("/api/supervised/queues/:id/control", (req, res) => {
    const { action } = z.object({ action: z.enum(["pause", "resume"]) }).strict().parse(req.body);
    if (action === "pause") engine.pauseQueue(req.params.id);
    else engine.resumeQueue(req.params.id);
    res.json({ ok: true });
  });
  app.post("/api/supervised/queues/:id/limits", (req, res) => {
    const input = z.object({ limits: limits.partial(), objectiveId: z.string().uuid().optional() }).strict().parse(req.body);
    engine.editLimits(req.params.id, input.limits, input.objectiveId);
    res.json({ ok: true });
  });
  app.post("/api/supervised/queues/:id/commands", (req, res) => {
    const input = z.object({ commands }).strict().parse(req.body);
    const q = db.queue(req.params.id);
    if (q.staged && db.state().objectives.some(o => o.queueId === q.id && o.plan)) {
      throw new HttpError(409, "Comandos congelados pelo plano de etapas.");
    }
    if (q.status !== "paused" || db.state().objectives.some(o => o.queueId === q.id && (o.status === "running" || o.stopRequested))) {
      throw new HttpError(409, "Pause a fila e aguarde antes de alterar comandos.");
    }
    db.saveQueue({ ...q, commands: input.commands });
    for (const o of db.state().objectives.filter(o => o.queueId === q.id && !["completed", "skipped"].includes(o.status))) {
      db.update(o.id, { evidence: o.evidence.map(e => ({ ...e, valid: false })), testCursor: 0 });
    }
    res.json({ ok: true });
  });
  app.get("/api/supervised/objectives/:id", (req, res) => res.json(db.objective(req.params.id)));
  app.get("/api/supervised/objectives/:id/stages", (req, res) => {
    res.set("Cache-Control", "no-store").json(panelDetail(db, db.objective(req.params.id)));
  });
  app.post("/api/supervised/objectives/:id/recovery", (req, res) => {
    const updatedAt = z.number().int();
    recoverStage(db, req.params.id, z.union([
      z.object({ updatedAt, action: z.literal("command"), command }).strict(),
      z.object({ updatedAt, action: z.enum(["collect", "revalidate"]), stageId: z.string().min(1) }).strict(),
    ]).parse(req.body));
    res.json({ ok: true });
  });
  app.post("/api/supervised/objectives/:id/control", (req, res) => {
    const input = z.object({
      action: z.enum(["resume", "retry", "skip", "cancel", "audit"]),
      reason: z.string().trim().max(2000).default(""),
    }).strict().parse(req.body);
    engine.controlObjective(req.params.id, input.action, input.reason);
    res.json({ ok: true });
  });
  app.get("/api/supervised/objectives/:id/report", (req, res) => {
    const o = db.objective(req.params.id);
    res.setHeader("Content-Disposition", `attachment; filename="supervised-${o.id}.md"`);
    res.type("text/markdown").send(objectiveReport(o, db.reservations(o.id)));
  });
  app.get("/api/supervised/objectives/:id/records", (req, res) => {
    const o = db.objective(req.params.id);
    res.setHeader("Content-Disposition", `attachment; filename="supervised-${o.id}.json"`);
    if (db.queue(o.queueId).staged) {
      res.json({ hash: o.contentHash, planVersion: o.planVersion, revision: o.revision, ...panelDetail(db, o) });
      return;
    }
    // Prompts may contain code bundles. Only public operational records are exported here.
    res.json({ objective: o.content, hash: o.contentHash, requirements: o.requirements, evidence: o.evidence,
      audits: o.audits, microReviews: o.microReviews, checkpoint: o.checkpoint, memory: o.memory,
      sessions: o.runs.map(({ sessionId, promptId, role, dispatch, tokens, costUsd }) => ({ sessionId, promptId, role, dispatch, tokens, costUsd })) });
  });
  app.get("/api/supervised/objectives/:id/changes", (req, res) => {
    const o = db.objective(req.params.id);
    const current = revision(db.queue(o.queueId).workspace);
    const paths = new Set([...Object.keys(o.baseline?.files ?? {}), ...Object.keys(current.files)]);
    res.json([...paths].filter(path => current.files[path]?.hash !== o.baseline?.files[path]?.hash).map(path => ({
      path, expectedHash: current.files[path]?.hash ?? "missing", restorable: !!o.baseline?.files[path],
    })));
  });
  app.post("/api/supervised/objectives/:id/restore", (req, res) => {
    const input = z.object({ path: z.string().max(500), expectedHash: z.string().regex(/^(missing|[a-f0-9]{64})$/) }).strict().parse(req.body);
    const o = db.objective(req.params.id);
    const q = db.queue(o.queueId);
    if (q.status !== "paused" || engine.blocksWorkspace(q.workspace)) throw new HttpError(409, "Pause a fila e confirme a parada antes de restaurar.");
    restoreFile(q.workspace, engine.artifactRoot, o, input.path, input.expectedHash);
    db.update(o.id, { evidence: o.evidence.map(e => ({ ...e, valid: false })) });
    engine.store.event(o.id, `Restauração seletiva explícita: ${redact(input.path)}. Backup original preservado.`);
    res.json({ ok: true });
  });
}
