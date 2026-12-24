import type { SupervisedObjective } from "../shared/supervised";
import type { Task } from "../shared/types";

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
    completed: "marcada como concluída", paused: "pausada",
    failed: "falhou", cancelled: "cancelada", running: "em execução", validating: "validando",
  };
  return async ({ id, status }: Pick<Task, "id" | "status">) => {
    if (!labels[status]) return;
    try {
      const response = await send("https://api.telegram.org/bot" + token.trim() + "/sendMessage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat.trim(), text: `Autopilot · Tarefa ${id.slice(0, 8)} · ${labels[status]}` }),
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

export function telegramObjectiveProgress(token?: string, chat?: string, send = fetch) {
  if (!token?.trim() || !chat?.trim()) return undefined;
  return async ({ position, phase }: Pick<SupervisedObjective, "position" | "phase">) => {
    const label = phaseLabels[phase];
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

export function objectivePhaseObserver(initial: readonly SupervisedObjective[], notify: (objective: Pick<SupervisedObjective, "position" | "phase">) => Promise<void>) {
  let previous = new Map(initial.map(o => [o.id, `${o.status}:${o.phase}`]));
  return (objectives: readonly SupervisedObjective[]) => {
    const next = new Map(objectives.map(o => [o.id, `${o.status}:${o.phase}`]));
    for (const o of objectives) {
      if (o.status === "running" && previous.has(o.id) && previous.get(o.id) !== next.get(o.id)) {
        void notify({ position: o.position, phase: o.phase }).catch(() => console.warn("Falha no alerta de progresso do Telegram."));
      }
    }
    previous = next;
  };
}

/** Observe only changes after startup; repeated snapshots do not resend alerts. */
export function taskStatusObserver(initial: readonly Task[], notify: (task: Pick<Task, "id" | "status">) => Promise<void>) {
  let previous = new Map(initial.map(task => [task.id, task.status]));
  return (tasks: readonly Task[]) => {
    const next = new Map(tasks.map(task => [task.id, task.status]));
    for (const task of tasks) {
      if (task.mode === "opencode" && previous.has(task.id) && previous.get(task.id) !== task.status) {
        void notify({ id: task.id, status: task.status }).catch(() => {
          console.warn("Falha no alerta do Telegram. Confira a configuração e a conexão.");
        });
      }
    }
    previous = next;
  };
}
