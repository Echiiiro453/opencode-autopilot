import { stageImpact } from "../shared/etapas";
import type { SupervisedObjective, SupervisedQueue, TestCommand } from "../shared/supervised";
import { HttpError } from "./errors";
import { excerpt } from "./supervised-files";
import type { SupervisedStore } from "./supervised-store";

function actions(db: SupervisedStore, q: SupervisedQueue, o: SupervisedObjective) {
  const active = o.stages?.find(s => s.id === o.activeStageId);
  const idle = q.status === "paused" && ["paused", "blocked", "failed"].includes(o.status)
    && !o.stopRequested && !o.reviewPair && !db.reservations(o.id).length
    && !o.runs.some(r => r.dispatch !== "done") && !o.evidence.some(e => !e.endedAt)
    && !["Documento alterado", "Plano persistido inválido"].includes(o.reason);
  const collect = idle && active && active.status !== "evidence-pending" &&
    ["validating", "reviewing", "evidence-pending"].includes(active.resumeStatus ?? active.status)
    ? active.id : undefined;
  return { collect, revalidate: idle && !active, edit: idle && (!active || !!collect) };
}

export function panelDetail(db: SupervisedStore, o: SupervisedObjective) {
  const q = db.queue(o.queueId);
  if (!q.staged) throw new HttpError(409, "Objetivo sem etapas.");
  const controls = actions(db, q, o);
  return {
    updatedAt: o.updatedAt, controls, missing: o.missingTest ? excerpt(o.missingTest.commandId || "ID de teste", 64) : undefined,
    pauses: o.pauseHistory?.slice(-20).map(p => ({ at: p.at, reason: excerpt(p.reason) })),
    stages: (o.stages ?? []).map((s, i) => {
      const plan = o.plan?.graph.stages[i];
      const tests = o.evidence.filter(e => s.evidenceIds?.includes(e.id));
      return {
        id: s.id, title: excerpt(plan?.title ?? s.id, 120), reason: excerpt(s.lastTransition.reason),
        commands: [...new Set(plan?.commands)],
        criteria: o.plan?.requirements.filter(r => r.stageId === s.id).slice(0, 50).map(r => ({
          id: r.id, line: r.position.startLine, text: excerpt(r.acceptance), kind: r.kind,
          status: o.requirements.find(item => item.id === r.id)?.status,
        })) ?? [],
        changed: (s.changed?.length || s.footprint?.changed.length || 0),
        tests: tests.slice(-20).map(e => ({ id: e.commandId, exit: e.exitCode, cases: e.cases.length,
          passed: e.cases.filter(c => c.status === "passed").length, truncated: e.casesTruncated })),
        votes: s.votes.slice(-12).map(({ role, verdict, at }) => ({ role, verdict, at })),
        history: s.history?.slice(-20).map(h => ({ at: h.at, reason: excerpt(h.reason) })),
      };
    }),
  };
}

export function recoverStage(db: SupervisedStore, id: string, request: { updatedAt: number } & (
  { action: "command"; command: TestCommand } | { action: "collect" | "revalidate"; stageId: string }
)) {
  db.store.transaction(() => {
    const o = db.objective(id), q = db.queue(o.queueId);
    const controls = actions(db, q, o);
    const conflict = new HttpError(409, "Checkpoint incompatível. Confira o estado, pause e aguarde a reconciliação.");
    if (!q.staged || !o.plan || !o.stages || o.updatedAt !== request.updatedAt || !controls.edit) throw conflict;
    let roots: string[], reason: string;
    if (request.action === "command") {
      const command = request.command;
      if (!o.plan.registeredCommands.some(c => c.id === command.id)) throw conflict;
      roots = o.plan.graph.stages.filter(s => s.commands.includes(command.id)).map(s => s.id);
      const replace = (c: TestCommand) => c.id === command.id ? command : c;
      const commands = o.plan.registeredCommands.map(replace);
      if (JSON.stringify(commands.filter(c => c.id !== command.id)) !== JSON.stringify(q.commands.filter(c => c.id !== command.id))) throw conflict;
      o.plan.registeredCommands = commands;
      db.saveQueue({ ...q, commands });
      reason = `Configuração corrigida: ${command.id}`;
    } else {
      const stage = o.stages.find(s => s.id === request.stageId);
      if (!stage || (request.action === "collect" ? controls.collect !== stage.id :
        !controls.revalidate || stage.status !== "approved")) throw conflict;
      roots = [stage.id];
      reason = request.action === "collect" ? "Nova coleta solicitada" : "Revalidação solicitada";
    }
    const affected = stageImpact(o.stages, roots);
    if (o.finalAudit) {
      o.finalAudit = false;
      o.audits = o.audits.map(a => ({ ...a, decision: "invalid",
        reason: `${a.reason} Parecer invalidado pela reabertura das etapas.` }));
      o.phase = "executing";
      o.testCursor = 0;
      o.reason = "Auditoria final interrompida para reabrir trabalho direcionado.";
    }
    for (const s of o.stages) {
      if (!affected.includes(s.id)) continue;
      const active = s.id === o.activeStageId;
      s.evidenceIds = [];
      s.retryCommands = undefined;
      for (const r of o.requirements.filter(r => s.requirementIds.includes(r.id))) {
        r.status = "pending"; r.evidenceIds = [];
      }
      const waiting = s.dependsOn.some(dep => affected.includes(dep) || !o.stages!.some(t => t.id === dep && t.status === "approved"));
      if (active && !waiting) {
        o.testCursor = 0;
        o.phase = "testing";
        db.transition(o, s, "evidence-pending", reason);
        continue;
      }
      if (active) {
        o.activeStageId = undefined; o.testCursor = 0; o.phase = "executing";
      }
      s.revalidate = active || s.status === "approved" || s.revalidate;
      db.transition(o, s, waiting ? "waiting" : "ready", reason);
    }
    o.evidence = o.evidence.map(e => e.stageId && affected.includes(e.stageId) ? { ...e, valid: false } : e);
    o.reason = `${reason}. Impacto: ${affected.join(", ") || "sem etapas vinculadas"}. Use Retomar.`;
    db.saveQueue({ ...db.queue(q.id), reason: o.reason });
    db.save(o);
    db.store.event(id, o.reason);
  });
}
