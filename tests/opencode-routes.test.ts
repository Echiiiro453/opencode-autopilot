import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createApp } from "../server/app";
import { Store } from "../server/store";
import { Scheduler } from "../server/scheduler";
import { DemoAdapter, type Adapter, type PermissionReply, type SessionSnapshot } from "../server/adapter";
import { ConfigurationError, HttpError } from "../server/errors";
import type { OpenCodeOptions, Task, TaskSessionDetail } from "../shared/types";

class FakeAdapter implements Adapter {
  switchSelection?: Adapter["switchSelection"];
  async validateSelection(task: Pick<Task, "model" | "agent" | "subagents">) {
    const options = await this.options();
    if (task.model && !options.models.some(item => item.id === task.model)) {
      throw new ConfigurationError(`Modelo não disponível no OpenCode: ${task.model}. Escolha outro modelo na tarefa ou corrija OPENCODE_MODEL.`);
    }
    if (task.agent && !options.agents.some(item => item.id === task.agent)) {
      throw new ConfigurationError(`Agente não disponível no OpenCode: ${task.agent}. Escolha um agente principal válido na tarefa.`);
    }
    const unknown = task.subagents?.filter(id => !options.subagents.some(item => item.id === id));
    if (unknown?.length) throw new ConfigurationError(`Subagente(s) não disponível(is) no OpenCode: ${unknown.join(", ")}. Escolha subagentes válidos na tarefa.`);
  }
  replies: Array<{ sessionId: string | null; requestID: string; reply: PermissionReply }> = [];
  created: Task[] = [];
  snapshot: SessionSnapshot = {
    active: true, received: true, tokens: 0, costUsd: 0,
    activityKey: "a1", result: "", awaitingInput: false,
  };
  async health() { return "fake"; }
  async create(task: Task) { this.created.push({ ...task }); }
  async send(_task: Task) {}
  async interrupt(_task: Task) {}
  async inspect(_task: Task) { return this.snapshot; }
  async options(): Promise<OpenCodeOptions> {
    return {
      models: [{ id: "zcode-proxy/glm-5.4", name: "GLM 5.4", provider: "zcode-proxy" },
        { id: "zcode-proxy/glm-5.3-flash", name: "GLM 5.3 Flash", provider: "zcode-proxy" }],
      agents: [{ id: "build", name: "Build", description: "Principal" }],
      subagents: [{ id: "explore", name: "Explore", description: "Exploração" }, { id: "general", name: "General" }],
      defaultModel: "zcode-proxy/glm-5.4",
    };
  }
  async sessionDetail(_task: Task): Promise<TaskSessionDetail> {
    return {
      messages: [{ id: "msg_1", role: "assistant", text: "texto publico", createdAt: 1 }],
      permissions: [{ id: "per_1", action: "bash", resources: ["npm test"] }],
      diffs: [{ file: "a.ts", patch: "@@ -1 +1 @@", additions: 1, deletions: 1, status: "modified" }],
      awaitingForms: true,
    };
  }
  async replyPermission(task: Task, requestID: string, reply: PermissionReply) {
    if (requestID !== "per_1" || !task.sessionId) {
      throw new HttpError(404, "Solicitação de permissão não encontrada nesta tarefa.");
    }
    this.replies.push({ sessionId: task.sessionId, requestID, reply });
    return { action: "bash" };
  }
}

async function setup(adapter: Adapter, mode: "demo" | "opencode" = "opencode", allowAnyWorkspace = false) {
  const root = await mkdtemp(join(tmpdir(), "autopilot-routes-"));
  const store = new Store(":memory:");
  const scheduler = new Scheduler(store, adapter, mode, root, allowAnyWorkspace);
  const server = createApp(store, scheduler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  };
  return { root, store, scheduler, base, post, close };
}

const input = (root: string) => ({
  title: "Tarefa real", objective: "Executar o objetivo com modelo escolhido.", workspace: root,
});
test("API: cria tarefa com verificador e recusa modelo desconhecido", async () => {
  const s = await setup(new FakeAdapter());
  try {
    const verifierModel = "zcode-proxy/glm-5.3-flash";
    const response = await s.post("/api/tasks", { ...input(s.root), verifierModel });
    assert.equal(response.status, 201);
    const task = await response.json() as Task;
    assert.equal(s.store.get(task.id).verifierModel, verifierModel);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), verifierModel: "p/desconhecido" })).status, 400);
    assert.equal(s.store.list().length, 1);
  } finally { await s.close(); }
});

test("API: altera selecao de modelos em tarefa pendente e em execucao", async () => {
  const fake = new FakeAdapter();
  const s = await setup(fake);
  try {
    const model = "zcode-proxy/glm-5.4", flash = "zcode-proxy/glm-5.3-flash";
    const task = await (await s.post("/api/tasks", { ...input(s.root), model })).json() as Task;
    const path = `/api/tasks/${task.id}/selection`;
    const response = await s.post(path, { model: ` ${flash} ` });
    assert.equal(response.status, 200);
    assert.equal(s.store.get(task.id).model, flash);
    assert.ok(s.store.events().some(e => e.taskId === task.id && e.message.includes(`${model} → ${flash}`)));
    s.store.update(task.id, { status: "running", sessionId: "ses_live", tokens: 321, costUsd: 0.25 });
    const switches: unknown[] = [];
    fake.switchSelection = async (old, selection) => {
      assert.equal(old.model, flash);
      assert.equal(s.store.get(task.id).model, flash);
      switches.push(selection);
    };
    const changes = { model, subagents: ["general"], subagentModels: [{ agent: "general", model: flash }], verifierModel: flash };
    const live = await s.post(path, changes);
    assert.equal(live.status, 200);
    const updated = s.store.get(task.id);
    const publicResponse = await live.json() as { ok: boolean; task: Task };
    assert.equal("verifierPageQueue" in publicResponse.task, false, "IDs de evidência da fila não saem na projeção pública");
    assert.equal("verifierIndexOffset" in publicResponse.task, false);
    const { verifierPageQueue: _queue, verifierIndexOffset: _offset,
      verifierDeliveredPageIds: _deliveredIds, verifierDeliveredPages: _deliveredPages,
      verifierRequiredPageIds: _required, verifierIndexComplete: _complete,
      verifierEvidenceBlocked: _blocked, verifierContextRevision: _revision,
      verifierDispatchContextHash: _dispatchHash, ...publicTask } = updated;
    assert.deepEqual(publicResponse, { ok: true, task: publicTask });
    assert.deepEqual(updated, { ...updated, ...changes, sessionId: "ses_live", tokens: 321, costUsd: 0.25 });
    assert.equal((await s.post(path, { maxParallelSubagents: 5 })).status, 200);
    assert.equal(s.store.get(task.id).maxParallelSubagents, 5);
    assert.deepEqual(switches, [{ model }]);
    assert.equal((await s.post(path, { subagents: [] })).status, 400);
    const report = await (await fetch(`${s.base}/api/tasks/${task.id}/report`)).text();
    assert.ok(report.includes(`Modelo verificador: ${flash}`) && report.includes(`general: ${flash}`));
  } finally { await s.close(); }
});

test("API: valida selecao e rejeita casos invalidos", async () => {
  const fake = new FakeAdapter();
  const s = await setup(fake);
  try {
    const model = "zcode-proxy/glm-5.4";
    const task = await (await s.post("/api/tasks", { ...input(s.root), model, agent: "build" })).json() as Task;
    const original = s.store.get(task.id);
    const path = `/api/tasks/${task.id}/selection`;
    for (const body of [{}, { model: "p/x" }, { agent: "x" }, { subagents: ["x"] }, { verifierModel: "p/x" },
      { subagents: ["general"], subagentModels: [{ agent: "general", model: "p/x" }] }, { maxParallelSubagents: 9 }]) {
      assert.equal((await s.post(path, body)).status, 400);
    }
    assert.deepEqual(s.store.get(task.id), original);
    assert.equal((await s.post(path, { agent: " " })).status, 200);
    assert.equal(s.store.get(task.id).agent, undefined);
    s.store.update(task.id, { status: "running", sessionId: "ses_live" });
    const before = s.store.get(task.id);
    for (const body of [{ model: null }, { model: " " }, { agent: null }]) {
      assert.equal((await s.post(path, body)).status, 400);
    }
    fake.switchSelection = async () => { throw new ConfigurationError("Modelo indisponível."); };
    assert.equal((await s.post(path, { agent: "build" })).status, 400);
    fake.switchSelection = async () => { throw new Error("indisponível"); };
    assert.equal((await s.post(path, { agent: "build" })).status, 502);
    assert.deepEqual(s.store.get(task.id), before);
    for (const status of ["completed", "cancelled"] as const) {
      s.store.update(task.id, { status });
      assert.equal((await s.post(path, { model })).status, 409);
    }
  } finally { await s.close(); }
});

test("POST /api/tasks aceita model/agent e rejeita formato invalido", async () => {
  const fake = new FakeAdapter();
  const s = await setup(fake);
  try {
    const response = await s.post("/api/tasks", {
      ...input(s.root), model: "zcode-proxy/glm-5.4", agent: "build",
      subagents: ["explore", "general", "explore"], maxParallelSubagents: 2,
      subagentModels: [{ agent: "explore", model: "zcode-proxy/glm-5.3-flash" }],
    });
    assert.equal(response.status, 201);
    const task = await response.json() as Task;
    assert.equal(task.model, "zcode-proxy/glm-5.4");
    assert.equal(task.agent, "build");
    assert.equal(s.store.get(task.id).model, "zcode-proxy/glm-5.4");
    assert.deepEqual(task.subagents, ["explore", "general"], "subagentes deduplicados");
    assert.equal(task.maxParallelSubagents, 2);
    assert.deepEqual(s.store.get(task.id).subagentModels, [{ agent: "explore", model: "zcode-proxy/glm-5.3-flash" }]);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), subagents: ["general"], subagentModels: [{ agent: "explore", model: "p/m" }] })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), subagents: ["general"], subagentModels: [{ agent: "general", model: "invalido" }] })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), model: "sem-provider" })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), agent: "com espaco" })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), subagents: ["com espaco"] })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), maxParallelSubagents: 99 })).status, 400);
    await s.scheduler.tick();
    assert.equal(fake.created[0]?.model, "zcode-proxy/glm-5.4");
    assert.equal(fake.created[0]?.agent, "build");
    const defaults = await s.post("/api/tasks", { ...input(s.root), model: "", agent: " " });
    assert.equal(defaults.status, 201);
    const defaultTask = await defaults.json() as Task;
    assert.equal(defaultTask.model, undefined);
    assert.equal(defaultTask.agent, undefined);
    assert.deepEqual(defaultTask.subagents, []);
    assert.equal(defaultTask.maxParallelSubagents, 3);
  } finally { await s.close(); }
});

test("API: perfil longo aceita tokens zero e ciclos proprios; retoma sessao pausada", async () => {
  const fake = new FakeAdapter();
  const continued: Task[] = [];
  const adapter: Adapter = fake;
  adapter.continue = async task => { continued.push(task); };
  const s = await setup(adapter);
  try {
    const response = await s.post("/api/tasks", {
      ...input(s.root), maxTokens: 0, maxCycles: 100, maxRuntimeMinutes: 1440,
    });
    assert.equal(response.status, 201);
    const task = await response.json() as Task;
    assert.equal(s.store.get(task.id).maxCycles, 100);
    assert.equal(s.store.get(task.id).maxTokens, 0);
    for (const patch of [{ maxTokens: -1 }, { maxTokens: 1 }, { maxCycles: -1 }, { maxCycles: 1001 }, { maxRuntimeMinutes: 1441 }]) {
      assert.equal((await s.post("/api/tasks", { ...input(s.root), ...patch })).status, 400);
    }
    assert.equal((await s.post(`/api/tasks/${task.id}/resume-long`, {})).status, 409);
    s.store.update(task.id, { status: "paused", sessionId: "ses_existing", dispatch: "sent", costUsd: 0.5 });
    fake.snapshot = { ...fake.snapshot, active: false, tokens: 1_060_699, costUsd: 0.5 };
    assert.equal((await s.post(`/api/tasks/${task.id}/resume-long`, { maxCostUsd: 999 })).status, 400);
    assert.equal((await s.post(`/api/tasks/${task.id}/resume-long`, {})).status, 200);
    assert.equal(continued.length, 1);
    assert.equal(continued[0].sessionId, "ses_existing");
    assert.equal(s.store.get(task.id).maxCostUsd, 2);
    assert.equal(s.store.get(task.id).costUsd, 0.5);
    const report = await (await fetch(`${s.base}/api/tasks/${task.id}/report`)).text();
    assert.match(report, /sem teto de tokens/);
  } finally { await s.close(); }
});

test("API: adiciona segundo .md dependente de tarefa concluida ou pendente", async () => {
  const s = await setup(new FakeAdapter());
  try {
    const first = await (await s.post("/api/tasks", input(s.root))).json() as Task;
    const body = {
      title: "Segunda instrução", workspace: s.root, dependsOnTaskId: first.id,
      instructionsMarkdown: "# Próxima fase\nImplementar os novos critérios.", instructionsFileName: "etapa-2.md",
    };
    const response = await s.post("/api/tasks", body);
    assert.equal(response.status, 201);
    const second = await response.json() as Task;
    assert.equal(second.dependsOnTaskId, first.id);
    assert.equal(s.store.get(second.id).instructionsFileName, "etapa-2.md");
    assert.equal(second.status, "pending");
    s.store.update(first.id, { status: "completed", result: "Resultado da primeira." });
    assert.equal((await s.post("/api/tasks", body)).status, 201);
    assert.equal((await s.post("/api/tasks", { ...body, dependsOnTaskId: "inexistente" })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...body, dependsOnTaskId: "00000000-0000-4000-8000-000000000001" })).status, 404);
    s.store.update(first.id, { status: "cancelled" });
    assert.equal((await s.post("/api/tasks", body)).status, 400);
    s.store.update(first.id, { status: "completed", mode: "demo" });
    assert.equal((await s.post("/api/tasks", body)).status, 400);
  } finally { await s.close(); }
});

test("API: zero ilimitado e edicao de limites ativos sem reiniciar nem apagar consumo", async () => {
  const s = await setup(new FakeAdapter());
  const zeros = { maxTokens: 0, maxCostUsd: 0, maxRuntimeMinutes: 0, idleTimeoutMinutes: 0, maxAttempts: 0, maxCycles: 0 };
  try {
    const created = await s.post("/api/tasks", { ...input(s.root), ...zeros });
    assert.equal(created.status, 201);
    const task = await created.json() as Task;
    await s.scheduler.tick();
    const before = s.store.update(task.id, { tokens: 400, costUsd: 0.2 });
    const route = `/api/tasks/${task.id}/limits`;
    assert.equal((await s.post(route, { maxCostUsd: 5, maxRuntimeMinutes: 480 })).status, 200);
    assert.equal(s.store.get(task.id).sessionId, before.sessionId);
    assert.equal(s.store.get(task.id).startedAt, before.startedAt);
    assert.equal(s.store.get(task.id).costUsd, 0.2);
    assert.equal((await s.post(route, zeros)).status, 200);
    for (const body of [{}, { maxTokens: -1 }, { maxCostUsd: -1 }, { status: "completed" }]) {
      assert.equal((await s.post(route, body)).status, 400);
    }
    const report = await (await fetch(`${s.base}/api/tasks/${task.id}/report`)).text();
    assert.match(report, /tempo ilimitado/);
    assert.match(report, /custo ilimitado/);
    s.store.update(task.id, { status: "completed" });
    assert.equal((await s.post(route, zeros)).status, 409);
  } finally { await s.close(); }
});

test("API: instrucoes .md sao anexadas na tarefa atual sem criar outra tarefa", async () => {
  const fake = new FakeAdapter();
  const adapter: Adapter = fake;
  adapter.continue = async () => {};
  const s = await setup(adapter);
  try {
    const task = await (await s.post("/api/tasks", input(s.root))).json() as Task;
    s.store.update(task.id, { status: "running", sessionId: "ses_original", dispatch: "sent" });
    const path = `/api/tasks/${task.id}/instructions`;
    const response = await s.post(path, { text: "# Segunda etapa\nNovas instruções para a mesma tarefa.", fileName: "segunda.md" });
    assert.equal(response.status, 201);
    const item = await response.json() as { id: string };
    assert.equal(s.store.list().length, 1);
    assert.equal(s.store.get(task.id).sessionId, "ses_original");
    assert.equal(s.store.get(task.id).status, "running");
    assert.equal(s.store.get(task.id).instructionsQueue?.[0].status, "pending");
    assert.equal((await s.post(path, { text: "curto" })).status, 400);
    assert.equal((await s.post(path, { text: "Instruções suficientemente longas.", fileName: "../segunda.md" })).status, 400);
    assert.equal((await s.post(path, { text: "Instruções suficientemente longas.", fileName: "segunda.exe" })).status, 400);
    assert.equal((await s.post(path, { text: "Instruções suficientemente longas.", workspace: "outro" })).status, 400);
    const report = await (await fetch(`${s.base}/api/tasks/${task.id}/report`)).text();
    assert.match(report, /segunda.md/);
    assert.match(report, /Novas instruções/);
    assert.equal((await s.post(`${path}/${item.id}/cancel`, {})).status, 200);
    assert.equal(s.store.get(task.id).instructionsQueue?.[0].status, "cancelled");
    s.store.update(task.id, { status: "completed" });
    assert.equal((await s.post(path, { text: "Mais instruções depois de tudo concluído." })).status, 201);
    assert.equal(s.store.get(task.id).instructionsReady, true);
    assert.equal(s.store.list().length, 1);
    s.store.update(task.id, { status: "cancelled" });
    assert.equal((await s.post(path, { text: "Não executar em tarefa cancelada." })).status, 409);
  } finally { await s.close(); }
});

test("POST /api/tasks aceita instrucoes via .md sem objetivo e rejeita arquivo invalido", async () => {
  const s = await setup(new FakeAdapter());
  try {
    const markdown = "# Corrigir o login quebrado\n\n- Reproduzir o erro\n- Corrigir e rodar os testes";
    const response = await s.post("/api/tasks", {
      title: "Via markdown", objective: "", workspace: s.root,
      instructionsMarkdown: markdown, instructionsFileName: "instrucoes.md",
    });
    assert.equal(response.status, 201);
    const task = await response.json() as Task;
    assert.equal(task.instructionsMarkdown, markdown);
    assert.equal(task.instructionsFileName, "instrucoes.md");
    assert.equal(task.objective, "Corrigir o login quebrado", "objetivo vem do titulo do .md");
    assert.equal(s.store.get(task.id).instructionsMarkdown, markdown);
    const report = await (await fetch(`${s.base}/api/tasks/${task.id}/report`)).text();
    assert.match(report, /Instruções \(\.md: instrucoes\.md\)/);
    assert.match(report, /Reproduzir o erro/);
    assert.equal((await s.post("/api/tasks", { title: "Sem nada", objective: "", workspace: s.root })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), instructionsMarkdown: markdown, instructionsFileName: "notas.txt" })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), instructionsMarkdown: "", instructionsFileName: "vazio.md" })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), instructionsMarkdown: markdown, instructionsFileName: "pasta/instrucoes.md" })).status, 400);
  } finally { await s.close(); }
});

test("API aceita markdown grande na tarefa e nas instrucoes adicionais sem truncar", async () => {
  const fake = new FakeAdapter();
  const adapter: Adapter = fake;
  adapter.continue = async () => {};
  const s = await setup(fake);
  try {
    const markdown = "# Instruções longas\n" + "á".repeat(300_000) + "\nFIM";
    const response = await s.post("/api/tasks", {
      title: "Arquivo grande", objective: "", workspace: s.root,
      instructionsMarkdown: markdown, instructionsFileName: "grande.md",
    });
    assert.equal(response.status, 201);
    const task = await response.json() as Task;
    assert.equal(s.store.get(task.id).instructionsMarkdown, markdown);
    const additional = "# Mais instruções\n" + "x".repeat(10 * 1024 * 1024) + "\nFIM";
    const appended = await s.post(`/api/tasks/${task.id}/instructions`, { text: additional, fileName: "mais.md" });
    assert.equal(appended.status, 201);
    assert.equal(s.store.get(task.id).instructionsQueue?.[0].text, additional);
  } finally { await s.close(); }
});

test("POST /api/tasks aceita exportacao de sessao do OpenCode sem objetivo", async () => {
  const s = await setup(new FakeAdapter());
  try {
    const sessionExportJson = JSON.stringify({
      info: { id: "ses_42", title: "Refatorar fila" },
      messages: [
        { info: { role: "user" }, parts: [{ type: "text", text: "Refatore a fila de tarefas" }] },
        { info: { role: "assistant" }, parts: [{ type: "text", text: "Fila refatorada, falta o teste." }] },
      ],
    });
    const response = await s.post("/api/tasks", {
      title: "Continuar sessao", objective: "", workspace: s.root,
      sessionExportJson, sessionExportFileName: "sessao.json",
    });
    assert.equal(response.status, 201);
    const task = await response.json() as Task & Record<string, unknown>;
    assert.equal(task.objective, "Continuar a sessão exportada do OpenCode: Refatorar fila");
    assert.equal(task.sessionExportFileName, "sessao.json");
    assert.equal(task.sessionExportTitle, "Refatorar fila");
    assert.match(task.sessionContext ?? "", /Fila refatorada/);
    assert.equal(task.sessionExportJson, undefined, "exportacao bruta nao e persistida");
    const report = await (await fetch(`${s.base}/api/tasks/${task.id}/report`)).text();
    assert.match(report, /Sessão anterior exportada do OpenCode \(sessao\.json\)/);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), sessionExportJson: "{quebrado", sessionExportFileName: "sessao.json" })).status, 400);
    for (const sessionExportFileName of ["sessao", "sessao.txt"]) {
      const imported = await s.post("/api/tasks", { ...input(s.root), sessionExportJson, sessionExportFileName });
      assert.equal(imported.status, 201, "conteudo JSON define o formato, nao a extensao");
      assert.equal((await imported.json() as Task).sessionExportFileName, sessionExportFileName);
    }
    assert.equal((await s.post("/api/tasks", { ...input(s.root), sessionExportJson, sessionExportFileName: "../sessao" })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), sessionExportJson: "texto qualquer", sessionExportFileName: "sessao" })).status, 400);
    assert.equal((await s.post("/api/tasks", { ...input(s.root), sessionExportJson: JSON.stringify({ messages: [] }), sessionExportFileName: "sessao.json" })).status, 400);
  } finally { await s.close(); }
});

test("importa exportacao sem extensao acima de 38,7 MB e persiste somente contexto limitado", async () => {
  const s = await setup(new FakeAdapter());
  try {
    const sessionExportJson = JSON.stringify({
      info: { title: "Sessao grande" },
      messages: [
        { role: "user", text: "Continuar o trabalho de importacao." },
        { role: "assistant", parts: [
          { type: "text", text: "Historico publico " + "a".repeat(110_000) + " FIM_PUBLICO" },
          // Quotes also exercise the extra escaping in the HTTP JSON envelope.
          { type: "tool", tool: "read", state: { status: "completed", output: '"'.repeat(20 * 1024 * 1024) } },
        ] },
      ],
    });
    assert.ok(Buffer.byteLength(sessionExportJson) > 38.7 * 1024 * 1024);
    const response = await s.post("/api/tasks", {
      ...input(s.root), sessionExportFileName: "sessao", sessionExportJson,
    });
    assert.equal(response.status, 201);
    const task = await response.json() as Task;
    assert.equal(task.sessionExportFileName, "sessao");
    assert.ok((task.sessionContext?.length ?? 0) <= 100_000);
    assert.match(task.sessionContext ?? "", /FIM_PUBLICO/);
    assert.match(task.sessionContext ?? "", /meio da sessão omitido/);
    const stored = s.store.get(task.id);
    assert.equal(stored.sessionContext, task.sessionContext);
    assert.ok(JSON.stringify(stored).length < 110_000);
    assert.equal("sessionExportJson" in stored, false);
  } finally { await s.close(); }
});

test("allowAnyWorkspace: rota aceita projeto fora da raiz e expõe o flag no snapshot", async () => {
  const fake = new FakeAdapter();
  const s = await setup(fake, "opencode", true);
  let outside = "";
  try {
    outside = await mkdtemp(join(tmpdir(), "autopilot-outside-route-"));
    const response = await s.post("/api/tasks", { ...input(s.root), workspace: outside });
    assert.equal(response.status, 201);
    const state = await (await fetch(`${s.base}/api/state`)).json() as { allowAnyWorkspace: boolean };
    assert.equal(state.allowAnyWorkspace, true);
  } finally {
    await s.close();
    await rm(outside, { recursive: true, force: true });
  }
});

test("GET options/session e POST permission com auditoria sem recursos", async () => {
  const fake = new FakeAdapter();
  const s = await setup(fake);
  try {
    const options = await (await fetch(`${s.base}/api/opencode/options`)).json() as OpenCodeOptions;
    assert.deepEqual(options, {
      models: [{ id: "zcode-proxy/glm-5.4", name: "GLM 5.4", provider: "zcode-proxy" },
        { id: "zcode-proxy/glm-5.3-flash", name: "GLM 5.3 Flash", provider: "zcode-proxy" }],
      agents: [{ id: "build", name: "Build", description: "Principal" }],
      subagents: [{ id: "explore", name: "Explore", description: "Exploração" }, { id: "general", name: "General" }],
      defaultModel: "zcode-proxy/glm-5.4",
    });
    const task = await (await s.post("/api/tasks", input(s.root))).json() as Task;
    s.store.update(task.id, { status: "running", sessionId: "ses_task", promptId: "msg_task" });
    const detail = await (await fetch(`${s.base}/api/tasks/${task.id}/session`)).json() as TaskSessionDetail;
    assert.equal(detail.messages[0]?.text, "texto publico");
    assert.equal(detail.permissions[0]?.id, "per_1");
    assert.equal(detail.diffs[0]?.file, "a.ts");
    assert.equal(detail.awaitingForms, true);
    assert.equal((await fetch(`${s.base}/api/tasks/inexistente/session`)).status, 404);
    assert.equal((await s.post(`/api/tasks/${task.id}/permissions/per_1`, { reply: "always" })).status, 400);
    assert.equal((await s.post(`/api/tasks/${task.id}/permissions/per_outra`, { reply: "once" })).status, 404);
    assert.equal(fake.replies.length, 0);
    assert.equal((await s.post(`/api/tasks/${task.id}/permissions/per_1`, { reply: "once" })).status, 200);
    assert.deepEqual(fake.replies, [{ sessionId: "ses_task", requestID: "per_1", reply: "once" }]);
    const audit = s.store.events().map(event => event.message).join("\n");
    assert.match(audit, /Permissão aprovada uma vez pelo usuário \(bash\)/);
    assert.doesNotMatch(audit, /npm test/);
    assert.equal((await s.post(`/api/tasks/${task.id}/permissions/per_1`, { reply: "reject" })).status, 200);
    assert.match(s.store.events().map(event => event.message).join("\n"), /Permissão rejeitada pelo usuário/);
  } finally { await s.close(); }
});
test("demo: options e session vazios, permission recusada", async () => {
  const s = await setup(new DemoAdapter(), "demo");
  try {
    assert.deepEqual(await (await fetch(`${s.base}/api/opencode/options`)).json(),
      { models: [], agents: [], subagents: [], defaultModel: null });
    const task = await (await s.post("/api/tasks", input(s.root))).json() as Task;
    assert.deepEqual(await (await fetch(`${s.base}/api/tasks/${task.id}/session`)).json(),
      { messages: [], permissions: [], diffs: [], awaitingForms: false });
    assert.equal((await s.post(`/api/tasks/${task.id}/permissions/per_1`, { reply: "once" })).status, 409);
  } finally { await s.close(); }
});

test("scheduler salva parcial a cada snapshot e erro sanitizado na falha", async () => {
  const fake = new FakeAdapter();
  const s = await setup(fake);
  try {
    const task = await (await s.post("/api/tasks", { ...input(s.root), autonomy: "supervised" })).json() as Task;
    await s.scheduler.tick();
    fake.snapshot = { ...fake.snapshot, result: "parcial publico", activityKey: "a2" };
    await s.scheduler.tick();
    assert.equal(s.store.get(task.id).status, "running");
    assert.equal(s.store.get(task.id).result, "parcial publico");
    fake.snapshot = { ...fake.snapshot, result: "", activityKey: "a3" };
    await s.scheduler.tick();
    assert.equal(s.store.get(task.id).result, "parcial publico");
    fake.snapshot = {
      ...fake.snapshot, active: false, outcome: "failed", result: "",
      error: "ProviderError: quota excedida", activityKey: "a4",
    };
    await s.scheduler.tick();
    const failed = s.store.get(task.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.result, "parcial publico");
    assert.match(failed.reason, /Sessão encerrada: failed\. ProviderError: quota excedida/);
  } finally { await s.close(); }
});
