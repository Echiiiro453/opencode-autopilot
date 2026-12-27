import { missionOverview } from "./mission";
import express from "express";
import packageInfo from "../package.json" with { type: "json" };
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ServerResponse } from "node:http";
import { MUSE_RUNTIME_FILES, verifierSummary, type Snapshot, type Task } from "../shared/types";
import { MAX_RUNTIME_NAMES, runtimeName } from "../shared/runtime-names";
import { caseSummary, commandSummary, excerpt, redact, sensitive } from "./supervised-files";
import { reportedUsage } from "../shared/supervised";
import type { Store } from "./store";
import type { Scheduler } from "./scheduler";
import { resolveWorkspace } from "./workspace";
import { ConfigurationError, HttpError } from "./errors";
import { emptySessionDetail, filterPublicDiffs } from "./opencode-public";
import { projectRoot } from "./config";
import { parseSessionExport, SESSION_EXPORT_MAX_BYTES } from "../shared/session-export";
import { supervisedRoutes } from "./supervised-routes";
import { evidenceExclusions } from "./etapas-evidence";
import { agentId, checkDelegation, modelId, parallelism, selectionEditSchema, subagentModels, subagents } from "./selection";
import { buildDebugArchive } from "./debug-export";

const optionalSelection = (value: unknown) =>
  typeof value === "string" && !value.trim() ? undefined : value;

const taskSchema = z.object({
  evidenceExclusions,
  maxEvidenceCollections: z.number().int().min(0).max(1000).optional(),
  maxInvalidReviews: z.number().int().min(0).max(1000).optional(),
  maxTransportErrors: z.number().int().min(0).max(1000).optional(),
  title: z.string().trim().min(3).max(120),
  dependsOnTaskId: z.string().uuid().optional(),
  // Optional when instructionsMarkdown (.md) carries the instructions.
  objective: z.string().trim().max(20_000).default(""),
  instructionsMarkdown: z.string().default(""),
  instructionsFileName: z.string().trim().max(255)
    .regex(/^[^\\/]*$/, "Nome de arquivo inválido.").default(""),
  // Raw `opencode export` JSON; parsed server-side, only the extracted
  // transcript is stored (never the raw export).
  sessionExportJson: z.string().max(SESSION_EXPORT_MAX_BYTES).default(""),
  sessionExportFileName: z.string().trim().max(255)
    .regex(/^[^\\/]*$/, "Nome de arquivo inválido.").default(""),
  workspace: z.string().trim().min(1).max(4096),
  priority: z.number().int().min(0).max(10).default(0),
  maxAttempts: z.number().int().min(0).max(10).default(5),
  maxCycles: z.number().int().min(0).max(1000).optional(),
  autonomy: z.enum(["full", "supervised"]).default("full"),
  maxRuntimeMinutes: z.number().min(0).max(1440).default(120),
  idleTimeoutMinutes: z.number().min(0).max(60).default(10),
  maxTokens: z.union([z.literal(0), z.number().int().min(100).max(10_000_000)]).default(100_000),
  maxCostUsd: z.number().min(0).max(1000).default(2),
  validationCommand: z.string().trim().max(2000).default(""),
  model: z.preprocess(optionalSelection, modelId.optional()),
  agent: z.preprocess(optionalSelection, agentId.optional()),
  verifierModel: z.preprocess(optionalSelection, modelId.optional()),
  subagents: subagents.default([]),
  subagentModels: subagentModels.default([]),
  maxParallelSubagents: parallelism.default(3),
}).strict().superRefine((input, ctx) => {
  checkDelegation(input, ctx);
  const markdown = input.instructionsMarkdown.trim();
  const sessionJson = input.sessionExportJson.trim();
  if (input.objective.length < 10 && markdown.length < 10 && !sessionJson) {
    ctx.addIssue({ code: "custom", path: ["objective"],
      message: "Informe o objetivo, anexe um .md com as instruções ou uma exportação de sessão do OpenCode." });
  }
  if (input.instructionsFileName && !markdown) {
    ctx.addIssue({ code: "custom", path: ["instructionsMarkdown"],
      message: "O arquivo .md está vazio." });
  }
  if (input.instructionsFileName && !/\.(md|markdown)$/i.test(input.instructionsFileName)) {
    ctx.addIssue({ code: "custom", path: ["instructionsFileName"],
      message: "Use um arquivo .md ou .markdown." });
  }
  if (input.sessionExportFileName && !sessionJson) {
    ctx.addIssue({ code: "custom", path: ["sessionExportJson"],
      message: "O arquivo de exportação de sessão está vazio." });
  }
}).transform((input, ctx) => {
  // Parse large exports once; the filename is display metadata, not a format check.
  let session: ReturnType<typeof parseSessionExport> | null = null;
  if (input.sessionExportJson.trim()) {
    try { session = parseSessionExport(input.sessionExportJson); } catch (error) {
      ctx.addIssue({ code: "custom", path: ["sessionExportJson"],
        message: error instanceof Error ? error.message : "Exportação de sessão inválida." });
      return z.NEVER;
    }
  }
  const markdown = input.instructionsMarkdown.trim();
  const instructionsFileName = markdown
    ? (input.instructionsFileName || "instrucoes.md") : "";
  const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const { sessionExportJson: _rawExport, ...rest } = input;
  return {
    ...rest,
    instructionsMarkdown: markdown,
    instructionsFileName,
    sessionContext: session?.context ?? "",
    sessionExportFileName: session
      ? (input.sessionExportFileName || "sessao-opencode.json") : "",
    sessionExportTitle: session?.title ?? "",
    objective: input.objective.length >= 10 ? input.objective
      : (heading && heading.length >= 10 ? heading.slice(0, 500)
        : session ? `Continuar a sessão exportada do OpenCode: ${session.title}`.slice(0, 500)
        : `Executar as instruções do arquivo ${instructionsFileName}.`),
  };
});

const permissionReplySchema = z.object({
  reply: z.enum(["once", "reject"]),
}).strict();

const limitsEditSchema = z.object({
  maxAttempts: z.number().int().min(0).max(10),
  maxCycles: z.number().int().min(0).max(1000),
  maxEvidenceCollections: z.number().int().min(0).max(1000).optional(),
  maxInvalidReviews: z.number().int().min(0).max(1000).optional(),
  maxTransportErrors: z.number().int().min(0).max(1000).optional(),
  maxRuntimeMinutes: z.number().min(0).max(1440),
  idleTimeoutMinutes: z.number().min(0).max(60),
  maxTokens: z.union([z.literal(0), z.number().int().min(100).max(10_000_000)]),
  maxCostUsd: z.number().min(0).max(1000),
}).partial().strict().refine(input => Object.keys(input).length > 0, "Informe pelo menos um limite.");

const instructionSchema = z.object({
  text: z.string().trim().min(10),
  fileName: z.string().trim().max(255).regex(/^[^\\/\r\n]*$/, "Nome de arquivo inválido.").default(""),
}).strict().refine(input => !input.fileName || /\.(md|markdown)$/i.test(input.fileName), "Use um arquivo .md ou .markdown.");

// Arquivos de execução (seção 6): somente o operador, em tarefa clássica
// pausada, pela mesma proteção local/origem da rota de validação. A criação
// de tarefa não aceita runtimePolicy (taskSchema é strict e não o declara).
// confirm=false é prévia sem escrita; confirm=true aplica; sem scope mantém
// integralmente o contrato legado.
const runtimeFileSchema = z.enum(MUSE_RUNTIME_FILES);
const runtimeFileListSchema = z.array(runtimeFileSchema).max(2)
  .refine(values => new Set(values).size === values.length, "Arquivo repetido.");
const legacyRuntimeSchema = z.object({
  attempt: z.number().int().min(0),
  generation: z.number().int().min(0),
  paths: runtimeFileListSchema,
  critical: runtimeFileListSchema,
  confirm: z.boolean(),
}).strict().refine(input => input.paths.length > 0 || input.critical.length === 0, {
  message: "Selecione ao menos um arquivo volátil ou deixe as duas listas vazias para desativar o perfil.",
  path: ["paths"],
});
const projectFileList = z.array(z.string().max(96).refine(runtimeName)).max(MAX_RUNTIME_NAMES)
  .refine(names => new Set(names).size === names.length, "Arquivo repetido.");
const projectRuntimeSchema = z.object({
  attempt: z.number().int().nonnegative(), generation: z.number().int().nonnegative(),
  paths: projectFileList, critical: projectFileList, scope: z.enum(["task", "remember", "forget"]),
  confirm: z.boolean(), previewId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
}).strict().refine(input => input.paths.length > 0 || !input.critical.length)
  .refine(input => !input.confirm || !!input.previewId);
const runtimePolicySchema = z.union([legacyRuntimeSchema, projectRuntimeSchema]);

/**
 * Vista pública da tarefa: observationsB/binding/hashes são metadado
 * privado e nunca saem; texto derivado de execução (resultado, saída de
 * validação, motivo, retry/etapa anterior, fila de instruções, parecer)
 * sai redigido. É só a vista — o armazenamento privado original, do qual
 * hashes de prova são calculados, não é mutado. Diagnóstico útil (status,
 * código de saída, linhas sem padrão de segredo) é preservado.
 */
function publicTask(task: Task): Task {
  const clean = (value: string | undefined) => value === undefined ? undefined : redact(value);
  const view: Task = {
    ...task,
    title: redact(task.title), objective: redact(task.objective),
    missionRules: clean(task.missionRules),
    instructionsMarkdown: clean(task.instructionsMarkdown),
    sessionContext: clean(task.sessionContext),
    previousTaskContext: clean(task.previousTaskContext),
    retryContext: clean(task.retryContext),
    initialResult: clean(task.initialResult),
    initialValidationOutput: clean(task.initialValidationOutput),
    result: redact(task.result), validationOutput: redact(task.validationOutput),
    reason: redact(task.reason), validationCommand: redact(task.validationCommand),
    instructionsQueue: task.instructionsQueue?.map(item => ({
      ...item, text: redact(item.text), result: clean(item.result),
      validationOutput: clean(item.validationOutput),
    })),
    verifier: task.verifier ? {
      ...task.verifier, supplemental: undefined, reason: clean(task.verifier.reason),
      references: task.verifier.references?.map(ref => ({ ...ref, path: redact(ref.path) })),
    } : task.verifier,
    verifierPageQueue: undefined,
    verifierIndexOffset: undefined,
    verifierDeliveredPageIds: undefined,
    verifierDeliveredPages: undefined,
    verifierRequiredPageIds: undefined,
    verifierIndexComplete: undefined,
    verifierEvidenceBlocked: undefined,
    verifierContextRevision: undefined,
    verifierDispatchContextHash: undefined,
    revalidation: task.revalidation ? {
      ...task.revalidation, lastPaths: task.revalidation.lastPaths?.map(path => redact(path)),
    } : task.revalidation,
  };
  if (task.lastValidation) {
    const { observationsB, binding, hashA, hashB, ...lastValidation } = task.lastValidation;
    view.lastValidation = {
      ...lastValidation, command: redact(lastValidation.command),
      readFailure: clean(lastValidation.readFailure),
      dispatchComparison: clean(lastValidation.dispatchComparison),
      reviewComparison: clean(lastValidation.reviewComparison),
      deltaAB: lastValidation.deltaAB ? {
        ...lastValidation.deltaAB,
        modified: lastValidation.deltaAB.modified.map(path => redact(path)),
        added: lastValidation.deltaAB.added.map(path => redact(path)),
        removed: lastValidation.deltaAB.removed.map(path => redact(path)),
        readError: clean(lastValidation.deltaAB.readError),
      } : lastValidation.deltaAB,
    };
  }
  if (task.resume?.basis) {
    const { revision, validationOutputHash, ...basis } = task.resume.basis;
    view.resume = { ...task.resume, basis: { ...basis, validationCommand: clean(basis.validationCommand) } };
  }
  return view;
}

/** Nomes sensíveis da política nunca são nomeados no relatório baixável. */
function omitSensitivePolicyNames(text: string, task: Task): string {
  let result = text;
  for (const name of new Set([...MUSE_RUNTIME_FILES, ...(task.runtimePolicy?.paths ?? []), ...(task.runtimePolicy?.critical ?? [])])) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(escaped, "gi"), "[arquivo sensível omitido]");
  }
  return result;
}

function runtimePolicySummary(task: Task): string {
  const policy = task.runtimePolicy;
  if (!policy) return "Arquivos de execução: nenhum perfil ativo.";
  const names = (paths: string[]) => {
    const visible = paths.filter(path => !sensitive(path));
    const omitted = paths.length - visible.length;
    const parts = [...visible, ...(omitted ? [`${omitted} nome(s) sensível(is) omitido(s)`] : [])];
    return parts.length ? parts.join(", ") : "nenhum";
  };
  return `Arquivos de execução: perfil ${policy.profile} v${policy.version}; `
    + `voláteis tolerados (metadados): ${names(policy.paths.filter(path => !policy.critical.includes(path)))}; `
    + `críticos (nunca tolerados): ${names(policy.critical)}.`;
}

type SseResponse = Pick<ServerResponse, "write" | "once" | "on" | "end" | "destroyed" | "writableEnded">;

/**
 * SSE fan-out with backpressure handling. write() returning false means
 * the kernel buffer is full, not that the client died: keep the stream,
 * coalesce to the latest snapshot while blocked, and flush on drain.
 * Streams are dropped only on close/error.
 */
export class SseHub {
  private streams = new Map<SseResponse, { blocked: boolean; pending?: string }>();

  get size() { return this.streams.size; }

  add(stream: SseResponse, initialPayload: string) {
    this.streams.set(stream, { blocked: false });
    stream.on("close", () => this.streams.delete(stream));
    stream.on("error", () => this.streams.delete(stream));
    this.send(stream, initialPayload);
  }

  broadcast(payload: string) {
    for (const stream of [...this.streams.keys()]) this.send(stream, payload);
  }

  keepalive() {
    for (const [stream, state] of this.streams) {
      if (!state.blocked) this.send(stream, ": keepalive\n\n");
    }
  }

  private send(stream: SseResponse, payload: string) {
    const state = this.streams.get(stream);
    if (!state) return;
    if (stream.destroyed || stream.writableEnded) {
      this.streams.delete(stream);
      return;
    }
    if (state.blocked) {
      state.pending = payload;
      return;
    }
    let flushed: boolean;
    try {
      flushed = stream.write(payload);
    } catch {
      this.streams.delete(stream);
      return;
    }
    if (!flushed) {
      state.blocked = true;
      stream.once("drain", () => {
        state.blocked = false;
        const pending = state.pending;
        state.pending = undefined;
        if (pending) this.send(stream, pending);
      });
    }
  }
}

export function createApp(store: Store, scheduler: Scheduler) {
  const app = express();
  const streams = new SseHub();
  let debugExportActive = false;
  const snapshot = (): Snapshot => ({
    tasks: store.list().map(publicTask),
    // Eventos também são vista: mensagem redigida, registro original intacto.
    events: store.events().map(event => ({ ...event, message: redact(event.message) })),
    paused: store.paused,
    supervised: scheduler.supervisor.db.publicState(),
    mode: scheduler.mode, workspaceRoot: scheduler.workspaceRoot, allowAnyWorkspace: scheduler.allowAnyWorkspace, connection: scheduler.connection,
  });
  let broadcastPending = false;
  store.onChange = () => {
    if (broadcastPending) return;
    broadcastPending = true;
    queueMicrotask(() => {
      broadcastPending = false;
      if (!streams.size) return;
      streams.broadcast(`data: ${JSON.stringify(snapshot())}\n\n`);
    });
  };
  setInterval(() => streams.keepalive(), 15_000).unref();

  app.disable("x-powered-by");
  app.use((req, res, next) => {
    // This MVP is deliberately a local application; reject DNS rebinding and cross-origin writes.
    if (!["127.0.0.1", "localhost"].includes(req.hostname)) {
      res.status(403).json({ error: "Acesso local necessário." }); return;
    }
    if (req.headers.origin) {
      const allowed = new Set([`http://${req.headers.host}`, "http://127.0.0.1:5173", "http://localhost:5173"]);
      if (!allowed.has(req.headers.origin)) {
        res.status(403).json({ error: "Origem não autorizada." }); return;
      }
    }
    if (!["GET", "HEAD"].includes(req.method) && !req.is("application/json")) {
      res.status(415).json({ error: "Use application/json." }); return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
      + "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; "
      + "base-uri 'none'; form-action 'self'");
    next();
  });
  // Markdown-bearing routes have no application-level size ceiling. Session
  // exports keep their separate content validation limit in taskSchema.
  const markdownJson = express.json({ limit: Number.MAX_SAFE_INTEGER });
  const normalJson = express.json({ limit: "10mb" });
  app.use((req, res, next) => {
    const markdownRoute = req.method === "POST" && (req.path === "/api/tasks"
      || /^\/api\/tasks\/[^/]+\/instructions$/.test(req.path)
      || req.path === "/api/supervised/queues"
      || /^\/api\/supervised\/queues\/[^/]+\/files$/.test(req.path));
    const parser = markdownRoute ? markdownJson : normalJson;
    parser(req, res, next);
  });

  app.get("/api/state", (_req, res) => res.json(snapshot()));
  app.get("/api/events", (_req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    streams.add(res, `data: ${JSON.stringify(snapshot())}\n\n`);
  });
  app.post("/api/tasks", async (req, res) => {
    const input = taskSchema.parse(req.body);
    if (input.dependsOnTaskId) {
      const previous = store.get(input.dependsOnTaskId);
      if (previous.mode !== scheduler.mode || previous.status === "cancelled") {
        throw new HttpError(400, "A etapa anterior deve pertencer ao modo atual e não estar cancelada.");
      }
    }
    const workspace = await resolveWorkspace(scheduler.workspaceRoot, input.workspace, scheduler.allowAnyWorkspace);
    if (scheduler.mode === "opencode" && scheduler.adapter.validateSelection) {
      try {
        await scheduler.adapter.validateSelection(input, scheduler.workspaceRoot);
        for (const item of input.subagentModels) await scheduler.adapter.validateSelection({ model: item.model }, scheduler.workspaceRoot);
        if (input.verifierModel) await scheduler.adapter.validateSelection({ model: input.verifierModel }, scheduler.workspaceRoot);
      } catch (error) {
        if (error instanceof ConfigurationError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    res.status(201).json(scheduler.createWithRuntime({ ...input, workspace }));
  });
  app.get("/api/opencode/options", async (_req, res) => {
    if (!scheduler.adapter.options) {
      res.json({ models: [], agents: [], subagents: [], defaultModel: null });
      return;
    }
    try {
      res.json(await scheduler.adapter.options(scheduler.workspaceRoot));
    } catch {
      // Never echo upstream errors: they can carry credentials or settings.
      res.status(502).json({ error: "Não foi possível consultar modelos e agentes no OpenCode." });
    }
  });
  app.get("/api/tasks/:id/mission", (req, res) => {
    res.json(missionOverview(store, store.get(req.params.id)));
  });
  app.post("/api/tasks/:id/mission", async (req, res) => {
    const input = z.object({ rules: z.string().trim().max(6000), expectedGeneration: z.number().int().nonnegative(),
      confirm: z.literal(true) }).strict().parse(req.body);
    await scheduler.configureMission(req.params.id, input.rules, input.expectedGeneration);
    res.json({ ok: true });
  });
  app.get("/api/tasks/:id/session", async (req, res) => {
    const task = store.get(req.params.id);
    if (!scheduler.adapter.sessionDetail) {
      res.json(emptySessionDetail());
      return;
    }
    try {
      const detail = await scheduler.adapter.sessionDetail(task);
      const filtered = filterPublicDiffs(detail.diffs ?? [], task.runtimePolicy?.paths,
        task.runtimePolicy?.profile === "project" ? [...task.runtimePolicy.paths, ...task.runtimePolicy.critical] : undefined);
      res.json({
        ...detail,
        diffs: filtered.diffs,
        ...(filtered.withheld ? { diffsTruncated: true } : {}),
      });
    } catch {
      res.status(502).json({ error: "Não foi possível consultar a sessão no OpenCode." });
    }
  });
  app.post("/api/tasks/:id/permissions/:requestID", async (req, res) => {
    const { reply } = permissionReplySchema.parse(req.body);
    const task = store.get(req.params.id);
    if (!scheduler.adapter.replyPermission) {
      throw new HttpError(409, "Este modo não tem solicitações de permissão.");
    }
    let action: string;
    try {
      ({ action } = await scheduler.adapter.replyPermission(task, req.params.requestID, reply));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      res.status(502).json({ error: "Não foi possível responder à solicitação no OpenCode." });
      return;
    }
    // Audit the decision only: no resources, commands, or secrets.
    const safeAction = /^[A-Za-z0-9._-]{1,64}$/.test(action) ? ` (${action})` : "";
    store.event(task.id, reply === "once"
      ? `Permissão aprovada uma vez pelo usuário${safeAction}.`
      : `Permissão rejeitada pelo usuário${safeAction}.`, reply === "once" ? "info" : "warning");
    res.json({ ok: true });
  });
  app.post("/api/tasks/:id/suspend-wait", (req, res) => {
    const task = store.get(req.params.id);
    if (task.status !== "paused" || !task.providerWait) throw new HttpError(409, "A espera já terminou.");
    scheduler.stopTask(task.id, "paused");
    res.json({ ok: true });
  });
  app.post("/api/tasks/:id/cancel", (req, res) => {
    scheduler.stopTask(req.params.id);
    res.json({ ok: true });
  });
  app.post("/api/tasks/:id/retry", (req, res) => {
    scheduler.retry(req.params.id);
    res.json({ ok: true });
  });
  app.post("/api/tasks/:id/resume-long", async (req, res) => {
    z.object({}).strict().parse(req.body);
    await scheduler.resumeLongRunning(req.params.id);
    res.json({ ok: true });
  });
  app.post("/api/tasks/:id/resume", async (req, res) => {
    z.object({}).strict().parse(req.body);
    await scheduler.resumeTask(req.params.id);
    res.json({ ok: true });
  });
  // Phase-aware resume: deterministic preview shared by the panel and recovery.
  app.get("/api/tasks/:id/resume-plan", async (req, res) => {
    res.json(await scheduler.resumePlan(req.params.id));
  });
  app.post("/api/tasks/:id/resume-phase", async (req, res) => {
    const input = z.object({
      action: z.enum(["continue", "verify_only", "validate_only", "new_session", "check_state"]),
      requestId: z.string().uuid(),
      expectedAttempt: z.number().int().min(0),
      expectedGeneration: z.number().int().min(0),
    }).strict().parse(req.body);
    res.json(await scheduler.resumePhase(req.params.id, input));
  });
  // D3: operator-configured validation command on a paused task.
  app.post("/api/tasks/:id/validation", (req, res) => {
    const input = z.object({ command: z.string().trim().min(1).max(2000) }).strict().parse(req.body);
    scheduler.configureValidation(req.params.id, input.command);
    res.json({ ok: true });
  });
  // Seção 6: arquivos de execução do operador, mesma proteção da validação
  // (middleware local/origem/JSON) e tarefa clássica pausada imposta pelo
  // scheduler. confirm=false devolve a prévia normalizada sem escrever;
  // confirm=true aplica (listas vazias desativam) e invalida a prova.
  app.post("/api/tasks/:id/runtime-policy", async (req, res) => {
    const input = runtimePolicySchema.parse(req.body);
    res.json(await scheduler.configureRuntime(req.params.id, input));
  });
  app.post("/api/tasks/:id/limits", (req, res) => {
    scheduler.updateLimits(req.params.id, limitsEditSchema.parse(req.body));
    res.json({ ok: true });
  });
  app.post("/api/tasks/:id/selection", async (req, res) => {
    const task = await scheduler.updateSelection(req.params.id, selectionEditSchema.parse(req.body));
    res.json({ ok: true, task: publicTask(task) });
  });
  app.post("/api/tasks/:id/instructions", (req, res) => {
    const input = instructionSchema.parse(req.body);
    res.status(201).json(scheduler.addInstructions(req.params.id, input.text, input.fileName));
  });
  app.post("/api/tasks/:id/instructions/:instructionId/cancel", (req, res) => {
    scheduler.cancelInstructions(req.params.id, req.params.instructionId);
    res.json({ ok: true });
  });
  app.post("/api/control/:action", (req, res) => {
    if (req.params.action === "pause") scheduler.pauseAll();
    else if (req.params.action === "resume") scheduler.resumeQueue();
    else { res.status(404).json({ error: "Ação não encontrada." }); return; }
    res.json({ ok: true });
  });
  app.get("/api/tasks/:id/report", async (req, res) => {
    const task = store.get(req.params.id);
    const generationStart = task.generation ?? 0;
    const consultedAt = new Date().toISOString();
    // Somente leitura: a prévia de retomada não executa comando nem toca na sessão.
    const plan = await scheduler.resumePlan(task.id).catch(() => undefined);
    const history = store.reportEntries(task.id);
    const lastPause = history.findLast(entry => entry.kind === "pause");
    const attempts = store.db.prepare("SELECT data FROM attempts WHERE task_id=? ORDER BY attempt").all(task.id)
      .map(row => JSON.parse(String(row.data)) as Task).concat(task);
    const usage = reportedUsage([], attempts);
    const role = (key: "verifier" | "executor", available: boolean) => `${key}: ` + (available
      ? `${usage.byRole[key].tokens} tokens · US$ ${usage.byRole[key].costUsd.toFixed(4)} reportados` : "indisponível");
    const report = [
      `# ${excerpt(task.title)}`, `Modo: ${task.mode} | Estado: ${task.status}`,
      `Projeto: ${task.workspace}`, `Sessão: ${task.sessionId ?? "não iniciada"}`,
      ...(task.dependsOnTaskId ? [`Etapa anterior: ${task.dependsOnTaskId}`] : []),
      `Orquestrador: modelo ${task.model ?? "padrão configurado do Autopilot/OpenCode"} | agente ${task.agent ?? "padrão"}`,
      `Subagentes: ${task.subagents?.length ? task.subagents.join(", ") : "nenhum selecionado"} | Paralelismo máximo: ${task.maxParallelSubagents ?? 3}`,
      ...(task.subagentModels?.length ? [`Modelos dos subagentes: ${task.subagentModels.map(item => `${item.agent}: ${item.model}`).join(", ")}`] : []),
      `Modelo verificador: ${task.verifierModel ?? "não configurado"}`,
      `Verificador: ${excerpt(verifierSummary(task))}`,
      `Tentativa: ${task.attempt}/${task.maxAttempts || "ilimitado"} | Autonomia: ${task.autonomy ?? "full"} | Ciclos autônomos: ${task.cycles ?? 0}/${(task.maxCycles ?? task.maxAttempts) || "ilimitado"}`,
      `Limites da tarefa: ${task.maxRuntimeMinutes === 0 ? "tempo ilimitado" : `${task.maxRuntimeMinutes} min por janela de execução`}, ${task.maxTokens === 0 ? "sem teto de tokens" : `${task.maxTokens} tokens`} e ${task.maxCostUsd === 0 ? "custo ilimitado" : `US$ ${task.maxCostUsd}`} acumulados entre tentativas.`,
      `Tokens reportados: ${usage.tokens} | Custo reportado: US$ ${usage.costUsd.toFixed(4)}`,
      role("executor", attempts.some(t => !!t.sessionId || !!t.tokens || !!t.costUsd)),
      role("verifier", attempts.some(t => !!t.verifierUsage)), "Estimativas de reserva não são consumo reportado.",
      "## Objetivo", excerpt(task.objective),
      ...(task.initialResult ? ["## Resultado da etapa inicial", excerpt(task.initialResult)] : []),
      ...(task.instructionsQueue ?? []).flatMap((item, index) => [
        `## Instruções adicionais ${index + 1} (${item.status})${item.fileName ? ` — ${item.fileName}` : ""}`,
        excerpt(item.text, 120), excerpt(item.result || ""),
      ]),
      ...(task.instructionsMarkdown ? [`## Instruções (.md${task.instructionsFileName ? `: ${task.instructionsFileName}` : ""})`, excerpt(task.instructionsMarkdown, 120)] : []),
      ...(task.sessionContext ? [`## Sessão anterior exportada do OpenCode${task.sessionExportFileName ? ` (${task.sessionExportFileName})` : ""}`] : []),
      "## Resultado", excerpt(task.result) || "Sem resultado.",
      "## Validação", task.validationCommand ? `Comando configurado: ${commandSummary(task.validationCommand)}` : "Nenhum comando configurado.",
      ...(!history.some(h => h.kind === "validation") ? [task.validationOutput ? "Histórico detalhado indisponível." : "Não executada."] : []),
      runtimePolicySummary(task),
      "## Histórico", `Reparos: ${history.filter(h => h.kind === "repair").length} · Coletas de testes: ${history.filter(h => h.kind === "validation").length}`,
      ...history.map(h => {
        const prefix = `${new Date(h.at).toISOString()} · tentativa ${h.attempt}`;
        if (h.kind === "validation") return `${prefix} · Executado: ${commandSummary(h.command)} · saída ${h.result.exitCode ?? "indisponível"}\n${caseSummary(h.result.cases, h.result.casesTruncated)}`;
        if (h.kind === "verification") return `${prefix} · Verificador: ${h.verdict} · revisão ${h.revision ?? "indisponível"} · material pendente: ${h.pending ?? "indisponível"} · ${excerpt(h.reason)}`;
        return `${prefix} · ${h.kind === "pause" ? "Pausa" : "Reparo"}: ${excerpt(h.reason)}`;
      }),
      ...(lastPause?.kind === "pause" ? ["## Razão histórica da pausa", excerpt(lastPause.reason)] : []),
      "## Estado atual para retomada",
      `Horário da consulta: ${consultedAt}`,
      `Fase: ${task.resume?.resumePhase ?? "indisponível"} | Tentativa: ${task.attempt} | Geração: ${generationStart} | Código de pausa: ${task.resume?.pauseCode ?? "indisponível"}`,
      `Saída de validação (resumo sanitizado): ${task.validationOutput ? `código de saída ${task.lastValidation?.exitCode ?? "indisponível"}; ${task.validationOutput.length} caracteres registrados, conteúdo omitido no relatório` : "sem saída registrada"}`,
      `Comparações disponíveis: ${plan?.comparisons.join("; ") ?? "indisponíveis nesta consulta"}`,
      `Resumo das diferenças na entrega: ${[plan?.divergedDuring && plan.deltaDuring, plan?.deltaAfter].filter(Boolean).join("; ") || "consulte as comparações disponíveis"}`,
      `Ação permitida (recomendação): ${plan?.recommendation ?? "indisponível"}${plan?.reasons.length ? ` — ${plan.reasons.join(" ")}` : ""}`,
    ].map(redact).join("\n\n");
    // Comparisons/observações e motivos podem nomear arquivos voláteis;
    // nomes sensíveis da política nunca saem no relatório baixável.
    const sanitizedReport = omitSensitivePolicyNames(report, task)
      + ((store.get(task.id).generation ?? 0) !== generationStart ? "\n\nPrévia possivelmente vencida; atualize." : "");
    res.setHeader("Content-Disposition", `attachment; filename="autopilot-${task.id}.md"`);
    res.type("text/markdown").send(sanitizedReport);
  });
  app.post("/api/tasks/:id/debug-export", async (req, res) => {
    const input = z.object({
      scope: z.enum(["task", "last_incident"]).default("task"),
      includeService: z.boolean().default(false),
    }).strict().parse(req.body);
    const task = store.get(req.params.id);
    if (debugExportActive) throw new HttpError(409, "Já existe uma exportação de diagnóstico em andamento.");
    debugExportActive = true;
    try {
      // Capture a bounded, task-scoped sequence cut; no provider or workspace reads.
      const coverage = store.diagnosticCoverage(task.id);
      const rows = store.latestDiagnosticEvents(task.id, 10_000);
      const events = rows.map(row => ({ seq: row.seq, at: row.at, data: JSON.parse(row.data) }));
      const totalReports = store.reportEntryCount(task.id);
      const reports = store.recentReportEntries(task.id, 2_000);
      let result: Awaited<ReturnType<typeof buildDebugArchive>>;
      try {
        result = await buildDebugArchive(task, reports, events, input, {
          appVersion: packageInfo.version, nodeVersion: process.version, platform: process.platform,
        }, { events: coverage.total, reports: totalReports, lostEvents: coverage.lost });
      } catch (error) {
        if (error instanceof Error && error.message.includes("limite seguro de 20 MiB"))
          throw new HttpError(413, "O diagnóstico excede 20 MiB; escolha Último incidente.");
        throw error;
      }
      const shortId = task.id.replaceAll("-", "").slice(0, 8);
      const date = new Date().toISOString().slice(0, 10);
      res.status(200);
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="autopilot-debug-${shortId}-${date}.zip"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", result.bytes.byteLength);
      res.end(result.bytes);
    } finally { debugExportActive = false; }
  });
  supervisedRoutes(app, scheduler.supervisor);
  app.use("/api", (_req, res) => res.status(404).json({ error: "Rota não encontrada." }));
  const distDir = join(projectRoot, "dist");
  const indexFile = join(distDir, "index.html");
  app.use(express.static(distDir));
  app.get("/{*path}", (_req, res) => {
    if (!existsSync(indexFile)) {
      res.status(503).type("text/plain").send("Painel não compilado. Execute npm run build na pasta do Autopilot.");
      return;
    }
    res.sendFile(indexFile);
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) { res.end(); return; }
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") });
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (typeof error === "object" && error !== null && "type" in error) {
      if (error.type === "entity.parse.failed") {
        res.status(400).json({ error: "JSON inválido." }); return;
      }
      if (error.type === "entity.too.large") {
        res.status(413).json({ error: "Corpo da requisição muito grande." }); return;
      }
    }
    res.status(500).json({ error: "Erro interno do Autopilot." });
  });
  return app;
}
