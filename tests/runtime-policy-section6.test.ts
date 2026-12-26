import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "node:test";
import { DemoAdapter } from "../server/adapter";
import { createApp } from "../server/app";
import { Scheduler } from "../server/scheduler";
import { Store, type NewTask } from "../server/store";
import {
  ComparisonsView, RuntimePolicyFields, RuntimePolicySummary, RuntimePreviewSummary,
} from "../src/runtime-policy-ui";
import type { DiffView, TaskSessionDetail } from "../shared/types";

const policy = {
  version: 1 as const, profile: "muse-gateway" as const, root: "C:/projeto",
  paths: ["cookies-muse.txt", "metrics_history.jsonl"], critical: ["cookies-muse.txt"],
};

test("interface: somente checkboxes dos dois literais, sem campo livre", () => {
  const html = renderToStaticMarkup(createElement(RuntimePolicyFields, {
    paths: ["cookies-muse.txt"], critical: [], onChange: () => undefined,
  }));
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 4);
  assert.doesNotMatch(html, /<textarea|<input[^>]+type="text"/);
  assert.match(html, /cookies-muse\.txt/);
  assert.match(html, /metrics_history\.jsonl/);
  assert.doesNotMatch(html, /\.gitignore|runtime\//);
});

test("interface: resumo mostra os literais do perfil e a precedência do arquivo crítico", () => {
  const summary = renderToStaticMarkup(createElement(RuntimePolicySummary, { policy }));
  assert.match(summary, /Muse Gateway.*Tolerados: metrics_history\.jsonl.*Críticos: cookies-muse\.txt/);

  const preview = renderToStaticMarkup(createElement(RuntimePreviewSummary, { policy, changed: true }));
  assert.match(preview, /prova atual será invalidada/);

  const comparisons = renderToStaticMarkup(createElement(ComparisonsView, {
    comparisons: ["A→B: cookies-muse.txt mudou (metadados)", "B→C: sem mudança"],
  }));
  assert.match(comparisons, /Comparações/);
  assert.match(comparisons, /arquivo sensível omitido/);
  assert.match(comparisons, /B→C: sem mudança/);
  assert.doesNotMatch(comparisons, /cookies-muse|metrics_history/);
});

function newTask(workspace: string): NewTask {
  return {
    title: "Tarefa seção 6", objective: "Objetivo suficientemente longo para o teste.",
    workspace, priority: 3, maxAttempts: 2, maxRuntimeMinutes: 30,
    idleTimeoutMinutes: 10, maxTokens: 100_000, maxCostUsd: 2, validationCommand: "npm test",
  };
}

class SessionAdapter extends DemoAdapter {
  diffs: DiffView[] = [];
  override async sessionDetail(): Promise<TaskSessionDetail> {
    return { messages: [], permissions: [], diffs: this.diffs, awaitingForms: false };
  }
}

test("API seção 6: enum fechado, prévia/aplicação, state privado e session preservada", async t => {
  const root = await mkdtemp(join(tmpdir(), "autopilot-runtime-section6-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const workspace = join(root, "proj");
  await mkdir(workspace);
  await writeFile(join(workspace, "cookies-muse.txt"), "segredo");
  await writeFile(join(workspace, "metrics_history.jsonl"), "{}\n");

  const store = new Store(":memory:");
  const adapter = new SessionAdapter();
  const scheduler = new Scheduler(store, adapter, "opencode", root);
  const server = createApp(store, scheduler).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown) => fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  const createdWithPolicy = await post("/api/tasks", {
    title: "Criação inválida", objective: "Objetivo suficientemente longo para o teste.",
    workspace: "proj", runtimePolicy: policy,
  });
  assert.equal(createdWithPolicy.status, 400, "criação não aceita runtimePolicy");

  const task = store.create(newTask("proj"), "opencode");
  store.update(task.id, {
    status: "paused", dispatch: "sent", attempt: 1, sessionId: "ses_section6",
    validationOutput: "prova anterior",
    lastValidation: {
      version: 1, id: "validation-1", attempt: 1, generation: 0,
      startedAt: 1, finishedAt: 2, command: "npm test", commandHash: "hash",
      deliveryHash: "delivery", policy: "workspace-revision/v2", exitCode: 0,
      interrupted: false, divergedDuring: false,
      observationsB: { "cookies-muse.txt": "metadata-privado" },
    },
  });

  const stateText = await (await fetch(base + "/api/state")).text();
  assert.doesNotMatch(stateText, /observationsB|metadata-privado/);

  const current = () => store.get(task.id);
  const payload = (patch: Record<string, unknown> = {}) => ({
    attempt: current().attempt, generation: current().generation ?? 0,
    paths: ["cookies-muse.txt", "metrics_history.jsonl"], critical: ["cookies-muse.txt"],
    confirm: false, ...patch,
  });
  const route = `/api/tasks/${task.id}/runtime-policy`;

  for (const invalid of [
    payload({ paths: [".gitignore"] }),
    payload({ paths: ["runtime/cookies-muse.txt"] }),
    payload({ paths: ["cookies-muse.txt", "cookies-muse.txt"] }),
    payload({ paths: [], critical: ["cookies-muse.txt"] }),
    payload({ livre: "cookies-muse.txt" }),
  ]) assert.equal((await post(route, invalid)).status, 400);

  const pending = store.create(newTask("proj"), "opencode");
  const notPaused = await post(`/api/tasks/${pending.id}/runtime-policy`, {
    attempt: 0, generation: 0, paths: ["cookies-muse.txt"], critical: [], confirm: false,
  });
  assert.equal(notPaused.status, 409);

  const beforePreview = current();
  const previewResponse = await post(route, payload());
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json() as { policy: typeof policy; changed: boolean };
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.policy.paths, ["cookies-muse.txt", "metrics_history.jsonl"]);
  assert.equal(current().runtimePolicy, null, "prévia não escreve");
  assert.equal(current().generation, beforePreview.generation);

  const appliedResponse = await post(route, payload({ confirm: true }));
  assert.equal(appliedResponse.status, 200);
  assert.equal((await appliedResponse.json() as { changed: boolean }).changed, true);
  assert.deepEqual(current().runtimePolicy?.paths, ["cookies-muse.txt", "metrics_history.jsonl"]);
  assert.equal(current().validationOutput, "");
  assert.equal(current().lastValidation, undefined);

  adapter.diffs = [{
    file: "src/index.ts", patch: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new\n",
    additions: 1, deletions: 1, status: "modified",
  }];
  const cleanSession = await (await fetch(`${base}/api/tasks/${task.id}/session`)).json() as Record<string, unknown>;
  assert.equal(Object.hasOwn(cleanSession, "diffsTruncated"), false, "propriedade ausente é preservada");

  adapter.diffs = [...adapter.diffs, {
    file: "cookies-muse.txt", patch: "diff --git a/cookies-muse.txt b/cookies-muse.txt\n--- a/cookies-muse.txt\n+++ b/cookies-muse.txt\n@@ -1 +1 @@\n-segredo\n+outro\n",
    additions: 1, deletions: 1, status: "modified",
  }];
  const filteredSessionText = await (await fetch(`${base}/api/tasks/${task.id}/session`)).text();
  const filteredSession = JSON.parse(filteredSessionText) as { diffs: DiffView[]; diffsTruncated?: boolean };
  assert.equal(filteredSession.diffsTruncated, true);
  assert.deepEqual(filteredSession.diffs.map(diff => diff.file), ["src/index.ts"]);
  assert.doesNotMatch(filteredSessionText, /cookies-muse|segredo/);

  const report = await (await fetch(`${base}/api/tasks/${task.id}/report`)).text();
  assert.match(report, /Arquivos de execução: perfil muse-gateway v1/);
  assert.doesNotMatch(report, /cookies-muse\.txt|metrics_history\.jsonl|observationsB|metadata-privado/);

  const disabledResponse = await post(route, payload({ paths: [], critical: [], confirm: true }));
  assert.equal(disabledResponse.status, 200);
  assert.deepEqual(await disabledResponse.json(), { policy: null, changed: true });
  assert.equal(current().runtimePolicy, null);
});
