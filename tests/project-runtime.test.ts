import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, linkSync, appendFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { DemoAdapter } from "../server/adapter";
import { createApp } from "../server/app";
import { Scheduler } from "../server/scheduler";
import { Store, type NewTask } from "../server/store";
import { normalizeRuntime, runtimeRevision } from "../server/runtime-policy";
import { verifierEvidence, buildVerifierPrompt } from "../server/verifier";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectRuntimeFields, RuntimePolicySummary } from "../src/runtime-policy-ui";

const file = "turns_journal.jsonl";
const names = ["cookies-muse.txt", "metrics_history.jsonl", file];
const input = (workspace: string): NewTask => ({
  title: "Teste", objective: "Validar os registros do projeto", workspace, priority: 0,
  maxAttempts: 1, maxRuntimeMinutes: 15, idleTimeoutMinutes: 5, maxTokens: 1000, maxCostUsd: 1, validationCommand: "",
});
function fixture(t: TestContext, beforeRemove?: () => void) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "runtime-project-")));
  t.after(() => {
    beforeRemove?.();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const root = join(dir, "Projeto Padrão");
  mkdirSync(root);
  writeFileSync(join(root, file), "first");
  return { dir, root };
}
test("v2 aceita nomes explícitos existentes e mantém o resto estrito", t => {
  const { root } = fixture(t);
  const log = join(root, "next.log");
  writeFileSync(log, "a");
  const policy = normalizeRuntime(root, names, [], true);
  const initial = runtimeRevision(root, policy);
  const strict = normalizeRuntime(root, names, [file], true);
  const before = runtimeRevision(root, strict);
  appendFileSync(join(root, file), "b");
  assert.equal(runtimeRevision(root, policy).hash, initial.hash);
  assert.notEqual(runtimeRevision(root, strict).hash, before.hash);
  appendFileSync(log, "c");
  assert.notEqual(runtimeRevision(root, policy).hash, initial.hash);
  const more = normalizeRuntime(root, [...names, "next.log"], [], true);
  const saved = runtimeRevision(root, more);
  appendFileSync(log, "d");
  assert.equal(runtimeRevision(root, more).hash, saved.hash);
  rmSync(log);
  assert.notEqual(runtimeRevision(root, more).hash, saved.hash);
});
test("somente arquivos locais regulares e permitidos", t => {
  const { root } = fixture(t);
  for (const name of ["test.py", "a.log.cmd", "a.json", "key.pem", ".env", "aux.log", "file.log:extra",
      "git*.log", "docs/x.log", "a&b.log", "../app.log", "a.log\n", "sessions.jsonl", "missing.log", "C:\\x.log"]) {
    assert.throws(() => normalizeRuntime(root, [name], [], true), name);
  }
  linkSync(join(root, file), join(root, "copy.log"));
  assert.throws(() => normalizeRuntime(root, [file], [], true), /hard link/);
});
test("subir no índice do Git após a seleção interrompe a tolerância", t => {
  const { root } = fixture(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-q");
  const policy = normalizeRuntime(root, [file], [], true);
  git("add", "--", file);
  assert.throws(() => runtimeRevision(root, policy), /rastreado/);
});
test("ADS NTFS num log personalizado recusa a captura", t => {
  if (process.platform !== "win32") { t.skip("requer NTFS/Windows"); return; }
  const { root } = fixture(t);
  const target = join(root, file);
  try { writeFileSync(target + ":autopilot-test", "conteúdo sintético"); }
  catch { t.skip("volume temporário sem suporte a ADS"); return; }
  assert.throws(() => normalizeRuntime(root, [file], [], true), /ADS/);
});
test("diferenças operacionais não entram no prompt e alterações mistas bloqueiam", () => {
  const base = { objective: "obj", instructions: "", result: "", validationCommand: "", validationOutput: "",
    diffsTruncated: false, revision: "a".repeat(64), projectPaths: [file], operationalPaths: [file],
    diffs: [{ file, patch: "+MARCADOR_PRIVADO" }] };
  assert.equal(verifierEvidence(base).counts.waived, 1);
  assert.doesNotMatch(buildVerifierPrompt(base), /MARCADOR_PRIVADO/);
  const mixed = { ...base, diffs: [{ file, patch: "+MARCADOR_PRIVADO\n--- a/src/app.ts\n+++ b/src/app.ts\n+oculto" }] };
  assert.ok(verifierEvidence(mixed).counts.pending > 0);
  assert.ok(verifierEvidence({ ...base, operationalPaths: [] }).counts.pending > 0);
});
test("editor e resumo mostram o escopo do projeto", t => {
  const { root } = fixture(t);
  const view = renderToStaticMarkup(createElement(ProjectRuntimeFields, {
    scope: "task", paths: [], disabled: false, onScope() {}, onAdd() {},
  }));
  assert.match(view, /Adicionar/);
  assert.match(view, /novas tarefas do projeto/);
  const policy = normalizeRuntime(root, names, [], true);
  assert.ok(renderToStaticMarkup(createElement(RuntimePolicySummary, { policy })).includes(file));
});
test("API local exige prévia, persiste por pasta e permite esquecer o padrão", async t => {
  let close: (() => void) | undefined;
  const { root, dir } = fixture(t, () => close?.());
  const db = join(dir, "fixture.sqlite");
  const store = new Store(db);
  const scheduler = new Scheduler(store, new DemoAdapter(), "opencode", dir);
  const app = createApp(store, scheduler).listen(0, "127.0.0.1");
  close = () => { app.closeAllConnections(); app.close(); store.close(); };
  await once(app, "listening");
  const addr = app.address();
  assert.ok(addr && typeof addr !== "string");
  const task = store.create(input(root), "opencode");
  store.update(task.id, { status: "paused", dispatch: "sent", attempt: 1, sessionId: "ses_test", validationOutput: "ok" });
  const current = () => store.get(task.id);
  const post = (path: string, body: unknown) => fetch("http://127.0.0.1:" + addr.port + "/api/tasks" + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const path = "/" + task.id + "/runtime-policy";
  const ask = { scope: "remember", attempt: 1, generation: current().generation, paths: names, critical: [], confirm: false };
  const preview = await (await post(path, ask)).json() as {previewId: string};
  assert.equal(preview.previewId.length, 32);
  assert.equal(current().runtimePolicy, null);
  assert.equal((await post(path, { ...ask, confirm: true })).status, 400);
  assert.equal((await post(path, { ...ask, confirm: true, previewId: "0".repeat(32) })).status, 409);
  const save = { ...ask, confirm: true, previewId: preview.previewId };
  assert.equal((await post(path, save)).status, 200);
  assert.equal((await post(path, save)).status, 409);
  assert.deepEqual(current().runtimePolicy?.paths, names);
  assert.equal(current().validationOutput, "");
  const result = await post("", { title: "Teste de perfil", objective: "Conferir padrão persistido", workspace: root });
  assert.equal(result.status, 201);
  assert.deepEqual((await result.json() as typeof task).runtimePolicy?.paths, names);
  const reopened = new Store(db);
  try {
    const next = new Scheduler(reopened, new DemoAdapter(), "opencode", dir);
    assert.deepEqual(next.createWithRuntime(input(root)).runtimePolicy?.paths, names);
    assert.equal(next.createWithRuntime(input(dir)).runtimePolicy, null);
  } finally { reopened.close(); }
  const forget = { ...ask, generation: current().generation, scope: "forget" };
  const plan = await (await post(path, forget)).json() as {previewId: string};
  assert.equal((await post(path, { ...forget, confirm: true, previewId: plan.previewId })).status, 200);
  assert.equal(scheduler.createWithRuntime(input(root)).runtimePolicy, null);
  assert.deepEqual(current().runtimePolicy?.paths, names);
});
