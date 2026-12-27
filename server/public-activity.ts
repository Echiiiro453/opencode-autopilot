import type { SessionMessageInfo } from "@opencode/client";
import type { TaskSessionDetail } from "../shared/types";

const operations = new Map(Object.entries({
  read: "Leitura de arquivo", write: "Gravação de arquivo", edit: "Edição de arquivo",
  apply_patch: "Aplicação de patch", patch: "Aplicação de patch", grep: "Busca em código",
  glob: "Busca de arquivos", list: "Listagem de arquivos", task: "Delegação a subagente",
  skill: "Carregamento de skill", webfetch: "Consulta externa", websearch: "Pesquisa",
  bash: "Comando no terminal", shell: "Comando no terminal", todowrite: "Atualização do plano",
}));
const states = { streaming: "Preparando", running: "Em andamento", completed: "Concluída", error: "Falhou" };

function terminalAction(command: unknown) {
  if (typeof command !== "string") return;
  const prefix = command.trimStart().slice(0, 160);
  if (/^(?:(?:python3?|py)(?: -B)? -m )?pytest(?:\s|$)|^(?:npm|pnpm|yarn) (?:run )?test(?:\s|$)|^node --test(?:\s|$)/.test(prefix)) return "Execução de testes";
  if (/^(?:npm|pnpm|yarn) (?:run )?build(?:\s|$)/.test(prefix)) return "Build do projeto";
  if (/^git (?:status|diff|log)(?:\s|$)/.test(prefix)) return "Consulta ao Git";
}

// No raw tool names, paths, arguments, output, reasoning, error text or identifiers.
export function publicActivity(messages: SessionMessageInfo[]) {
  const activity: NonNullable<TaskSessionDetail["activity"]> = [];
  for (const m of messages) {
    if (m.type === "compaction") {
      activity.push({ at: m.time.created, action: "Compactação de contexto",
        status: m.status === "failed" ? "Falhou" : states[m.status] });
    }
    if (m.type !== "assistant") continue;
    for (const part of m.content) {
      if (part.type !== "tool") continue;
      const name = part.name.toLowerCase();
      const state = part.state;
      const code = state.status === "completed" || state.status === "error" ? state.metadata?.exitCode ?? state.metadata?.exit : undefined;
      const exit = (name === "bash" || name === "shell") && typeof code === "number" && Number.isSafeInteger(code) && Math.abs(code) <= 65535 ? code : undefined;
      const category = (name === "bash" || name === "shell") && state.status !== "streaming"
        ? terminalAction(state.input?.command) : undefined;
      activity.push({ at: part.time.created, action: category ?? operations.get(name) ?? "Ferramenta",
        status: states[state.status], ...(exit !== undefined ? { exit } : {}) });
    }
  }
  return activity.sort((a, b) => b.at - a.at).slice(0, 80);
}
