import type {
  AgentInfo,
  FileDiffInfo,
  FormAnswer,
  FormField,
  ModelInfo,
  PermissionRequest,
  SessionMessageInfo,
  SessionStructuredError,
} from "@opencode/client";
import type {
  AgentOption,
  DiffView,
  ModelOption,
  PermissionView,
  SessionMessageView,
  Task,
  TaskSessionDetail,
} from "../shared/types";
import { classifyDiff, type DiffLike } from "./diff-privacy";
import { redact } from "./supervised-files";

export type { DiffLike, DiffPrivacy, DiffWithholdReason } from "./diff-privacy";
export { classifyDiff, normalizeDiffPath, OPERATIONAL_DIFF_PATHS, protectedDiffPath } from "./diff-privacy";

export const emptySessionDetail = (): TaskSessionDetail => ({
  messages: [], permissions: [], diffs: [], awaitingForms: false,
});

const MAX_MESSAGE_TEXT = 20_000;
const MAX_RESULT_TEXT = 100_000;
const MAX_PATCH_TEXT = 20_000;
/** Cumulative patch budget for one session detail response. */
const MAX_TOTAL_PATCH_TEXT = 200_000;
const MAX_MESSAGES = 30;
const MAX_DIFFS = 50;

const cap = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}\n…[truncado]` : text;

/** Parse "provider/model" (the model part may itself contain slashes). */
export function parseModelRef(value: string | undefined): { providerID: string; id: string } | undefined {
  const model = value?.trim();
  if (!model) return undefined;
  const separator = model.indexOf("/");
  if (separator < 1 || separator === model.length - 1 || /\s/.test(model)) return undefined;
  return { providerID: model.slice(0, separator), id: model.slice(separator + 1) };
}

/** Effective model for a task: explicit selection wins, env is the fallback. */
export function resolveTaskModel(task: Pick<Task, "model">, envModel = process.env.OPENCODE_MODEL) {
  return task.model?.trim() || envModel?.trim() || undefined;
}

/**
 * Strict projection: ModelInfo.settings/headers/body can contain API keys and
 * must never reach an API response, log, or audit event.
 */
export function projectModel(model: ModelInfo): ModelOption {
  const provider = String(model.providerID);
  const raw = model.modelID || model.id;
  const id = raw.startsWith(`${provider}/`) ? raw.slice(provider.length + 1) : raw;
  return { id: `${provider}/${id}`, name: model.name, provider };
}

export function isChatModel(model: ModelInfo): boolean {
  return model.enabled !== false && (model.type === undefined || model.type === "chat");
}

export function projectAgent(agent: AgentInfo): AgentOption {
  return {
    id: String(agent.id),
    name: agent.name,
    ...(agent.description ? { description: agent.description } : {}),
  };
}

export function isSelectableAgent(agent: AgentInfo): boolean {
  return !agent.hidden && (agent.mode === "primary" || agent.mode === "all");
}

/** Agents the orchestrator can delegate to (subagent/all, not hidden). */
export function isSubagentAgent(agent: AgentInfo): boolean {
  return !agent.hidden && (agent.mode === "subagent" || agent.mode === "all");
}

/** Public text only: user text and assistant `text` parts. Reasoning is dropped. */
export function publicMessages(messages: SessionMessageInfo[]): SessionMessageView[] {
  const views: SessionMessageView[] = [];
  for (const message of messages) {
    if (message.type === "user") {
      if (message.text.trim()) {
        views.push({ id: message.id, role: "user", text: cap(redact(message.text), MAX_MESSAGE_TEXT), createdAt: message.time.created });
      }
    } else if (message.type === "assistant") {
      const text = message.content.filter(part => part.type === "text").map(part => part.text).join("\n\n");
      if (text.trim()) {
        views.push({ id: message.id, role: "assistant", text: cap(redact(text), MAX_MESSAGE_TEXT), createdAt: message.time.created });
      }
    }
  }
  return views.sort((a, b) => a.createdAt - b.createdAt).slice(-MAX_MESSAGES);
}

/** True when publicMessages dropped older messages or capped a long text. */
export function publicMessagesTruncated(messages: SessionMessageInfo[]): boolean {
  let count = 0;
  for (const message of messages) {
    const text = message.type === "user" ? message.text
      : message.type === "assistant"
        ? message.content.filter(part => part.type === "text").map(part => part.text).join("\n\n")
        : "";
    if (!text.trim()) continue;
    count += 1;
    if (text.length > MAX_MESSAGE_TEXT) return true;
  }
  return count > MAX_MESSAGES;
}

/** Cumulative public assistant text across the fetched page, oldest first. */
export function publicResult(messages: SessionMessageInfo[]): string {
  const parts = [...messages].reverse()
    .filter((message): message is Extract<SessionMessageInfo, { type: "assistant" }> => message.type === "assistant")
    .map(message => message.content.filter(part => part.type === "text").map(part => part.text).join("\n\n"))
    .filter(text => text.trim());
  const joined = parts.join("\n\n");
  if (joined.length <= MAX_RESULT_TEXT) return joined;
  const marker = "[resultado truncado: exibindo apenas o trecho final]\n\n";
  return marker + joined.slice(-(MAX_RESULT_TEXT - marker.length));
}

export function projectPermission(permission: PermissionRequest): PermissionView {
  return {
    id: String(permission.id),
    action: permission.action,
    resources: permission.resources.slice(0, 20).map(resource => cap(redact(String(resource)), 500)),
  };
}

/** A permission request may only be answered through its owning session. */
export function permissionBelongsTo(permission: PermissionRequest, sessionID: string, requestID: string): boolean {
  return String(permission.id) === requestID && String(permission.sessionID) === sessionID;
}

// Keep the transport's originals only while this exact projection is alive.
// Neither serialization nor structuredClone can copy this private association.
const originals = new WeakMap<object, FileDiffInfo[]>();
export function reviewDiffs(views: object) { return originals.get(views); }

export interface PublicDiffFilterResult<T extends DiffLike> {
  /** Somente diffs seguros para exposição pública, em cópias rasas. */
  diffs: T[];
  /** Quantos diffs foram retidos; nenhum caminho retido é nomeado. */
  withheld: number;
}

/**
 * Filtro de privacidade para diffs públicos (contrato para app/scheduler):
 *
 * - Retém diff de arquivo protegido/sensível (inclusive nome codificado
 *   em `file`), dos dois nomes operacionais conhecidos listados em
 *   `operationalPaths` (`cookies-muse.txt`, `metrics_history.jsonl`,
 *   exatos e case-sensitive), patch misto (outro arquivo nos cabeçalhos,
 *   inclusive segunda seção unificada ---/+++ sem `diff --git`),
 *   rename/copy inseguro, patch binário e caminho inválido.
 * - Preserva verbatim código seguro — inclusive código ou outro nome
 *   listado como operacional e rename seguro entre caminhos de código.
 * - Não muta a entrada e não nomeia caminhos retidos: só devolve a
 *   contagem em `withheld`.
 * - A associação privada com os originais (WeakMap, nunca serializada) é
 *   transferida ao array filtrado. Assim, se ele for entregue ao
 *   verificador em processo, o verificador ainda enxerga os diffs retidos
 *   para bloquear ou dispensar; a serialização pública só leva `diffs`.
 */
export function filterPublicDiffs<T extends DiffLike>(
  diffs: readonly T[],
  operationalPaths?: readonly string[], projectPaths?: readonly string[],
): PublicDiffFilterResult<T> {
  const safe = diffs.filter(diff => classifyDiff(diff, operationalPaths, projectPaths).safe)
    .map(diff => ({ ...diff, patch: redact(diff.patch) }));
  originals.set(safe, originals.get(diffs as object) ?? diffs as unknown as FileDiffInfo[]);
  return { diffs: safe, withheld: diffs.length - safe.length };
}

export function projectDiffs(diffs: FileDiffInfo[], operationalPaths?: readonly string[], projectPaths?: readonly string[]): DiffView[] {
  const views: DiffView[] = [];
  let budget = MAX_TOTAL_PATCH_TEXT;
  // Retidos não consomem orçamento público; os originais completos seguem
  // associados em privado para o verificador bloquear/dispensar.
  for (const diff of filterPublicDiffs(diffs, operationalPaths, projectPaths).diffs.slice(0, MAX_DIFFS)) {
    if (budget <= 0) break;
    const patch = cap(diff.patch, Math.min(MAX_PATCH_TEXT, budget));
    budget -= patch.length;
    views.push({
      file: diff.file,
      patch,
      additions: diff.additions,
      deletions: diff.deletions,
      status: diff.status,
    });
  }
  originals.set(views, diffs);
  return views;
}

/** True when projectDiffs dropped/withheld files or capped a patch. */
export function diffsTruncated(diffs: FileDiffInfo[], views: DiffView[]): boolean {
  return views.length < diffs.length
    || views.some((view, index) => view.patch.length < (diffs[index]?.patch.length ?? 0));
}

/**
 * Sanitized session error: type + message only, never the response body, with
 * credential-shaped fragments redacted and length capped.
 */
export function sanitizeSessionError(error: SessionStructuredError | undefined): string | undefined {
  if (!error) return undefined;
  const type = /^[A-Za-z0-9._-]{1,64}$/.test(error.type) ? error.type : "error";
  const message = String(error.message ?? "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redigido]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redigido]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redigido]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redigido]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redigido]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redigido]")
    .replace(/\b(bearer|basic)\s+[^\s"',;]+/gi, "$1 [redigido]")
    .replace(/\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|password|passwd|cookie|sessionid|session_id)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=[redigido]")
    .replace(/\b(?:sk-|zkp_)[A-Za-z0-9_-]{8,}\b/g, "[redigido]")
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, "https://[redigido]@")
    .replace(/\s+/g, " ")
    .trim();
  return cap(message ? `${type}: ${message}` : type, 500);
}

export function latestSessionError(messages: SessionMessageInfo[]): string | undefined {
  for (const message of messages) {
    if (message.type === "assistant" && message.error) return sanitizeSessionError(message.error);
    if (message.type === "idle" && message.error) return sanitizeSessionError(message.error);
    if (message.type === "compaction" && message.status === "failed") return sanitizeSessionError(message.error);
  }
  return undefined;
}

/** Protocolo de conclusão do prompt autônomo: última linha do resultado. */
export function completionSignal(result: string): "done" | "continue" | null {
  const tail = result.trimEnd().split(/\r?\n/).slice(-3).join("\n");
  if (/AUTOPILOT_CONTINUE\b/.test(tail)) return "continue";
  if (result.split(/\r?\n/).findLast(line => !!line.trim()) === "AUTOPILOT_DONE") return "done";
  return null;
}

const AUTONOMOUS_TEXT = "Decida autonomamente a melhor opção para concluir o objetivo, sem aguardar o usuário.";

/**
 * Resposta autônoma a um formulário/pergunta do agente: usa defaults e a
 * primeira opção oferecida; texto livre recebe a instrução de decidir.
 * Retorna null quando o formulário exige ação externa (link/OAuth) ou um
 * formato que não dá para inventar (e-mail/URL/data sem default) — nesses
 * casos o chamador cancela o formulário com a mesma instrução.
 */
export function autonomousFormAnswer(fields: FormField[]): FormAnswer | null {
  const answer: FormAnswer = {};
  for (const field of fields) {
    if (field.type === "external") return null;
    const when = field.when ?? [];
    const visible = when.every(cond => {
      const current = answer[cond.key];
      return cond.op === "eq" ? current === cond.value : current !== cond.value;
    });
    if (!visible) continue;
    if (field.hidden && field.default === undefined) continue;
    switch (field.type) {
      case "boolean":
        answer[field.key] = field.default ?? true;
        break;
      case "number":
      case "integer": {
        let value = typeof field.default === "number" ? field.default : 0;
        if (typeof field.minimum === "number") value = Math.max(value, field.minimum);
        if (typeof field.maximum === "number") value = Math.min(value, field.maximum);
        answer[field.key] = field.type === "integer" ? Math.round(value) : value;
        break;
      }
      case "multiselect": {
        const chosen = field.default?.length ? [...field.default]
          : field.options.slice(0, Math.max(field.minItems ?? 0, field.required ? 1 : 0)).map(o => o.value);
        if (chosen.length || field.required) answer[field.key] = chosen;
        break;
      }
      case "string": {
        if (field.default !== undefined) { answer[field.key] = field.default; break; }
        if (field.options?.length) { answer[field.key] = field.options[0]!.value; break; }
        if (field.format || field.pattern) return null;
        let text = AUTONOMOUS_TEXT;
        if (field.maxLength && text.length > field.maxLength) text = text.slice(0, field.maxLength);
        if (field.minLength && text.length < field.minLength) text = text.padEnd(field.minLength, ".");
        answer[field.key] = text;
        break;
      }
    }
  }
  return answer;
}
