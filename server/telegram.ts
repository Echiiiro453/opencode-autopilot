import type { SupervisedObjective } from "../shared/supervised";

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
