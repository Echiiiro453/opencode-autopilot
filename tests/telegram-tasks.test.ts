import { test } from "node:test";
import assert from "node:assert/strict";
import { taskStatusObserver, telegramTaskAlerts, telegramObjectiveProgress, objectivePhaseObserver } from "../server/telegram";
import type { Task } from "../shared/types";
import type { SupervisedObjective } from "../shared/supervised";

test("Telegram clássico envia somente ID curto e estado, sem informações privadas", async () => {
  const sent: unknown[] = [];
  const notify = telegramTaskAlerts("fake-token", "42", async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response("ok");
  })!;
  await notify({ id: "12345678-1234-1234-1234-123456789abc", status: "completed" });
  await notify({ id: "12345678-1234-1234-1234-123456789abc", status: "running" });
  assert.deepEqual(sent, [
    { chat_id: "42", text: "Autopilot · Tarefa 12345678 · marcada como concluída" },
    { chat_id: "42", text: "Autopilot · Tarefa 12345678 · em execução" },
  ]);
  assert.equal(telegramTaskAlerts(undefined, "42"), undefined);
});

test("progresso supervisionado envia só mudanças de fase, sem conteúdo privado", async () => {
  const sent: unknown[] = [];
  const notify = telegramObjectiveProgress("fake", "42", async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response("ok");
  })!;
  const item = { id: "obj", position: 2, status: "pending", phase: "queued" } as SupervisedObjective;
  const observe = objectivePhaseObserver([item], notify);
  observe([{ ...item, status: "running", phase: "planning" }]);
  observe([{ ...item, status: "running", phase: "planning" }]);
  observe([{ ...item, status: "running", phase: "testing" }]);
  observe([{ ...item, status: "completed", phase: "completed" }]);
  assert.deepEqual(sent, [
    { chat_id: "42", text: "Autopilot · Objetivo 2 · planejando" },
    { chat_id: "42", text: "Autopilot · Objetivo 2 · executando testes" },
  ]);
});

test("observador envia somente transições novas sem duplicar e ignora demo", async () => {
  const task = { id: "12345678-1234", status: "running", mode: "opencode" } as Task;
  const calls: string[] = [];
  const observe = taskStatusObserver([task], async item => { calls.push(item.status); });
  observe([task]);
  observe([{ ...task, status: "paused" }]);
  observe([{ ...task, status: "paused" }]);
  observe([{ ...task, status: "running" }]);
  observe([{ ...task, status: "completed" }]);
  observe([{ ...task, mode: "demo", status: "failed" }]);
  assert.deepEqual(calls, ["paused", "running", "completed"]);
});
