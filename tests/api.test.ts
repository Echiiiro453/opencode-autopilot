import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createApp } from "../server/app";
import { Store } from "../server/store";
import { Scheduler } from "../server/scheduler";
import { DemoAdapter } from "../server/adapter";

test("API: valida entrada, restringe workspace, publica SSE e exporta resultado", async () => {
  const root = await mkdtemp(join(tmpdir(), "autopilot-api-"));
  const store = new Store(":memory:");
  const scheduler = new Scheduler(store, new DemoAdapter(), "demo", root);
  const server = createApp(store, scheduler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const input = { title: "Tarefa via API", objective: "Verificar o ciclo completo sem chamar IA.", workspace: root };
  try {
    assert.equal((await post("/api/tasks", { ...input, title: "" })).status, 400);
    assert.equal((await post("/api/tasks", { ...input, workspace: ".." })).status, 400);
    assert.equal((await post("/api/tasks", { ...input, maxCostUsd: -1 })).status, 400);
    assert.equal((await post("/api/tasks", input, { Origin: "https://example.com" })).status, 403);
    const response = await post("/api/tasks", input);
    assert.equal(response.status, 201);
    const task = await response.json() as { id: string; status: string };
    assert.equal(task.status, "pending");
    assert.equal(store.list().length, 1);

    const abort = new AbortController();
    const events = await fetch(`${base}/api/events`, { signal: abort.signal });
    assert.match(events.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = events.body!.getReader();
    const chunk = await reader.read();
    assert.match(new TextDecoder().decode(chunk.value), new RegExp(task.id));
    await reader.cancel();
    abort.abort();

    await scheduler.tick();
    store.update(task.id, { startedAt: Date.now() - 13_000 });
    await scheduler.tick();
    assert.equal(store.get(task.id).status, "completed");
    const report = await fetch(`${base}/api/tasks/${task.id}/report`);
    assert.match(report.headers.get("content-disposition") ?? "", /attachment/);
    const text = await report.text();
    assert.match(text, /Simulação concluída/);
    assert.match(text, /Nenhum arquivo foi alterado/);
    assert.match(text, /Não executada/);
    assert.equal((await post("/api/control/pause", {})).status, 200);
    assert.equal(store.paused, true);
    assert.equal((await post("/api/control/resume", {})).status, 200);
    assert.equal(store.paused, false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
