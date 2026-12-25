import type { SupervisedObjective } from "../shared/supervised";
import type { Task } from "../shared/types";
import type { StageStatus, StageVote } from "../shared/etapas";

type TaskUpdate = Pick<Task, "id" | "status"> & { cause?: keyof typeof causes };
const causes = {
  veto: "reparo após veto do verificador", test: "reparo após falha de validação",
  continuation: "continuação solicitada", resume: "retomada", retry: "nova tentativa",
  confirmation: "confirmação de conclusão", instructions: "instruções adicionais",
  review: "revisão retomada · executor preservado", validation: "validação retomada",
};
function returnCause(task: Task, from?: Task["status"]): TaskUpdate["cause"] {
  if (from === "paused") {
    // Phase-aware transitions confirmed by the persisted checkpoint.
    if (task.status === "verifying" && task.resume?.resumePhase === "verification") return "review";
    if (task.status === "validating" && task.resume?.resumePhase === "validation") return "validation";
    return "resume";
  }
  if (task.status !== "running" || from === "pending") return;
  if (from === "completed") return "instructions";
  if (from === "verifying" && task.verifier?.verdict === "rejected") return "veto";
  if (from === "validating" && task.reason?.startsWith("Autonomia total: reparo automático")) return "test";
  if (task.reason?.startsWith("Autonomia total: confirmação")) return "confirmation";
  return from === "validating" || from === "verifying" ? "continuation" : "retry";
}

type Update = Pick<SupervisedObjective, "position" | "status">;
const messages: Partial<Record<Update["status"], string>> = {
  completed: "concluído", paused: "pausado", blocked: "bloqueado", failed: "falhou",
};

export function telegramAlerts(token?: string, chat?: string, send = fetch) {
  if (!token?.trim() || !chat?.trim()) return undefined;
  return async ({ position, status }: Update) => {
    if (!messages[status]) return;
    try {
      const response = await send("https://api.telegram.org/bot" + token.trim() + "/sendMessage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat.trim(), text: `Autopilot · Objetivo ${position} · ${messages[status]}` }),
      });
      if (!response.ok) throw new Error();
    } catch {
      console.warn("Falha no alerta do Telegram. Confira a configuração e a conexão.");
    }
  };
}

/** Task notifications contain only a short identifier and the recorded status. */
export function telegramTaskAlerts(token?: string, chat?: string, send = fetch) {
  if (!token?.trim() || !chat?.trim()) return undefined;
  const labels: Partial<Record<Task["status"], string>> = {
    completed: "marcada como concluída", paused: "pausada", verifying: "verificando",
    failed: "falhou", cancelled: "cancelada", running: "em execução", validating: "validando",
  };
  return async ({ id, status, cause }: TaskUpdate) => {
    if (!labels[status]) return;
    const short = /^[0-9a-f]{8}(?:-|$)/i.test(id) ? id.slice(0, 8) : "local";
    try {
      const response = await send("https://api.telegram.org/bot" + token.trim() + "/sendMessage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat.trim(), text: `Autopilot · Tarefa ${short} · ${labels[status]}${cause ? " · " + causes[cause] : ""}` }),
      });
      if (!response.ok) throw new Error();
    } catch {
      console.warn("Falha no alerta do Telegram. Confira a configuração e a conexão.");
    }
  };
}

const phaseLabels: Record<string, string> = {
  baseline: "preparando backup", planning: "planejando", secondPlan: "segundo planejamento",
  coverage: "conferindo requisitos", executing: "executando", testing: "executando testes",
  peer: "revisão técnica da microtarefa", lead: "revisão do orquestrador",
  auditing: "auditoria técnica", blind: "auditoria independente",
};

const stageLabels: Record<StageStatus, string> = {
  waiting: "aguardando dependência", ready: "pronta", executing: "execução", validating: "validação",
  reviewing: "dupla revisão", "evidence-pending": "recuperação de evidências", correcting: "reparo necessário",
  approved: "etapa aprovada", paused: "pausa", blocked: "bloqueio", cancelled: "cancelamento",
};
const votes = { approved: "aprovação", rejected: "veto", obsolete: "voto obsoleto", invalid: "parecer inválido" };
const roles = { peer: "revisor", lead: "orquestrador", backend: "backend", verifier: "verificador" };
type Progress = Pick<SupervisedObjective, "position" | "phase"> & {
  stage?: { index: number; total: number; corrections: number } &
    ({ status: StageStatus } | Pick<StageVote, "role" | "verdict">);
};
export function telegramObjectiveProgress(token?: string, chat?: string, send = fetch) {
  if (!token?.trim() || !chat?.trim()) return undefined;
  return async ({ position, phase, stage }: Progress) => {
    if (!Number.isSafeInteger(position) || stage && ![stage.index, stage.total, stage.corrections].every(Number.isSafeInteger)) return;
    const label = stage ? `Etapa ${stage.index}/${stage.total} · Correções: ${stage.corrections} · ${
      "status" in stage ? stageLabels[stage.status] : `${roles[stage.role]}: ${votes[stage.verdict]}`}` : phaseLabels[phase];
    if (!label) return;
    try {
      const response = await send("https://api.telegram.org/bot" + token.trim() + "/sendMessage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat.trim(), text: `Autopilot · Objetivo ${position} · ${label}` }),
      });
      if (!response.ok) throw new Error();
    } catch {
      console.warn("Falha no alerta do Telegram. Confira a configuração e a conexão.");
    }
  };
}

export function objectivePhaseObserver(initial: readonly SupervisedObjective[], notify: (objective: Progress) => Promise<void>) {
  let previous = new Map(initial.map(o => [o.id, `${o.status}:${o.phase}`]));
  const seen = new Set<string>();
  function stages(o: SupervisedObjective, startup: boolean) {
    o.stages?.forEach((s, i, all) => {
      const base = { index: i + 1, total: all.length, corrections: s.counters.corrections };
      function send(key: string, stage: Progress["stage"]) {
        const id = JSON.stringify([o.id, s.id, key]);
        if (seen.has(id)) return;
        seen.add(id);
        if (!startup) void notify({ position: o.position, phase: o.phase, stage }).catch(() => console.warn("Falha no alerta de etapa."));
      }
      for (const h of s.history ?? [s.lastTransition]) {
        if (h.id) send(`transition:${h.id}`, { ...base, status: h.to });
      }
      for (const v of s.votes) send(`vote:${v.id}`, { ...base, role: v.role, verdict: v.verdict });
    });
  }
  initial.forEach(o => stages(o, true));
  return (objectives: readonly SupervisedObjective[]) => {
    const next = new Map(objectives.map(o => [o.id, `${o.status}:${o.phase}`]));
    for (const o of objectives) {
      if (o.stages?.length) { stages(o, false); continue; }
      if (o.status === "running" && previous.has(o.id) && previous.get(o.id) !== next.get(o.id)) {
        void notify({ position: o.position, phase: o.phase }).catch(() => console.warn("Falha no alerta de progresso do Telegram."));
      }
    }
    previous = next;
  };
}

/** Observe only changes after startup; repeated snapshots do not resend alerts. */
export function taskStatusObserver(initial: readonly Task[], notify: (task: TaskUpdate) => Promise<void>) {
  let previous = new Map(initial.map(task => [task.id, task.status]));
  return (tasks: readonly Task[]) => {
    const next = new Map(tasks.map(task => [task.id, task.status]));
    for (const task of tasks) {
      if (task.mode === "opencode" && previous.has(task.id) && previous.get(task.id) !== task.status) {
        void notify({ id: task.id, status: task.status, cause: returnCause(task, previous.get(task.id)) }).catch(() => {
          console.warn("Falha no alerta do Telegram. Confira a configuração e a conexão.");
        });
      }
    }
    previous = next;
  };
}
