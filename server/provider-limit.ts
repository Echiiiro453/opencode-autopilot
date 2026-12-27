import type { SessionMessageInfo, SessionStructuredError, SessionMessagesResponse } from "@opencode/client";
import type { Task } from "../shared/types";

export type ProviderLimit = { kind: "quota" | "rate" | "auth"; retryAfterMs?: number };
export class ProviderBlocked extends Error {
  constructor(readonly limit: ProviderLimit) { super("Limite do provedor"); }
}

export function cycleId(task: Task) {
  return `msg_autopilot_${task.id.replaceAll("-", "")}_${task.attempt}_${task.cycles ?? 0}`;
}

// The SDK returns newest first. Stop at the first terminal turn boundary.
// Never classify from assistant text, tool output, previous turns or raw HTTP bodies.
export async function terminalTurn(first: SessionMessagesResponse, task: Task,
  read: (cursor: string) => Promise<SessionMessagesResponse>) {
  const seen = new Set<string>();
  const messages: SessionMessageInfo[] = [];
  let page = first;
  for (;;) {
    for (const item of page.data) {
      if (item.type === "user") {
        const expected = task.supervisionRole || !task.cycleSent ? task.promptId : cycleId(task);
        if (!expected || item.id !== expected) return { turnUnconfirmed: true };
        return { providerLimit: currentLimit([...messages, item], task) };
      }
      if (item.type === "idle" || item.type === "assistant" || item.type === "compaction") {
        // Keep only terminal metadata while paging through large tool responses.
        messages.push(item.type === "assistant" ? { ...item, content: [] } : item);
      }
    }
    const cursor = page.cursor?.next;
    if (!cursor || seen.has(cursor) || seen.size >= 19) return { turnUnconfirmed: true };
    seen.add(cursor);
    page = await read(cursor);
  }
}

export function currentLimit(messages: SessionMessageInfo[], task: Task): ProviderLimit | undefined {
  let failure: ProviderLimit | undefined;
  let lastResponse = false;
  let terminal = false;
  for (const item of messages) {
    if (item.type === "user") {
      if (!failure) return;
      const expected = task.supervisionRole || !task.cycleSent ? task.promptId : cycleId(task);
      if (!expected || item.id !== expected) return;
      return failure;
    }
    if (item.type === "idle") {
      if (terminal || item.outcome !== "failed") return;
      terminal = true;
      if (item.error) failure = classifyLimit(item.error);
    }
    if (!lastResponse && (item.type === "assistant" || item.type === "compaction")) {
      lastResponse = true;
      if (item.type === "compaction" && item.status !== "failed") continue;
      if (!item.error) continue;
      const candidate = classifyLimit(item.error);
      if (candidate && failure?.kind !== "auth") {
        if (candidate.kind === "auth" || !failure) failure = candidate;
        else failure = {
          kind: candidate.kind === "quota" ? "quota" : failure.kind,
          retryAfterMs: Math.max(candidate.retryAfterMs ?? 0, failure.retryAfterMs ?? 0) || undefined,
        };
      }
    }
  }
}

export function classifyLimit(error: SessionStructuredError): ProviderLimit | undefined {
  const description = (error.type + " " + error.message.slice(0, 512)).toLowerCase().replace(/[_-]+/g, " ");
  if (error.status === 401 || error.status === 403 || /invalid api key|authentication failed/.test(description))
    return { kind: "auth" };
  const quota = /insufficient quota|quota (?:has been |is )?(?:exhausted|exceeded|depleted|reached)|exceeded (?:your |the )?(?:current )?quota|(?:cota|quota) (?:esgotada|excedida)|usage limit (?:reached|exceeded)|insufficient credits|credit balance is too low|billing hard limit/.test(description);
  if (!quota && error.status !== 429 && !/rate limit|too many requests/.test(description)) return;
  const ms = error.retryAfterMs;
  return { kind: quota ? "quota" : "rate",
    ...(ms && Number.isSafeInteger(ms) && ms > 0 ? { retryAfterMs: ms } : {}) };
}

export function waitPlan(task: Task, limit: ProviderLimit, phase: "execution" | "verification", automatic: boolean) {
  const count = (task.providerFailures ?? 0) + 1;
  const label = limit.kind === "auth" ? "Acesso recusado pelo provedor"
    : limit.kind === "quota" ? "Cota do provedor esgotada" : "Limite temporário do provedor";
  const minimum = (limit.kind === "rate" ? [1, 3, 10, 30] : [5, 15, 30, 60])[count - 1];
  const delay = Math.max(limit.retryAfterMs ?? 0, (minimum ?? 0) * 60_000);
  const canWait = automatic && limit.kind !== "auth" && minimum !== undefined && delay <= 7 * 86400_000;
  const eligible = Date.now() + delay;
  const expired = task.maxRuntimeMinutes > 0 && task.startedAt && eligible >= task.startedAt + task.maxRuntimeMinutes * 60000;
  const exhausted = phase === "execution" && !!task.maxCycles && (task.cycles ?? 0) >= task.maxCycles;
  const until = canWait && !expired && !exhausted ? eligible : undefined;
  const reason = until
    ? `${label}. ${phase === "verification" ? "Revisão" : "Execução"} em espera. Retomada automática a partir de ${new Date(until).toISOString()} (${count}/4).`
    : `${label}. ${limit.kind === "auth" ? "Confira o acesso." : canWait && expired ? "A espera excede o prazo autorizado."
      : canWait && exhausted ? "Limite de ciclos atingido." : "Confira a disponibilidade antes de retomar."} Sessão preservada.`;
  return { providerFailures: count, providerWait: until ? { phase, until, kind: limit.kind, count } : undefined, reason };
}
