/**
 * Parser for OpenCode session export files (`opencode export <id> > sessao.json`).
 * Tolerates the V1 shape ({ info, messages: [{ info: { role }, parts }] })
 * and the V2 shape (user messages with flat `text`, assistant `content` parts).
 * Only user/assistant text and tool-call summaries are kept: reasoning,
 * tool outputs and obvious secrets never enter the task context.
 */
export interface ParsedSessionExport {
  title: string;
  sessionId: string;
  directory: string;
  messageCount: number;
  userCount: number;
  assistantCount: number;
  context: string;
  truncated: boolean;
}

export const SESSION_EXPORT_MAX_BYTES = 64 * 1024 * 1024;
export const SESSION_EXPORT_SIZE_ERROR = "Arquivo muito grande: o limite é 64 MB.";

/** Windows redirection may produce UTF-16; desktop exports normally use UTF-8. */
export function decodeSessionExport(bytes: Uint8Array): string {
  if (bytes.byteLength > SESSION_EXPORT_MAX_BYTES) throw new Error(SESSION_EXPORT_SIZE_ERROR);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Não foi possível ler a exportação como texto UTF-8 ou UTF-16.");
  }
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec =>
  (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Rec : {});
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function redact(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redigido]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/g, "[redigido]")
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|token)\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1[redigido]");
}

function toolSummary(part: Rec): string {
  const name = str(part.tool) || str(part.name) || str(part.toolName) || "ferramenta";
  const state = rec(part.state);
  const status = str(state.status) || str(part.status);
  const input = rec(state.input ?? part.input ?? part.args ?? part.arguments);
  const detailRaw = str(input.filePath) || str(input.path) || str(input.command)
    || str(input.pattern) || str(input.query) || str(input.description) || str(input.url)
    || str(state.title) || str(part.title);
  const detail = redact(detailRaw).replace(/\s+/g, " ").slice(0, 200);
  const statusLabel = status === "completed" ? "concluída" : status === "error" ? "erro" : status;
  return `[ferramenta: ${name}${statusLabel ? ` · ${statusLabel}` : ""}${detail ? ` · ${detail}` : ""}]`;
}

function partText(part: unknown): string {
  if (typeof part === "string") return part;
  const p = rec(part);
  const type = str(p.type);
  if (p.synthetic === true) return "";
  if (type === "text" || type === "") return str(p.text) || str(p.content);
  if (type === "tool" || type === "tool-invocation" || type === "tool-call" || type === "dynamic-tool") {
    return toolSummary(p);
  }
  if (type === "file") {
    const name = str(p.filename) || str(p.name) || str(rec(p.source).path);
    return name ? `[arquivo anexado: ${name}]` : "";
  }
  if (type === "patch") {
    const files = arr(p.files).map(f => str(f) || str(rec(f).path)).filter(Boolean);
    return files.length ? `[patch em: ${files.join(", ").slice(0, 300)}]` : "";
  }
  if (type === "compaction" || type === "summary") {
    const summary = str(p.text) || str(p.summary);
    return summary ? `[resumo de compactação]\n${summary}` : "";
  }
  if (type === "subtask") {
    const description = str(p.description) || str(p.prompt);
    return description ? `[subtarefa${str(p.agent) ? ` (${str(p.agent)})` : ""}: ${description.slice(0, 200)}]` : "";
  }
  return ""; // reasoning/thinking, step markers, snapshots: dropped on purpose
}

function messageText(message: Rec): string {
  const chunks: string[] = [];
  const flat = str(message.text);
  if (flat) chunks.push(flat);
  const content = message.parts ?? message.content ?? rec(message.info).content;
  if (typeof content === "string") chunks.push(content);
  else for (const part of arr(content)) {
    const text = partText(part);
    if (text.trim()) chunks.push(text);
  }
  return redact(chunks.join("\n").trim());
}

function roleOf(message: Rec): "user" | "assistant" | "" {
  const info = rec(message.info);
  const raw = (str(info.role) || str(message.role) || str(message.type) || str(info.type)).toLowerCase();
  if (raw === "user" || raw === "human") return "user";
  if (raw === "assistant" || raw === "ai" || raw === "model") return "assistant";
  return "";
}

export function parseSessionExport(raw: string, maxContext = 100_000): ParsedSessionExport {
  if (raw.length > SESSION_EXPORT_MAX_BYTES || new TextEncoder().encode(raw).byteLength > SESSION_EXPORT_MAX_BYTES) {
    throw new Error(SESSION_EXPORT_SIZE_ERROR);
  }
  let root: unknown;
  try { root = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error("O arquivo não é um JSON válido de exportação de sessão do OpenCode.");
  }
  const rootRec = rec(root);
  const info = rec(rootRec.info ?? rootRec.session);
  const messages = Array.isArray(root) ? root
    : arr(rootRec.messages ?? rec(rootRec.data).messages);
  if (!messages.length) {
    throw new Error("O arquivo não parece uma exportação de sessão do OpenCode (sem mensagens). Gere com: opencode export <id> > sessao.json");
  }
  const blocks: string[] = [];
  let userCount = 0, assistantCount = 0, firstUserLine = "";
  for (const entry of messages) {
    const message = rec(entry);
    const role = roleOf(message);
    if (!role) continue;
    const text = messageText(message);
    if (!text || text.startsWith("<system-reminder>")) continue;
    if (role === "user") {
      userCount++;
      if (!firstUserLine) firstUserLine = text.split("\n").find(line => line.trim())?.trim() ?? "";
    } else assistantCount++;
    blocks.push(`### ${role === "user" ? "Usuário" : "Assistente"}\n\n${text}`);
  }
  if (!blocks.length) {
    throw new Error("A exportação não contém mensagens de usuário/assistente aproveitáveis.");
  }
  const title = str(info.title).trim() || firstUserLine.slice(0, 120) || "Sessão exportada do OpenCode";
  const sessionId = str(info.id);
  const directory = str(info.directory) || str(rec(info.location).directory);
  const header = [
    `Sessão anterior: ${title}`,
    ...(sessionId ? [`ID da sessão: ${sessionId}`] : []),
    ...(directory ? [`Diretório da sessão: ${directory}`] : []),
    `Mensagens aproveitadas: ${userCount} do usuário, ${assistantCount} do assistente (raciocínio interno e saídas de ferramentas foram removidos).`,
  ].join("\n");
  let context = `${header}\n\n${blocks.join("\n\n")}`;
  let truncated = false;
  if (context.length > maxContext) {
    truncated = true;
    const marker = "\n\n[... meio da sessão omitido por tamanho ...]\n\n";
    const available = Math.max(0, maxContext - marker.length);
    const head = Math.floor(available * 0.3), tail = available - head;
    context = `${context.slice(0, head)}${marker}${tail ? context.slice(-tail) : ""}`.slice(0, maxContext);
  }
  return {
    title, sessionId, directory,
    messageCount: userCount + assistantCount, userCount, assistantCount,
    context, truncated,
  };
}
