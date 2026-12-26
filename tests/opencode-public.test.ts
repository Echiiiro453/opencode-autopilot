import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentInfo, ModelInfo, PermissionRequest, SessionMessageInfo } from "@opencode/client";
import {
  isChatModel,
  isSelectableAgent,
  isSubagentAgent,
  parseModelRef,
  permissionBelongsTo,
  projectAgent,
  projectModel,
  publicMessages,
  publicResult,
  resolveTaskModel,
  sanitizeSessionError,
} from "../server/opencode-public";

const model = (patch: Partial<ModelInfo> = {}): ModelInfo => ({
  id: "glm-5.4",
  modelID: "glm-5.4",
  providerID: "zcode-proxy",
  type: "chat",
  name: "GLM 5.4",
  settings: { apiKey: "sk-super-secret-value" },
  headers: { authorization: "Bearer super-secret" },
  capabilities: {},
  variants: [],
  time: { released: 0 },
  cost: [],
  status: "active",
  enabled: true,
  limit: { context: 1000, output: 100 },
  ...patch,
} as ModelInfo);

test("projectModel: projecao estrita id/name/provider, sem settings nem headers", () => {
  const projected = projectModel(model());
  assert.deepEqual(projected, { id: "zcode-proxy/glm-5.4", name: "GLM 5.4", provider: "zcode-proxy" });
  assert.doesNotMatch(JSON.stringify(projected), /secret|apiKey|authorization/i);
  // modelID already prefixed must not duplicate the provider.
  assert.equal(projectModel(model({ modelID: "zcode-proxy/glm-5.4" })).id, "zcode-proxy/glm-5.4");
});

test("isChatModel: somente chat habilitado", () => {
  assert.equal(isChatModel(model()), true);
  assert.equal(isChatModel(model({ type: undefined })), true);
  assert.equal(isChatModel(model({ type: "image" })), false);
  assert.equal(isChatModel(model({ type: "embedding" })), false);
  assert.equal(isChatModel(model({ enabled: false })), false);
});

const agent = (patch: Partial<AgentInfo> = {}): AgentInfo => ({
  id: "build",
  name: "Build",
  description: "Agente principal",
  mode: "primary",
  hidden: false,
  request: {},
  system: "prompt interno que nao deve vazar",
  permissions: [],
  ...patch,
} as AgentInfo);

test("agentes: somente primary/all nao hidden, projecao sem system", () => {
  assert.equal(isSelectableAgent(agent()), true);
  assert.equal(isSelectableAgent(agent({ mode: "all" })), true);
  assert.equal(isSelectableAgent(agent({ mode: "subagent" })), false);
  assert.equal(isSelectableAgent(agent({ hidden: true })), false);
  assert.equal(isSubagentAgent(agent({ mode: "subagent" })), true);
  assert.equal(isSubagentAgent(agent({ mode: "all" })), true);
  assert.equal(isSubagentAgent(agent()), false, "primary nao e subagente");
  assert.equal(isSubagentAgent(agent({ mode: "subagent", hidden: true })), false);
  const projected = projectAgent(agent());
  assert.deepEqual(projected, { id: "build", name: "Build", description: "Agente principal" });
  assert.doesNotMatch(JSON.stringify(projected), /prompt interno/);
  assert.deepEqual(projectAgent(agent({ description: undefined })), { id: "build", name: "Build" });
});

test("selecao de modelo: task vence env, env e fallback, formato validado", () => {
  assert.equal(resolveTaskModel({ model: "a/b" }, "c/d"), "a/b");
  assert.equal(resolveTaskModel({}, "zcode-proxy/glm-5.4"), "zcode-proxy/glm-5.4");
  const previous = process.env.OPENCODE_MODEL;
  try {
    process.env.OPENCODE_MODEL = "zcode-proxy/glm-5.4";
    assert.equal(resolveTaskModel({}), "zcode-proxy/glm-5.4");
    assert.equal(resolveTaskModel({ model: "a/b" }), "a/b");
    delete process.env.OPENCODE_MODEL;
    assert.equal(resolveTaskModel({}), undefined);
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_MODEL;
    else process.env.OPENCODE_MODEL = previous;
  }
  assert.deepEqual(parseModelRef("zcode-proxy/glm-5.4"), { providerID: "zcode-proxy", id: "glm-5.4" });
  assert.deepEqual(parseModelRef("p/a/b"), { providerID: "p", id: "a/b" });
  assert.equal(parseModelRef("sem-barra"), undefined);
  assert.equal(parseModelRef("/modelo"), undefined);
  assert.equal(parseModelRef("provider/"), undefined);
  assert.equal(parseModelRef("provider/com espaco"), undefined);
});

const messages = [
  {
    id: "msg_3", type: "assistant", time: { created: 300 }, agent: "build",
    model: { id: "glm-5.4", providerID: "zcode-proxy" },
    content: [
      { type: "reasoning", text: "raciocinio secreto" },
      { type: "text", text: "resposta publica" },
    ],
  },
  { id: "msg_2", type: "system", time: { created: 200 }, text: "sistema interno" },
  { id: "msg_1", type: "user", time: { created: 100 }, text: "objetivo do usuario" },
  {
    id: "msg_4", type: "assistant", time: { created: 400 }, agent: "build",
    model: { id: "glm-5.4", providerID: "zcode-proxy" },
    content: [{ type: "reasoning", text: "so reasoning" }],
  },
] as unknown as SessionMessageInfo[];

test("publicMessages: somente texto publico, sem reasoning/system, em ordem", () => {
  const views = publicMessages(messages);
  assert.deepEqual(views, [
    { id: "msg_1", role: "user", text: "objetivo do usuario", createdAt: 100 },
    { id: "msg_3", role: "assistant", text: "resposta publica", createdAt: 300 },
  ]);
  assert.doesNotMatch(JSON.stringify(views), /raciocinio|sistema interno/);
});

test("publicResult: parcial cumulativo somente de texto publico", () => {
  assert.equal(publicResult(messages), "resposta publica");
});

test("sanitizeSessionError: redige credenciais e nunca inclui o corpo da resposta", () => {
  const text = sanitizeSessionError({
    type: "ProviderError",
    message: "falha apiKey=sk-abcdefgh12345678 Bearer tokensecreto em https://user:pass@example.com/x",
    response: { body: "corpo com segredo" },
  });
  assert.match(text ?? "", /^ProviderError: falha/);
  assert.doesNotMatch(text ?? "", /sk-abcdefgh|tokensecreto|user:pass|corpo com segredo/);
  assert.equal(sanitizeSessionError(undefined), undefined);
  const headers = sanitizeSessionError({
    type: "ProviderError",
    message: 'Authorization: Bearer token-privado; {"apiKey":"chave-privada","password":"senha privada"}',
  });
  assert.doesNotMatch(headers ?? "", /token-privado|chave-privada|senha privada/);
});

test("permissionBelongsTo: exige id e sessao da tarefa", () => {
  const permission = { id: "per_1", sessionID: "ses_a", action: "bash", resources: ["ls"] } as PermissionRequest;
  assert.equal(permissionBelongsTo(permission, "ses_a", "per_1"), true);
  assert.equal(permissionBelongsTo(permission, "ses_b", "per_1"), false);
  assert.equal(permissionBelongsTo(permission, "ses_a", "per_2"), false);
});
