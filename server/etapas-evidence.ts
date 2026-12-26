import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import type { EtapaRequirement, EtapaStageRecord, MarkdownPosition } from "../shared/etapas";
import type { Evidence, ProjectRevision, Requirement } from "../shared/supervised";
import { markdownIndex } from "./etapas-markdown";
import { contained, redact, redactions, relativePath, sensitive } from "./supervised-files";
import { digest } from "./supervised-store";

export interface Page extends MarkdownPosition {
  id: string;
  revision: string;
  path: string;
  text: string;
  continuation?: string;
}
interface Source { path: string; text: string; revision: string; position?: MarkdownPosition }
export interface Citation { path: string; quote: string; pageId?: string; revision?: string }

export const evidenceExclusions = z.array(z.string().max(500).transform(path => relativePath(path)))
  .max(100).optional().describe("Dispensas do operador: caminhos relativos exatos, sem padrões; registradas com source=config.");

/** Offsets refer to the original, never to the shorter redacted representation. */
export function asPages(files: Source[], budgetChars: number) {
  return [...pageStream(files, budgetChars)];
}

/** Keep only a page and its lookahead. A credential may span several pages. */
export function* pageStream(files: Source[], budgetChars: number): Generator<Page> {
  if (!Number.isSafeInteger(budgetChars) || budgetChars < 2) throw new Error("Orçamento de página inválido.");
  for (const { path, text, revision, position } of files) {
    const offset = position?.start ?? 0;
    let previous: Page | undefined, line = position?.startLine ?? 1;
    const masks = redactions(text);
    let mask = masks.next().value;
    for (let a = 0; a < text.length;) {
      let b = Math.min(a + budgetChars, text.length);
      if (b < text.length) {
        const newline = text.slice(a, b).lastIndexOf("\n");
        if (newline >= 0) b = a + newline + 1;
        if (/[\uD800-\uDBFF]/.test(text[b - 1]) && /[\uDC00-\uDFFF]/.test(text[b])) b--;
        if (text[b - 1] === "\r" && text[b] === "\n" && b > a + 1) b--;
      }
      const start = offset + a, end = offset + b;
      const id = digest(JSON.stringify([path, start, end, revision]));
      if (previous) {
        previous.continuation = id;
        yield previous;
      }
      const raw = text.slice(a, b);
      let safe = "", cursor = a;
      while (mask && mask.start < b) {
        if (mask.start >= a) safe += text.slice(cursor, mask.start) + mask.value;
        cursor = mask.end;
        if (cursor > b) break;
        mask = masks.next().value;
      }
      safe += text.slice(cursor, b);
      const next = line + (raw.match(/\r\n?|\n/g)?.length ?? 0);
      previous = { id, revision, path, start, end, startLine: line, endLine: next - Number(/[\r\n]$/.test(raw)),
        text: safe };
      line = next;
      a = b;
    }
    if (previous) yield previous;
  }
}

export function citedPage(c: Citation, deliveredPages: Page[], revision: string, approval = true) {
  if (!c.quote.trim() || (approval && !c.pageId) || (c.revision && c.revision !== revision)) return;
  return deliveredPages.find(p => p.revision === revision && p.path === c.path
    && (c.pageId === undefined || p.id === c.pageId) && redact(p.text).includes(c.quote));
}
export function validateCitation(c: Citation, deliveredPages: Page[], revision: string, approval = true) {
  return !!citedPage(c, deliveredPages, revision, approval);
}

type Change = { path: string; kind: "added" | "modified" | "deleted" | "renamed"; from?: string };
export function changeSet(baseline: ProjectRevision | undefined, current: ProjectRevision, workspace: string, original?: string) {
  const before = baseline?.files ?? {};
  const changes: Change[] = [];
  const removed = new Map<string, string[]>();
  for (const [path, file] of Object.entries(before)) {
    if (Object.hasOwn(current.files, path)) continue;
    if (sensitive(path)) { changes.push({ path, kind: "deleted" }); continue; }
    if (!removed.has(file.hash)) removed.set(file.hash, []);
    removed.get(file.hash)!.push(path);
  }
  const paths = Object.keys(current.files);
  for (const path of paths) {
    const { hash } = current.files[path];
    if (before[path]?.hash === hash) continue;
    const from = !sensitive(path) && !Object.hasOwn(before, path) && removed.get(hash)?.pop();
    changes.push(from ? { path, kind: "renamed", from } :
      { path, kind: Object.hasOwn(before, path) ? "modified" : "added" });
  }
  for (const group of removed.values()) for (const path of group) changes.push({ path, kind: "deleted" });
  function read(path: string, previous = false) {
    const root = previous ? original : workspace;
    const inventory = previous ? before : current.files;
    if (!root || sensitive(path) || !Object.hasOwn(inventory, path)) return;
    // A stat precedes allocation. Never read growth past the inventoried size.
    const { size, hash } = inventory[path];
    if (!size || size > 1_048_576) return;
    const fd = openSync(contained(root, path), "r");
    try {
      if (fstatSync(fd).size !== size) return;
      const bytes = Buffer.allocUnsafe(size);
      for (let at = 0; at < size;) {
        const n = readSync(fd, bytes, at, Math.min(size - at, 65_536), at);
        if (!n || bytes.subarray(at, at + n).includes(0)) return;
        at += n;
      }
      if (digest(bytes) === hash) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } finally { closeSync(fd); }
  }
  return { revision: current.hash, paths, changes, read };
}

export const MAX_PAGE_REQUEST_IDS = 12;
export const MAX_RECOVERABLE_PAGE_REQUEST_IDS = 120;
export const contextProtocol = `Protocolo v2: escolha UMA resposta: parecer no contrato do verificador OU apenas {"version":2,"needsPages":["id"]} para solicitar contexto. needsPages aceita de 1 a ${MAX_PAGE_REQUEST_IDS} IDs únicos do índice, cada um com 64 hexadecimais minúsculos. Para avançar, solicite somente o valor opaco nextIndex dentro do array; nunca escreva a palavra nextIndex como ID. Páginas entregues e pendências aparecem marcadas no material. Não aprove enquanto houver trechos ou índice pendentes.`;
export const contextLimit = "Limite de leituras complementares sem ganho atingido.";
export const pageRequest = z.object({ version: z.literal(2).optional(),
  needsPages: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(MAX_PAGE_REQUEST_IDS) }).strict();

export function requestProgress(request: string[], delivery: Delivery, previous = { rounds: 0, noGain: 0 }, limit = 2) {
  if (delivery.nextIndex && request.length === 1 && request[0] === delivery.nextIndex) {
    return { rounds: previous.rounds, noGain: 0, pause: false, indexOffset: delivery.nextOffset! };
  }
  const delivered = new Set(delivery.pages.map(p => p.id));
  const available = new Set(delivery.available.map(p => p.id));
  if (request.some(id => !available.has(id) && !delivered.has(id))) throw new Error("Página fora do índice entregue.");
  const noGain = request.every(id => delivered.has(id)) ? previous.noGain + 1 : 0;
  const rounds = previous.rounds + 1;
   return { rounds, noGain, pause: noGain >= (limit || 2) || rounds > 6, indexOffset: 0 };
}

/** Recovery-only parser. The ordinary pageRequest schema remains capped at 12. */
export function recoverPageRequest(raw: string, delivery: Delivery) {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw.trim());
  const body = fenced?.[1] ?? raw.trim();
  if (Buffer.byteLength(body, "utf8") > 32_000) throw new Error("Pedido de páginas acima do limite recuperável.");
  assertJsonWithoutDuplicateKeys(body);
  let value: unknown;
  try { value = JSON.parse(body); } catch { throw new Error("Pedido de páginas não é JSON puro."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Pedido de páginas inválido.");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !["version", "needsPages"].includes(key))
    || (record.version !== undefined && record.version !== 2)
    || !Array.isArray(record.needsPages) || record.needsPages.length === 0
    || record.needsPages.length > MAX_RECOVERABLE_PAGE_REQUEST_IDS
    || record.needsPages.some(id => typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id))) {
    throw new Error("Pedido de páginas incompatível com o formato recuperável.");
  }
  const unique = [...new Set(record.needsPages as string[])];
  if (delivery.nextIndex && unique.length === 1 && unique[0] === delivery.nextIndex) return unique;
  if (delivery.nextIndex && unique.includes(delivery.nextIndex)) throw new Error("Cursor misturado com IDs de página.");
  const available = new Set([...delivery.available.map(page => page.id), ...delivery.pages.map(page => page.id)]);
  if (unique.some(id => !available.has(id))) throw new Error("Página solicitada fora do índice desta revisão.");
  return unique;
}

function assertJsonWithoutDuplicateKeys(text: string) {
  let at = 0;
  let nodes = 0;
  const whitespace = () => { while (/\s/.test(text[at] ?? "")) at++; };
  const string = () => {
    const start = at++;
    while (at < text.length) {
      if (text[at] === "\\") { at += 2; continue; }
      if (text[at++] === '"') return JSON.parse(text.slice(start, at)) as string;
    }
    throw new Error("JSON truncado.");
  };
  const value = (depth = 0) => {
    if (depth > 64 || ++nodes > 2_000) throw new Error("Pedido de páginas JSON complexo demais.");
    whitespace();
    if (text[at] === "{") {
      at++; whitespace();
      const keys = new Set<string>();
      if (text[at] === "}") { at++; return; }
      for (;;) {
        whitespace();
        if (text[at] !== '"') throw new Error("Chave JSON inválida.");
        const key = string();
        if (keys.has(key)) throw new Error("Chave JSON duplicada.");
        keys.add(key); whitespace();
        if (text[at++] !== ":") throw new Error("Objeto JSON inválido.");
        value(depth + 1); whitespace();
        if (text[at] === "}") { at++; return; }
        if (text[at++] !== ",") throw new Error("Objeto JSON inválido.");
      }
    }
    if (text[at] === "[") {
      at++; whitespace();
      if (text[at] === "]") { at++; return; }
      for (;;) {
        value(depth + 1); whitespace();
        if (text[at] === "]") { at++; return; }
        if (text[at++] !== ",") throw new Error("Array JSON inválido.");
      }
    }
    if (text[at] === '"') { string(); return; }
    const primitive = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(at));
    if (!primitive) throw new Error("Valor JSON inválido.");
    at += primitive[0].length;
  };
  value(); whitespace();
  if (at !== text.length) throw new Error("Dados após o objeto JSON.");
}

type Omission = { path: string; reason: string; source: "config" | "capture" };
export interface Delivery {
  pages: Page[];
  available: Pick<Page, "id" | "path" | "start" | "end">[];
  nextIndex?: string;
  nextOffset?: number;
  indexTruncated: boolean;
  unindexedFiles: number;
  omissions: Omission[];
  requiredExcerpts: string[];
  counts: { requested: number; captured: number; omitted: number; pending: number; waived: number };
}

export function completeDelivery(delivery: Delivery, revision: string) {
  const delivered = new Set(delivery.pages.filter(p => p.revision === revision).map(p => p.id));
  return delivery.counts.pending === 0 && delivery.unindexedFiles === 0 && delivery.indexTruncated === false && !delivery.nextIndex
    && !delivery.omissions.some(o => o.source !== "config") && delivery.requiredExcerpts.every(id => delivered.has(id));
}

/** Collect text within budget, independently of the number of files. The cursor
 * advances over omitted metadata, never over model-supplied paths or offsets. */
export function collector(options: {
  revision: string; budget: number; indexBudget: number; indexOffset?: number;
  needsPages?: string[]; evidenceExclusions?: string[];
}) {
  const wanted = new Set(options.needsPages);
  const exclusions = new Set(options.evidenceExclusions);
  const required = new Set<string>(), seen = new Set<string>();
  const pages: Page[] = [], available: Delivery["available"] = [], omissions: Omission[] = [];
  const queues: { page: Page; cost: number }[][] = [[], []];
  const used = [0, 0];
  const offset = options.indexOffset ?? 0;
  let remaining = options.budget, indexRoom = options.indexBudget, omitted = 0, truncated = false;
  function omit({ id, path, start, end }: Page) {
    if (omitted++ < offset || truncated) return;
    const entry = { id, path, start, end };
    const cost = JSON.stringify(entry).length + 2;
    if (cost > options.indexBudget) throw new Error("Entrada do índice excede o orçamento.");
    if (cost > indexRoom) { truncated = true; return; }
    indexRoom -= cost;
    available.push(entry);
  }
  function missing(path: string, reason: string) {
    omissions.push({ path: redact(path), reason, source: "capture" });
  }
  function excluded(path: string) {
    if (!exclusions.has(path.replaceAll("\\", "/"))) return false;
    omissions.push({ path: redact(path), source: "config", reason: "Dispensa explícita do operador" });
    return true;
  }
  function offer(page: Page, mandatory = false, indexOnly = false) {
    if (seen.has(page.id)) {
      if (page.path !== "@objetivo") missing(page.path, "Identidade de página duplicada");
      return;
    }
    seen.add(page.id);
    const cost = JSON.stringify(page).length + 1;
    if (mandatory) required.add(page.id);
    const requested = wanted.has(page.id);
    const rank = mandatory ? 0 : 1;
    if (!requested && (indexOnly || used[rank] + cost > options.budget)) { omit(page); return; }
    // Detach slices so a small selected excerpt doesn't retain a large parent string.
    page.text = Buffer.from(page.text, "utf16le").toString("utf16le");
    if (requested) {
      if (cost > remaining) throw new Error("Páginas solicitadas excedem o orçamento.");
      remaining -= cost;
      pages.push(page);
      wanted.delete(page.id);
    } else {
      queues[rank].push({ page, cost });
      used[rank] += cost;
    }
  }
  function finish(unindexedFiles = 0): Delivery {
    if (wanted.size) throw new Error("Página indisponível nesta revisão.");
    for (const queue of queues) for (const { page, cost } of queue) {
      if (cost > remaining) { omit(page); continue; }
      pages.push(page);
      remaining -= cost;
    }
    const delivered = new Set(pages.map(p => p.id));
    const requiredExcerpts = [...required];
    const waived = omissions.filter(o => o.source === "config").length;
    const missing = omissions.length - waived + unindexedFiles;
    const nextOffset = offset + available.length;
    const counts = { requested: seen.size + missing + waived, captured: pages.length, waived,
      omitted: omitted + missing, pending: requiredExcerpts.filter(id => !delivered.has(id)).length + missing + Number(truncated) };
    return { pages, available, omissions, counts, requiredExcerpts, unindexedFiles, indexTruncated: truncated,
      ...(truncated ? { nextOffset, nextIndex: digest(`index:${options.revision}:${nextOffset}`) } : {}) };
  }
  return { offer, excluded, missing, finish, reserved: () => used[0],
    canStop: () => truncated && wanted.size === 0 };
}

/** Store only selected text and a bounded index. Never assemble a project-sized string. */
export function selectForReview(input: {
  changeSet: ReturnType<typeof changeSet>; document: string; requirements: (Requirement | EtapaRequirement)[];
  stage?: EtapaStageRecord; validationEvidence: Evidence[]; budget: number; needsPages?: string[];
  evidenceExclusions?: string[]; indexOffset?: number;
}) {
  const { changeSet: set, stage, document } = input;
  const { revision } = set;
  const capture = collector({ ...input, revision, indexBudget: 48_000 });
  const own = input.requirements.filter(r => !stage || stage.requirementIds.includes(r.id) || r.kind === "constraint");
  const adjacent = input.requirements.filter(r => "stageId" in r && stage?.dependsOn.includes(r.stageId));
  let index: ReturnType<typeof markdownIndex> | undefined;
  for (const r of [...own, ...adjacent]) {
    const position = "position" in r ? r.position : (index ??= markdownIndex(document)).locate(r.source);
    if (!position || document.slice(position.start, position.end) !== r.source) throw new Error("Origem de requisito inválida.");
    for (const p of pageStream([{ path: "@objetivo", text: r.source, position, revision }], 12_000)) capture.offer(p, true);
  }
  const focus = own.map(r => `${r.source} ${r.acceptance}`).join("\n");
  const dependencies = adjacent.map(r => `${r.source} ${r.acceptance}`).join("\n");
  const changed = new Map(set.changes.map(c => [c.path, c]));
  const candidates = [...set.paths, ...set.changes.filter(c => c.kind === "deleted").map(c => c.path)];
  const related = new Set(set.changes.map(c => c.path.split("/").at(-1)!.split(".")[0]));
  const ranked = candidates.reverse().map(path => {
    const name = path.split("/").at(-1)!;
    const test = /(?:^|[./_-])(tests?|spec|__tests__)(?:[./_-]|$)/i.test(path);
    const contract = dependencies.includes(name);
    const score = focus.includes(name) ? 0 : changed.has(path) ? 1 :
      test ? 2 : contract || /contract|interface|types|shared/i.test(path) ? 3 : 4;
    return { path, score, mandatory: score <= 1 || contract || (test && related.has(name.split(".")[0])) };
  }).sort((a, b) => a.score - b.score);
  const pageSize = Math.max(512, Math.min(12_000, Math.floor((input.budget - capture.reserved()) / Math.max(1, ranked.filter(r => r.mandatory).length)) - 600));
  const lastRequired = ranked.findLastIndex(r => r.mandatory);
  let unindexedFiles = 0;
  for (const [i, { path, mandatory }] of ranked.entries()) {
    // Stop before opening unrelated sources once this index window is full.
    // The continuation replays the same ordering against the same revision.
    if (i > lastRequired && capture.canStop()) {
      unindexedFiles += ranked.length - i;
      break;
    }
    const change = changed.get(path);
    if (capture.excluded(path)) continue;
    if (sensitive(path)) {
      if (change) capture.missing(path, "Arquivo sensível");
      continue;
    }
    const oldPath = change?.from ?? path;
    let before: string | undefined, after: string | undefined;
    try {
      before = change && change.kind !== "added" ? set.read(oldPath, true) : undefined;
      after = set.read(path);
    } catch { /* Fail closed below on unreadable or non-UTF-8 input. */ }
    if (!(change?.kind === "deleted" ? before : after)) {
      if (change || mandatory) capture.missing(path, "Fonte ausente, vazia, binária, ilegível ou maior que 1 MiB");
      else unindexedFiles++;
      continue;
    }
    let firstChange = 0;
    if (before && after && change?.kind === "modified") {
      while (firstChange < before.length && before[firstChange] === after[firstChange]) firstChange++;
    }
    for (const previous of [false, true]) {
      const text = previous ? before : after;
      if (!text) continue;
      const target = change?.kind === "modified" && before ? Math.min(firstChange, text.length - 1) : text.length - 1;
      for (const page of pageStream([{ path: previous ? `@anterior/${oldPath}` : path, text, revision }], pageSize)) {
        capture.offer(page, mandatory && (!previous || change?.kind === "deleted") && page.start <= target && target < page.end);
      }
    }
  }
  const expected = new Set(own.flatMap(r => r.caseNames ?? []));
  const evidence = input.validationEvidence.map(({ output, cases, ...e }) => ({
    ...e, command: redact(e.command), cases: cases.filter(c => c.status === "failed" || expected.has(c.name)).slice(0, 200),
    caseCount: cases.length, tail: redact(output).slice(-1000),
  }));
  return { revision, ...capture.finish(unindexedFiles), evidence, changes: set.changes };
}
