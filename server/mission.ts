import { lstatSync } from "node:fs";
import type { Task } from "../shared/types";
import type { ProjectRevision } from "../shared/supervised";
import type { Store } from "./store";
import { changeSet } from "./etapas-evidence";
import { protectedDiffPath } from "./diff-privacy";
import { contained, redact, relativePath } from "./supervised-files";
import { hashText, validationPolicy } from "./resume-plan";
import { HttpError } from "./errors";

type Item = { id: string; title: string; paths: string[] };
type Source = { path: string; anchors: string[] };
export type Finding = { id: string; status: "met" | "gap" | "evidence"; refs: number[] };
type Row = { id: string; status: Finding["status"]; binding: string; count: number };
type Entry = { round: number; cycle: number; signature: string; evidence: string; rows: Row[] };
type Base = { path: string; hash: string; lines: string[] };
type Book = { key: string; started: number; base: Base[]; history: Entry[] };
type Material = { path: string; text: string; body: string };
export type Mission = {
  items: Item[]; sources: Material[]; instruction: string; book: Book; bindings: string[];
  evidence: string;
};
const fail = (message: string): never => { throw new HttpError(400, message); };
const digest = (v: unknown) => hashText(JSON.stringify(v));

export function parseRules(rules: string, task: Task) {
  const files = new Map<string, Source>();
  const items: Item[] = [];
  if (!rules.trim() || rules.length > 6000 || redact(rules) !== rules)
    return fail("Confira os requisitos e retire dados privados.");
  for (const line of rules.split(/\r?\n/).filter(s => s.trim())) {
    const [title, ...fields] = line.split("|").map(s => s.trim());
    if (!title || title.length > 160 || !fields.length || items.length >= 12 || items.some(i => i.title === title))
      return fail("Use até 12 títulos distintos, cada um seguido por | e pelo menos um arquivo.");
    const paths: string[] = [];
    for (const field of fields) {
      const [path, words = "", ...extra] = field.split("#").map(s => s.trim());
      if (!/^[a-z0-9_-][a-z0-9_./-]{0,220}\.(py|ts|tsx|js|jsx|mjs|cjs|go|rs|java|cs|c|cpp|h|rb|php|swift|kt|md)$/i.test(path)
        || extra.length || relativePath(path) !== path || protectedDiffPath(path)
        || path.split("/").some(x => x.startsWith(".") || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(x))
        || [...(task.runtimePolicy?.paths ?? []), ...(task.runtimePolicy?.critical ?? []),
          ...(task.evidenceExclusions ?? [])].some(x => x.toLowerCase() === path.toLowerCase()))
        return fail("Use apenas arquivos de código ou Markdown públicos, relativos e sem curingas.");
      const anchors = words.split(",").map(s => s.trim()).filter(Boolean);
      if (anchors.some(s => !/^[a-zA-Z0-9_.-]{2,72}$/.test(s)))
        return fail("Use nomes de funções ou identificadores simples após #.");
      const combined = [...new Set([...(files.get(path)?.anchors ?? []), ...anchors])];
      if (combined.length > 6) return fail("Use até seis termos por arquivo.");
      files.set(path, { path, anchors: combined });
      paths.push(path);
    }
    items.push({ id: "R" + (items.length + 1), title, paths: [...new Set(paths)] });
  }
  if (files.size > 12) return fail("Limite de 12 arquivos distintos por missão.");
  return { items, files: [...files.values()] };
}

function key(task: Task) {
  const block = task.instructionsQueue?.find(i => i.status === "running")
    ?? task.instructionsQueue?.findLast(i => i.status === "completed");
  return digest([task.id, task.workspace, task.attempt, task.objective, task.instructionsMarkdown,
    block?.id, block?.text, task.missionRules, task.verifierModel, task.validationCommand,
    validationPolicy(task), task.evidenceExclusions]);
}
function load(store: Store, task: Task): Book | undefined {
  const row = store.db.prepare("SELECT data FROM mission_books WHERE task_id=?").get(task.id) as {data:string}|undefined;
  if (!row) return;
  const saved: Book = JSON.parse(row.data);
  return saved.key === key(task) ? saved : undefined;
}
export function saveBook(store: Store, task: Task, book: Book) {
  if (book.key !== key(task)) throw new Error("A missão mudou durante a revisão.");
  store.db.prepare("INSERT OR REPLACE INTO mission_books(task_id,data) VALUES (?,?)").run(task.id, JSON.stringify(book));
}
export function missionOverview(store: Store, task: Task) {
  if (!task.missionRules) return { history: [] };
  const book = load(store, task);
  return { started: book?.started, history: (book?.history ?? []).map(h => ({
    cycle: h.cycle, round: h.round, rows: h.rows.map(({ id, status, count }) => ({id,status,count})),
  })) };
}

// Line fingerprints stay in SQLite. Only current, verified excerpts may be sent.
function fingerprints(lines: string[]) {
  return lines.length <= 30000 ? lines.map(line => hashText(line)) : [];
}
function excerpt(lines: string[], anchors: string[], changed: number, cap: number) {
  const locations = anchors.map(word => {
    const term = word.toLowerCase();
    const hits = lines.flatMap((s,i) => s.toLowerCase().includes(term) ? [i] : []);
    return hits.find(i => /^\s*(?:async )?(?:def |function |class |it\(|test\()/.test(lines[i])) ?? hits.at(-1) ?? -1;
  });
  const missing = anchors.filter((_,i) => locations[i] < 0);
  const points = [...new Set([changed, ...locations].filter(i => i >= 0 && i < lines.length))];
  if (!points.length) points.push(0);
  const per = Math.floor(cap / points.length);
  const emitted = new Set<number>();
  const pieces: string[] = [];
  for (const point of points) {
    let size = 0;
    for (let n = Math.max(0,point-2); n < lines.length; n++) {
      if (emitted.has(n)) continue;
      const line = lines[n].length > 700 ? lines[n].slice(0,700) + " […]" : lines[n];
      if (line.length + size > per) break;
      if (!emitted.has(n-1) || !size) pieces.push(`[… L${n+1} …]`);
      emitted.add(n); pieces.push(line); size += line.length + 1;
    }
  }
  return {body: pieces.join("\n"), missing, emitted};
}

// Older paused tasks kept the structured vote only in the book. Never infer
// a defect from free-form prose or carry a decision over to another round.
export function pendingProof(store: Store, task: Task): string[] {
  if (!task.missionRules || task.verifier?.verdict !== "rejected") return [];
  const last = load(store,task)?.history.at(-1);
  if (!last || last.cycle !== (task.cycles ?? 0) || last.round !== task.verifier.rounds
    || last.rows.some(r => r.status === "gap")) return [];
  return last.rows.filter(r=>r.status === "evidence").map(r=>r.id);
}

// Select other hits, assertions, and the continuation of a clipped function.
// Only look at redacted lines from the same verified, explicitly allowed file.
function expand(lines: string[], seen: Set<number>, anchors: string[], titles: string[], limit: number) {
  const words = [...new Set(titles.join(" ").toLowerCase().match(/[a-z0-9_]{5,}/g) ?? [])].slice(0,32);
  const terms = anchors.map(s=>s.toLowerCase());
  const candidates: {index:number; rank:number}[] = [];
  for (let i=0; i<lines.length; i++) {
    if (seen.has(i) || !lines[i].trim()) continue;
    const s=lines[i].toLowerCase();
    const hit=terms.some(t=>s.includes(t));
    const test=/^\s*(?:async )?(?:def test_|test\(|it\(|function test)/.test(s);
    const assertion=/\b(assert\w*|expect|should)\b/.test(s);
    const rank=(hit?8:0)+(test?4:0)+(assertion?2:0)+(seen.has(i-1)?3:0)
      +(words.some(w=>s.includes(w))?3:0);
    if (rank) candidates.push({index:i,rank});
  }
  candidates.sort((a,b)=>b.rank-a.rank || a.index-b.index);
  const out:string[]=[];
  let room=limit;
  for (const {index} of candidates.slice(0,512)) {
    if (room < 120) break;
    if (seen.has(index)) continue;
    const start=Math.max(0,index-4);
    let contiguous=false, used=0;
    for (let n=start;n<lines.length && n<index+60;n++) {
      if (seen.has(n)) { contiguous=false; continue; }
      const line=lines[n].length>700 ? lines[n].slice(0,700)+" […]" : lines[n];
      const piece=(contiguous ? "" : "[… L"+(n+1)+" …]\n")+line+"\n";
      if (piece.length>room || used+piece.length>3200) break;
      out.push(piece);
      seen.add(n); contiguous=true; room-=piece.length; used+=piece.length;
    }
  }
  return out.join("").trim();
}

export function prepareMission(store: Store, task: Task, root: string, inventory: ProjectRevision,
  focusIds: string[] = task.verifier?.evidenceFocus ?? []): Mission | undefined {
  if (!task.missionRules) return;
  const { items, files } = parseRules(task.missionRules, task);
  const saved = load(store, task);
  const book: Book = saved ?? { key: key(task), started: Date.now(), base: [], history: [] };
  const read = changeSet(undefined, inventory, root).read;
  const sources: Material[] = [];
  const focusItems = items.filter(item => focusIds.includes(item.id));
  const focusPaths = new Set(focusItems.flatMap(item=>item.paths));
  const extraLimit = Math.min(12000, Math.floor(48000 / Math.max(1,focusPaths.size)));
  const cumulative: string[] = [];
  const cap = Math.min(12000, Math.floor(78000 / files.length));
  let bytes = 0;
  for (const {path, anchors} of files) {
    const meta = inventory.files[path];
    if (!meta || !Object.hasOwn(inventory.files,path) || (bytes += meta.size) > 6_291_456)
      return fail("Fonte da missão ausente ou acima do limite de leitura. Confira Progresso.");
    const target = contained(root,path);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_048_576)
      return fail("A fonte deve ser um arquivo regular de até 1 MiB sem links.");
    const text = read(path);
    if (!text) return fail("Fonte vazia, binária ou divergente da revisão. Confira Progresso.");
    const lines = redact(text).split(/\r?\n/);
    const base = book.base.find(f => f.path === path);
    if (!saved) book.base.push({path,hash:meta.hash,lines:fingerprints(lines)});
    let change = "igual à base monitorada", focus = -1;
    if (base && base.hash !== meta.hash) {
      change = "alterado desde a base monitorada";
      const now = fingerprints(lines);
      if (base.lines.length && now.length) {
        let start = 0, end = 0;
        while (start < now.length && now[start] === base.lines[start]) start++;
        while (end < Math.min(now.length,base.lines.length)-start && now.at(-1-end) === base.lines.at(-1-end)) end++;
        if (start !== now.length || start !== base.lines.length) {
          focus = Math.min(start, now.length - 1);
          change += ` · bloco entre prefixo e sufixo comuns começa em L${start+1}, antes ${base.lines.length-start-end} linha(s), agora ${now.length-start-end}`;
        }
      }
    }
    const { body, missing, emitted } = excerpt(lines,anchors,focus,cap);
    if (!body.trim() || !body.split("\n").some(s=>s.trim() && !s.startsWith("[… L"))) return fail("Trecho de código insuficiente. Confira os termos na aba Progresso.");
    cumulative.push(`${path} · ${change}`);
    sources.push({ path:"@fonte/"+path, body,
      text:`Fonte atual conferida contra o inventário. Recorte parcial de ${path}. Termos ausentes: ${missing.join(", ") || "nenhum"}.\n${body}` });
    if (focusPaths.has(path)) {
      const titles = focusItems.filter(i=>i.paths.includes(path)).map(i=>i.title);
      const extra = expand(lines,emitted,anchors,titles,extraLimit);
      if (extra) sources.push({path:"@extra/"+path,body:extra,text:extra});
    }
  }
  const bindings = items.map(item => digest(item.paths.map(path => [path,inventory.files[path].hash])));
  const matrix = items.map((item,i) => {
    const previous = book.history.at(-1)?.rows.find(r => r.id === item.id);
    const prior = !previous ? "sem parecer" : previous.binding === bindings[i] ? previous.status : "fontes alteradas, rever";
    return `${item.id} · ${item.title} · fontes ${item.paths.map(p=>"@fonte/"+p).join(", ")} · histórico: ${prior}`;
  });
  const instruction = [
    "Matriz de revisão. Os estados antigos são pistas. Confira TODAS as exigências atuais, inclusive as do objetivo fora da matriz. Nenhuma aprovação é herdada.",
    "O identificador da revisão é emitido pelo Autopilot. Não exija que um relatório dentro da árvore contenha a identidade da própria árvore. Saídas observadas nesta revisão estão em validacao.txt e casos.txt. Relatos do agente não substituem essas provas.",
    'Em todo parecer inclua também "checks":[{"id":"R1","status":"met","refs":[0]}] com uma entrada por requisito. refs são índices a partir de zero no array references. Use met quando comprovado, gap para defeito concreto, evidence para prova ausente. Cada met exige uma referência literal de código da fonte @fonte correspondente com pageId. Para aprovar, todos met e uma referência à saída da validação. Se houver apenas evidência faltante, especifique trecho ou comando necessário. Não peça outra documentação para substituir uma prova.',
    ...(focusItems.length ? [
      "Confira em especial " + focusItems.map(i=>i.id).join(", ") + ". Páginas @extra/ são trechos adicionais da mesma fonte e também valem como citação para o item associado. Use o caminho exato do cabeçalho. Nenhum trecho garante aprovação."
    ] : []),
    ...matrix, "Comparação cumulativa a partir da ativação da matriz", ...cumulative,
  ].join("\n");
  return {items, sources, instruction, book, bindings, evidence: digest(bindings)};
}

export function verifyMatrix(mission: Mission, vote: {
  approved:boolean; checks?:Finding[]; references:{path:string;quote:string;pageId?:string}[];
}) {
  const checks = vote.checks ?? [];
  if (checks.length !== mission.items.length || new Set(checks.map(c=>c.id)).size !== checks.length)
    throw new Error("Matriz incompleta ou duplicada.");
  for (const item of mission.items) {
    const row = checks.find(c=>c.id===item.id);
    if (!row || row.refs.some(n=>!vote.references[n])) throw new Error("Requisito ou referência inválida.");
    if (vote.approved && row.status !== "met") throw new Error("Requisito ainda pendente.");
    if (row.status === "met" && !row.refs.some(n => {
      const ref = vote.references[n];
      return ref.pageId && !/\[… L\d+ …\]|\[REDACTED\]/i.test(ref.quote) && item.paths.some(p=>ref.path==="@fonte/"+p || ref.path==="@extra/"+p)
        && ref.quote.trim().length >= 6 && mission.sources.some(s=>s.path===ref.path && s.body.includes(ref.quote));
    })) throw new Error("Falta uma citação de fonte do requisito.");
  }
  if (vote.approved && !vote.references.some(ref=>ref.pageId && ref.quote.trim().length >= 4 && ["validacao.txt","casos.txt"].includes(ref.path)))
    throw new Error("Falta a citação da validação do Autopilot.");
}

export function rememberVote(store: Store, task: Task, mission: Mission, checks: Finding[]) {
  const rows = mission.items.map((item,i) => {
    const check = checks.find(c=>c.id===item.id)!;
    return {id:item.id,status:check.status,binding:mission.bindings[i],count:new Set(check.refs).size};
  });
  const entry: Entry = { round:task.verifier!.rounds, cycle:task.cycles ?? 0,
    signature:digest(rows.map(r=>[r.id,r.status])), evidence:mission.evidence, rows };
  const history = [...mission.book.history,entry].slice(-24);
  saveBook(store, task, {...mission.book,history});
  const matches = (offset: number) => history.at(-offset)?.signature === entry.signature;
  const same = (n:number) => history.length >= n && history.slice(-n).every(h => h.evidence === entry.evidence);
  return (same(3) && matches(2) && matches(3))
    || (same(4) && matches(3) && history.at(-2)?.signature === history.at(-4)?.signature);
}
