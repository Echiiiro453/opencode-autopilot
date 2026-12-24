import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DemoAdapter } from "../server/adapter";
import { createApp } from "../server/app";
import { coveragePlan } from "../server/etapas-engine";
import { Scheduler } from "../server/scheduler";
import { Store } from "../server/store";
import { addRequirements } from "../server/supervised-protocol";
import { revision } from "../server/supervised-files";
import { objectivePhaseObserver, taskStatusObserver, telegramObjectiveProgress, telegramTaskAlerts } from "../server/telegram";
import type { SupervisedRun } from "../shared/supervised";
import type { Task } from "../shared/types";
import { StageOptions, Supervised } from "../src/Supervised";
import { stagedPayload } from "../src/staged";

const sources = ["Contrato privado", "Entrega sigilosa", "Integração privada"];
const files = [{ path: "privado.md", content: sources.join("\n\n"), watchSource: false }];
async function setup(t: TestContext, pause = false) {
  const root = await mkdtemp(join(tmpdir(), "e07-"));
  const store = new Store(":memory:");
  const scheduler = new Scheduler(store, new DemoAdapter(), "opencode", root);
  const server = createApp(store, scheduler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const api = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${address.port}/api/${path}`,
    body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  const form = new FormData();
  for (const [key, value] of Object.entries({ title: "Privado", workspace: root, maxTokens: "99999",
    model: "local/executor", reviewerModel: "local/peer", plannerModel: "local/plan", leadModel: "local/lead",
    verifierModel: "local/classic" })) form.set(key, value);
  if (pause) form.set("pauseForPlan", "on");
  const payload = stagedPayload(form, files, "a | tap | run-a\nb | pytest | run-b", randomUUID());
  const res = await api("supervised/queues", payload);
  assert.equal(res.status, 201);
  const db = scheduler.supervisor.db;
  const [item] = db.state().objectives;
  const get = () => db.objective(item.id);
  const q = db.queue(item.queueId);
  const path = `supervised/objectives/${item.id}`;
  const plan = () => {
    assert.ok(db.claim(q, item));
    const o = db.update(item.id, { status: "running", phase: "coverage", revision: "rev-01",
      requirements: addRequirements(item, sources.map((source, i) => ({
        source, acceptance: `Critério ${i} token=oculto`, kind: "obligation", verification: "test",
        testCommandId: i ? "b" : "a", caseNames: ["exemplo"],
      })), q) });
    return db.savePlan(o.id, coveragePlan(q, o, sources.map((title, i) => ({
      id: `E${i+1}`, title: "Título " + i, dependsOn: i ? [`E${i}`] : [],
      requirements: [`R00${i+1}`], commands: [i ? "b" : "a"],
    }))));
  };
  const ui = () => renderToStaticMarkup(createElement(Supervised, { root, mode: "opencode", state: db.publicState() }));
  return { api, root, db, store, get, q, path, payload, plan, ui, engine: scheduler.supervisor };
}

test("E07: Nova tarefa abre uma única fila idempotente; legado conserva início manual", async t => {
  const s = await setup(t);
  assert.equal((await s.api("supervised/queues", s.payload)).status, 201);
  assert.equal(s.db.state().queues.length, 1);
  assert.equal(s.store.list().length, 0);
  assert.equal(s.q.readConcurrency, 2);
  assert.ok(s.q.staged && s.q.dualReview && s.q.rigorous);
  assert.equal(s.q.objectiveLimits.maxTokens, 99999);
  assert.deepEqual(s.q.commands.map(c => c.parser), ["tap", "pytest"]);
  assert.deepEqual([s.q.model, s.q.plannerModel, s.q.reviewerModel, s.q.leadModel],
    ["local/executor", "local/plan", "local/peer", "local/lead"]);
  assert.ok(!("verifierModel" in s.payload));
  assert.equal(s.plan().status, "running");
  const nextFile = { path: "seguinte.md", content: "# Próxima tarefa\n\nNão avance antes da auditoria atual.", watchSource: false };
  const add = await s.api(`supervised/queues/${s.q.id}/files`, { requestId: randomUUID(), files: [nextFile] });
  assert.equal(add.status, 201);
  assert.equal(s.db.state().objectives.length, 2);
  assert.equal(s.db.state().objectives[1].status, "pending");
  assert.doesNotMatch(s.ui(), /Salvar comandos \(fila pausada\)/);
  assert.equal((await s.api(`supervised/queues/${s.q.id}/files`, { requestId: randomUUID(), files: [nextFile, nextFile] })).status, 400);
  const legacy = { name: "Legado", workspace: s.root, files, requestId: randomUUID() };
  const result = await (await s.api("supervised/queues", legacy)).json();
  assert.equal(result.queue.status, "paused");
  assert.equal(result.queue.readConcurrency, undefined);
  assert.equal((await s.api("supervised/queues", { ...legacy, autoStart: true })).status, 400);
});

test("E07: pausa do plano é opcional, persistida antes do executor; painel responsivo e detalhe local", async t => {
  const s = await setup(t, true);
  const o = s.plan();
  assert.equal(o.status, "paused");
  assert.equal(o.runs.length, 0);
  assert.equal(s.db.queue(s.q.id).status, "paused");
  assert.match(renderToStaticMarkup(createElement(StageOptions)), /Pausar para conferir o plano/);
  const html = s.ui();
  assert.match(html, /0 de 3 etapas aprovadas/);
  assert.match(html, /Retomar/);
  assert.match(html, /Cancelar objetivo/);
  assert.match(html, /Aguardando dependência/);
  assert.doesNotMatch(html, /Pular com registro|repetir auditoria|Adicionar Markdown ao fim/);
  const css = await readFile("src/supervised.css", "utf8");
  assert.match(css, /\.stage-card \{ min-width: 0; overflow-wrap: anywhere/);
  assert.match(css, /@media \(max-width: 520px\)/);
  const detail = await (await s.api(`${s.path}/stages`)).json();
  assert.equal(detail.stages[0].criteria[0].line, 1);
  assert.match(detail.stages[0].criteria[0].text, /Critério 0/);
  assert.doesNotMatch(JSON.stringify(detail), /oculto|Contrato privado/);
  assert.doesNotMatch(JSON.stringify(s.db.publicState()), /Critério|Contrato privado|Título|pauseHistory/);
  assert.equal((await s.api(`${s.path}/control`, { action: "resume" })).status, 200);
  assert.equal(s.get().phase, "executing");
  assert.doesNotMatch(s.ui(), />Retomar</);
  assert.equal((await s.api(`${s.path}/recovery`, { action: "revalidate", stageId: "E1", updatedAt: s.get().updatedAt })).status, 409);
});

test("E07: revalidação e edição de comando reabrem somente o fechamento das dependências", async t => {
  const s = await setup(t, true);
  const o = s.plan();
  for (const stage of o.stages!) {
    s.db.transition(o, stage, "approved", "Dupla concluída");
    stage.votes.push({ id: randomUUID(), role: "lead", sessionId: "secret", at: 1, verdict: "approved", justification: "OK", revision: "rev" });
    stage.evidenceIds = [stage.id];
  }
  o.finalAudit = true;
  o.phase = "auditing";
  o.audits = [{ id: "final", sessionId: "audit-session", at: 1, revision: "rev", decision: "technical",
    reason: "Precisa reabrir", omissions: [], verdicts: [] }];
  s.db.save(o);
  const recover = (body: object) => s.api(`${s.path}/recovery`, { updatedAt: s.get().updatedAt, ...body });
  assert.equal((await recover({ action: "revalidate", stageId: "E2" })).status, 200);
  assert.equal(s.get().finalAudit, false);
  assert.equal(s.get().audits[0].decision, "invalid");
  assert.equal(s.get().phase, "executing");
  assert.deepEqual(s.get().stages!.map(x => x.status), ["approved", "ready", "waiting"]);
  assert.equal((await recover({ action: "command", command: { id: "other", command: "x", parser: "tap" } })).status, 409);
  const command = { id: "b", command: "pytest -v", parser: "pytest" };
  assert.equal((await recover({ action: "command", command })).status, 200);
  const after = s.get();
  assert.deepEqual(after.stages![0], o.stages![0]);
  assert.deepEqual(after.stages![1].evidenceIds, []);
  assert.deepEqual(after.stages![1].votes, o.stages![1].votes);
  assert.ok(after.stages![1].revalidate && after.stages![2].revalidate);
  assert.deepEqual(after.plan!.registeredCommands, s.db.queue(s.q.id).commands);
  assert.equal(after.plan!.registeredCommands[1].command, command.command);
  assert.match(after.reason, /E2, E3/);
});

test("E07: recoleta exige ponto seguro, não consome tentativa nem dispara executor", async t => {
  const s = await setup(t, true);
  const o = s.plan(), stage = o.stages![0];
  o.activeStageId = stage.id;
  stage.counters.executions = 1;
  stage.status = "reviewing";
  s.db.transition(o, stage, "paused", "Faltam provas");
  s.db.save(o);
  const collect = () => s.api(`${s.path}/recovery`, { action: "collect", stageId: stage.id, updatedAt: s.get().updatedAt });
  s.db.update(o.id, { stopRequested: "paused" });
  assert.equal((await collect()).status, 409);
  s.db.update(o.id, { stopRequested: null });
  assert.equal((await collect()).status, 200);
  assert.equal(s.get().stages![0].counters.executions, 1);
  assert.equal(s.get().phase, "testing");
  assert.equal(s.get().runs.length, 0);
  assert.equal((await collect()).status, 409);
  const calls: string[] = [];
  Object.assign(s.engine, { runner: async (command: string) => {
    calls.push(command);
    return { ok: true, exitCode: 0, output: "ok 1 - exemplo" };
  } });
  s.engine.controlObjective(o.id, "resume");
  await s.engine.tick();
  await s.engine.tick();
  assert.deepEqual(calls, ["run-a"]);
  assert.equal(s.get().phase, "peer");
  assert.equal(s.get().runs.length, 0);
  assert.equal(s.get().stages![0].counters.executions, 1);
});

test("E07: Telegram após commit, sem repetição por voto/transição, sem dados privados ou replay", async t => {
  const s = await setup(t);
  const o = s.plan();
  const messages: string[] = [];
  const send: typeof fetch = async (_, init) => {
    messages.push(JSON.parse(String(init!.body)).text);
    return new Response("ok");
  };
  const notify = telegramObjectiveProgress("fake", "42", send)!;
  const observe = objectivePhaseObserver([o], notify);
  s.store.onChange = () => observe([s.get()]);
  const change = () => {
    const item = s.get(), stage = item.stages![1];
    stage.counters.corrections = 2;
    s.db.transition(item, stage, "correcting", "Contrato privado C:\\logs\\privado.md token=oculto");
    stage.votes.push({ id: "private", at: 1, sessionId: "secret", revision: "private", role: "peer", verdict: "rejected", justification: "prompt privado" });
    s.db.save(item);
  };
  assert.throws(() => s.store.transaction(() => { change(); throw Error("rollback"); }));
  assert.equal(messages.length, 0);
  s.store.transaction(() => { change(); assert.equal(messages.length, 0); });
  observe([s.get()]); observe([o]); observe([s.get()]);
  objectivePhaseObserver([s.get()], notify)([s.get()]);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /Objetivo 1 · Etapa 2\/3 · Correções: 2 · reparo necessário/);
  assert.match(messages[1], /revisor: veto/);
  const task = { id: randomUUID(), mode: "opencode", status: "running", title: "private", reason: "logs" } as Task;
  const classic = taskStatusObserver([task], telegramTaskAlerts("fake", "42", send)!);
  classic([{ ...task, status: "verifying" }]);
  classic([{ ...task, status: "verifying" }]);
  classic([{ ...task, verifier: { verdict: "rejected" } } as Task]);
  assert.equal(messages.length, 4);
  assert.match(messages[2], /verificando/);
  assert.match(messages[3], /veto do verificador/);
  assert.doesNotMatch(messages.join(""), /privad|private|secret|prompt|logs|oculto|C:\\/);
});

test("E07: relatório por etapas inclui provas, histórico de vetos/pausas e consumo parcial", async t => {
  const s = await setup(t, true);
  const o = s.plan(), stage = o.stages![0];
  s.db.transition(o, stage, "paused", "Pausa anterior");
  s.db.transition(o, stage, "reviewing", "Retomada");
  stage.votes.push({ id: "v", sessionId: "private", at: 2, role: "peer", verdict: "rejected", justification: "Faltou caso", revision: "rev-01" });
  o.evidence.push({ id: "ev", commandId: "a", command: "run-a", startedAt: 1, endedAt: 2, revision: "rev-01",
    exitCode: 1, cases: [{ name: "exemplo", status: "failed" }], output: "RAW_LOG", valid: false, reason: "Erro", stageId: stage.id });
  o.runs = [{ sessionId: "x", role: "peer", tokens: 10, costUsd: null, prompt: "RAW_PROMPT", result: "RAW_CODE" } as SupervisedRun];
  s.db.save(o);
  const report = await (await s.api(`${s.path}/report`)).text();
  for (const value of ["Versão do plano: 1", "rev-01", "Pausa anterior", "run-a", "failed: exemplo", "peer: rejected",
    "Reparos", "Coletas", "Prova ausente", "Total", "10 reportados", "indisponível", "Estimativas"]) assert.ok(report.includes(value), value);
  assert.doesNotMatch(report, /RAW_|oculto|Nenhuma/);
});

test("E07: histórico clássico conserva pausa e veredito após limpeza da tentativa", async t => {
  const s = await setup(t);
  const task = await (await s.api("tasks", { workspace: s.root, title: "Clássica", objective: "Verificar exemplos." })).json();
  s.store.update(task.id, { status: "paused", reason: "Inspeção solicitada", verifier: {
    sessionId: "v", promptId: "p", startedAt: 1, rounds: 1, dispatch: "done", verdict: "rejected", reason: "Falta prova",
  } });
  s.store.update(task.id, { status: "running", reason: "", verifier: undefined, validationOutput: "RAW_LOG" });
  const report = await (await s.api(`tasks/${task.id}/report`)).text();
  assert.match(report, /Pausa: Inspeção solicitada/);
  assert.match(report, /Verificador: rejected/);
  assert.doesNotMatch(report, /RAW_LOG|Nenhuma/);
});

test("E08: auditoria final staged inicia suíte global sem liberar o próximo objetivo", async t => {
  const s = await setup(t, true);
  const o = s.plan();
  for (const stage of o.stages!) s.db.transition(o, stage, "approved", "Dupla aprovada");
  o.revision = revision(s.root).hash;
  o.reason = "Etapas aprovadas; auditoria final pendente.";
  s.db.save(o);
  const pending = s.db.state().objectives.length;
  assert.equal((await s.api(`${s.path}/control`, { action: "audit" })).status, 200);
  assert.equal(s.get().status, "running");
  assert.equal(s.get().phase, "testing");
  assert.equal(s.get().finalAudit, true);
  const calls: string[] = [];
  Object.assign(s.engine, { runner: async (command: string) => {
    calls.push(command);
    return { ok: true, exitCode: 0, output: command === "run-a" ? "ok 1 - exemplo" : "tests/test_file.py::test_case PASSED" };
  } });
  for (let i = 0; i < 3 && s.get().phase === "testing"; i++) {
    await s.engine.tick();
    const job = (s.engine as unknown as { testJobs: Map<string, { promise: Promise<void> }> }).testJobs.get(o.id);
    if (job) await job.promise;
  }
  assert.deepEqual(calls, ["run-a", "run-b"]);
  assert.equal(s.get().phase, "auditing", `${s.get().reason}; cursor=${s.get().testCursor}; evidence=${JSON.stringify(s.get().evidence)}`);
  assert.equal(s.get().finalAudit, true);
  assert.equal(s.db.state().objectives.length, pending);
  assert.notEqual(s.get().status, "completed");
});
