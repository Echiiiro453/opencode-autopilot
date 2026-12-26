import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, copyFileSync } from "node:fs";
import { closeSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ProjectRevision, SupervisedObjective, SupervisedQueue } from "../shared/supervised";
import { reportedUsage, type TestCase } from "../shared/supervised";
import { digest } from "./supervised-store";
import { HttpError } from "./errors";

const omitted = new Set([".git", ".autopilot", "node_modules", ".venv", "venv", "__pycache__", ".cache", "coverage", "dist", "build", ".next"]);
/**
 * Caminhos cujos nomes/conteúdo nunca devem ir para delta, relatório ou auditoria.
 * Isto NÃO exclui o arquivo do inventário estrito nem do backup inicial:
 * `revision()`/`backupProject()` continuam incluindo e copiando esses arquivos.
 * Categorias novas (cookies/métricas/sessões) miram arquivos de dados/runtime;
 * código-fonte como `src/session.ts` ou `src/metrics.ts` continua nomeável.
 */
export function sensitive(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  if (!segments.length) return false;
  const base = segments[segments.length - 1];
  // Regras fortes preexistentes, em qualquer segmento/extensão.
  // `.envrc` (direnv) carrega o mesmo risco de `.env`, inclusive em subpasta.
  if (segments.some(s => /^\.env(?:\..+)?$/.test(s) || /^\.?envrc(?:\..+)?$/.test(s)
    || /^(?:credentials|secrets?)(?:\..+)?$/.test(s)
    || /\.(?:pem|key|p12|pfx|keystore|jks)$/.test(s))) return true;
  if (/^(?:\.npmrc|\.netrc|login data|local state|web data)$/.test(base)) return true;
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(base)) return true;
  const token = /(?:^|[-_.])(?:cookies?|cookie[-_]?jar|cookiejar|credentials?|creds|secrets?|sessions?|sess(?:ão|ao|ões|oes)|metrics?|m[ée]tricas?|tokens?|passwords?|passwd|auth)(?:[-_.]|$)/;
  // Nomes alternativos de credencial em arquivo de dados: `api-key.txt`,
  // `private_key.json`, `access-key`, `client-secret.txt` etc., em qualquer
  // diretório e caixa. Código-fonte com esse nome (ex.: `src/api-key.ts`,
  // `server.py`) continua visível; o conteúdo dele passa por `redact()`.
  const keyPhrase = /(?:^|[-_.])(?:api[-_]?keys?|private[-_]?keys?|secret[-_]?keys?|access[-_]?keys?|client[-_]?secrets?|service[-_]?accounts?|auth[-_]?tokens?|refresh[-_]?tokens?|id[-_]?tokens?)(?:[-_.]|$)/;
  const dirToken = /(?:^|[-_.])(?:cookies?|cookie[-_]?jar|cookiejar|credentials?|creds|secrets?|sessions?|sess(?:ão|ao|ões|oes)|metrics?|m[ée]tricas?|tokens?|passwords?|passwd|api[-_]?keys|private[-_]?keys|secret[-_]?keys|access[-_]?keys)(?:[-_.]|$)/;
  // Diretório de runtime/dados: tudo abaixo dele é privado.
  if (segments.slice(0, -1).some(s => dirToken.test(s.replace(/^\./, "")))) return true;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  const source = /^(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cc|cpp|h|hpp|cs|rb|php|swift|kt|md|mdx|rst|adoc)$/.test(ext);
  if (source) return /(?:^|[-_.])(?:credentials?|creds|secrets?|passwords?|passwd)(?:[-_.]|$)/.test(base);
  return token.test(base.replace(/^\./, "")) || keyPhrase.test(base.replace(/^\./, ""));
}
export function relativePath(value: string): string {
  const path = value.replaceAll("\\", "/");
  if (!path || isAbsolute(path) || /[:\x00-\x1f]/.test(path) || path.split("/").some(p => !p || p === "." || p === ".." || /[. ]$/.test(p))) {
    throw new HttpError(400, "Caminho relativo inválido.");
  }
  return path;
}
/** No symlink/junction traversal, including existing output parents. */
export function contained(root: string, path: string): string {
  path = relativePath(path);
  let current = root;
  if (existsSync(root) && lstatSync(root).isSymbolicLink()) throw new Error("Diretório operacional não pode ser um link.");
  for (const piece of path.split("/")) {
    current = join(current, piece);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error("Links não são aceitos nos registros operacionais.");
  }
  const resolved = resolve(current);
  if (!resolved.startsWith(resolve(root) + sep)) throw new Error("Caminho fora do projeto.");
  return resolved;
}
export function* redactions(text: string) {
  const pattern = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|(Bearer\s+|--(?:api-key|private-key|access-key|token|password|secret)[ \t]+)[^\s"'<>]+|((?:api[_-]?key|private[_-]?key|secret[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|token|password|passwd|secret|authorization|session[_-]?(?:id|key|token))\s*["']?\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"',;]+|(\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b)|([A-Z]:\\Users\\|\/(?:home|Users)\/)[^\\/\s]+|(\b(?:set-cookie|cookies?)["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi;
  for (const m of text.matchAll(pattern)) {
    const [match, pem, bearer, key, email, user, cookie] = m;
    const prefix = pem || bearer || key || user || cookie || "";
    yield { start: m.index + prefix.length, end: m.index + match.length,
      value: email ? "[EMAIL]" : user ? "[USER]" : "[REDACTED]" };
  }
}
export function redact(text: string): string {
  let from = 0, result = "";
  for (const r of redactions(text)) {
    result += text.slice(from, r.start) + r.value;
    from = r.end;
  }
  return result + text.slice(from);
}
export function excerpt(text: string, limit = 240) {
  const safe = redact(text).replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`]*`/g, "[trecho]")
    .replace(/--(token|password|secret|api-key)\s+\S+/gi, "--$1 [REDACTED]")
    .replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  return safe.length > limit ? safe.slice(0, limit) + "…" : safe;
}
/**
 * Callback opcional chamado ANTES de abrir/ler cada arquivo. Retornar uma
 * entrada substitui a leitura do corpo por essa entrada (ex.: marcador de
 * presença de runtime); retornar undefined mantém a leitura estrita.
 * Recebe só caminho e metadados do lstat, nunca conteúdo.
 */
export type RevisionFileHook = (
  path: string, metadata: { size: number; mtimeMs: number; nlink: number },
) => ProjectRevision["files"][string] | undefined;
export function revision(workspace: string, beforeRead?: RevisionFileHook): ProjectRevision {
  const files: ProjectRevision["files"] = Object.create(null);
  const buffer = Buffer.allocUnsafe(65_536);
  let bytes = 0, count = 0;
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (omitted.has(entry.name)) continue;
      const path = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error(`O projeto contém link não inventariado: ${path}. Use uma cópia isolada sem links.`);
      if (entry.isDirectory()) walk(join(dir, entry.name), path + "/");
      else if (entry.isFile()) {
        const stat = lstatSync(join(dir, entry.name));
        if (!stat.isFile()) throw new Error("Arquivo mudou de tipo durante o inventário.");
        const hooked = beforeRead?.(path, { size: stat.size, mtimeMs: stat.mtimeMs, nlink: stat.nlink });
        if (hooked) {
          if (++count > 20_000) throw new Error("Inventário excede 256 MB/20.000 arquivos. Use uma cópia isolada menor.");
          files[path] = hooked;
          continue;
        }
        bytes += stat.size;
        if (bytes > 256 * 1024 * 1024 || ++count > 20_000) throw new Error("Inventário excede 256 MB/20.000 arquivos. Use uma cópia isolada menor.");
        const hash = createHash("sha256");
        const fd = openSync(join(dir, entry.name), "r");
        try {
          let size = 0;
          for (;;) {
            const n = readSync(fd, buffer, 0, buffer.length, null);
            if (!n) break;
            size += n;
            if (size > stat.size) throw new Error("Arquivo cresceu durante o inventário.");
            hash.update(buffer.subarray(0, n));
          }
          if (size !== stat.size) throw new Error("Arquivo mudou durante o inventário.");
          files[path] = { hash: hash.digest("hex"), size };
        } finally { closeSync(fd); }
      }
    }
  };
  walk(realpathSync(workspace), "");
  return { hash: digest(JSON.stringify(files)), files };
}
export function backupProject(workspace: string, root: string, objective: SupervisedObjective) {
  if (objective.baseline) return objective.baseline;
  const baseline = revision(workspace);
  const base = contained(root, `${objective.id}/original`);
  if (existsSync(join(base, "manifest.json"))) {
    const saved = JSON.parse(readFileSync(join(base, "manifest.json"), "utf8")) as ProjectRevision;
    if (saved.hash !== baseline.hash) throw new Error("Backup inicial já existe e difere do projeto. Reconcile antes de continuar.");
    return saved;
  }
  mkdirSync(base, { recursive: true, mode: 0o700 });
  for (const path of Object.keys(baseline.files)) {
    const target = contained(base, `files/${path}`);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(contained(workspace, path), target);
  }
  if (revision(workspace).hash !== baseline.hash) throw new Error("Projeto mudou durante o backup. Nenhuma sessão foi iniciada.");
  writeFileSync(join(base, "manifest.json"), JSON.stringify(baseline), { mode: 0o600, flag: "wx" });
  return baseline;
}
/** @deprecated legacy bounded sample; production must use etapas-evidence. */
export function auditSources(workspace: string, current: ProjectRevision, baseline?: ProjectRevision) {
  const sources: Record<string, string> = Object.create(null);
  const skipped: string[] = [];
  let length = 0;
  // Legacy bounded sample, end of the inventory first. Never a proof of coverage.
  for (const [path, info] of Object.entries(current.files).reverse()) {
    if (sensitive(path)) { skipped.push(path); continue; }
    if (info.size > 1_000_000 - length) { skipped.push(path); continue; }
    const raw = readFileSync(contained(workspace, path));
    if (raw.includes(0)) { skipped.push(path); continue; }
    const text = redact(raw.toString("utf8"));
    length += text.length;
    if (length > 1_000_000) throw new Error("Código para auditoria excede 1.000.000 de caracteres. Use um projeto de teste/cópia de escopo menor.");
    sources[path] = text;
    if (digest(raw) !== info.hash) throw new Error("Código mudou durante a captura para auditoria.");
  }
  const removed = Object.keys(baseline?.files ?? {}).filter(path => !sensitive(path) && !Object.hasOwn(current.files, path));
  return { sources, removed, skipped };
}
function atomicWrite(root: string, path: string, text: string) {
  const target = contained(root, path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = target + "." + randomUUID() + ".tmp";
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, target);
}
export function commandSummary(command: string) {
  return excerpt(command.replace(/(\s(?:-e|-c|--eval|-command|-encodedcommand)\s+)[\s\S]+/i, "$1[conteúdo omitido]"), 2000);
}
export function caseSummary(cases?: TestCase[], truncated?: boolean) {
  return [cases?.length ? cases.map(c => `- ${c.status}: ${excerpt(c.name)}`).join("\n") : "O comando não forneceu casos individuais em formato reconhecido",
    ...(truncated ? ["Lista parcial; faltam casos."] : [])].join("\n");
}
export function consumptionLine(role: string, usage: ReturnType<typeof reportedUsage>, present: boolean) {
  const value = (v: number, available: boolean) => !present ? "indisponível" :
    `${v} reportados${available ? "" : " (parcial; total indisponível)"}`;
  return `${role}: tokens ${value(usage.tokens, usage.tokensAvailable)} · US$ ${value(usage.costUsd, usage.costAvailable)}`;
}
export function objectiveReport(o: SupervisedObjective, reservations: readonly import("../shared/etapas").StageReservation[] = []) {
  const roles = [...new Set(o.runs.map(r => r.role))];
  const pauses = o.pauseHistory ?? (["blocked", "paused", "failed"].includes(o.status) ? [{ at: o.updatedAt, reason: o.reason }] : []);
  return [
    `# ${excerpt(o.sourcePath)}`, `Objetivo: ${o.id} | Estado: ${o.status} | Etapa: ${o.phase}`,
    `Hash original: ${o.contentHash}`, `Decisão: ${excerpt(o.reason)}`,
    `Versão do plano: ${o.planVersion ?? "indisponível"} · Revisão: ${o.revision ?? "indisponível"}`,
    `Correções: ${o.corrections} | Sem progresso: ${o.noProgress}`,
    "## Pausas", ...pauses.map(p => `${new Date(p.at).toISOString()} · ${excerpt(p.reason)}`),
    ...(o.missingTest ? [`Configuração ausente: ${excerpt(o.missingTest.commandId ?? "comando e casos nomeados")}`] : []),
    ...(o.stages ?? []).flatMap((s, i) => [
      `## ${excerpt(s.id)} · ${excerpt(o.plan?.graph.stages[i]?.title ?? "")} · ${s.status}`,
      `Revisão: ${s.revision ?? "indisponível"} · Depende de: ${s.dependsOn.join(", ") || "—"}`,
      `Execuções: ${s.counters.executions} · Reparos: ${s.counters.corrections} · Coletas: ${s.counters.evidenceCollections} · Pareceres inválidos: ${s.counters.invalidReviews}`,
      ...(o.plan?.requirements ?? []).filter(r => r.stageId === s.id).map(r =>
        `- ${r.id} (linha ${r.position.startLine}, ${r.kind}): ${excerpt(r.acceptance)} · ${o.requirements.find(t => t.id === r.id)?.status}`),
      ...s.pauses?.map(p => `Pausa ${new Date(p.at).toISOString()}: ${excerpt(p.reason)}`) ?? [],
      ...(s.history ?? [s.lastTransition]).map(h => `${new Date(h.at).toISOString()} · ${h.from} → ${h.to}: ${excerpt(h.reason)}`),
      ...s.votes.map(v => `${new Date(v.at).toISOString()} · ${v.role}: ${v.verdict} · ${v.revision} · ${excerpt(v.justification)}`),
      ...s.pending?.map(item => `Pendência: ${excerpt(item)}`) ?? [],
      ...(o.plan?.graph.stages[i]?.commands ?? []).filter(id => !o.evidence.some(e => e.commandId === id && s.evidenceIds?.includes(e.id) && e.endedAt))
        .map(id => `Prova ausente: ${id}`),
    ]),
    "## Requisitos", ...o.requirements.map(r => `- [${r.status === "validated" ? "x" : " "}] ${r.id} (${r.kind}) ${excerpt(r.acceptance)}\n  Evidências: ${r.evidenceIds.join(", ") || "pendentes"}`),
    ...(o.microReviews?.length ? ["## Dupla revisão", ...o.microReviews.map(v =>
      `${v.verdict.requirementId} · ${v.role === "lead" ? "Orquestrador" : "Revisor"} · ${v.accepted ? "aprovado" : "reprovado"} · ${v.revision} — ${excerpt(v.reason)} — ${excerpt(v.verdict.justification)}`)] : []),
    "## Auditorias", ...o.audits.map(a => `${a.id}: ${a.decision} — ${excerpt(a.reason)}\n${a.verdicts.map(v => `${v.requirementId}: ${excerpt(v.justification)}`).join("\n")}`),
    "## Testes", ...o.evidence.map(e => `${e.stageId ?? ""} ${e.id}: ${commandSummary(e.command)}\nSaída ${e.exitCode ?? "indisponível"}; casos ${e.cases.length}; válida: ${e.valid}; revisão ${e.revision}\n${excerpt(e.reason)}\n${caseSummary(e.cases, e.casesTruncated)}`),
    "## Material ausente", ...o.runs.filter(r => r.review && (r.review.counts.pending || r.review.counts.omitted || r.review.needsPages?.length))
      .map(r => `${r.stageId ?? ""} ${r.role}: pendentes ${r.review!.counts.pending}; omitidos ${r.review!.counts.omitted}; páginas solicitadas ${r.review!.needsPages?.length ?? 0}`),
    "## Consumo por papel", ...roles.map(role => consumptionLine(role, reportedUsage([{ ...o, runs: o.runs.filter(r => r.role === role) }]), true)),
    consumptionLine("Total", reportedUsage([o]), !!o.runs.length), "Estimativas de reserva não são consumo reportado.",
    ...reservations.map(r => `${r.role} · reserva estimada: ${r.estimate.tokens} tokens · US$ ${r.estimate.costUsd}`),
    "## Retomada", "No painel Supervisionado, confira o motivo, edite limites se necessário e use Retomar. O consumo e o checklist serão preservados.",
  ].map(redact).join("\n\n");
}
export function writeViews(root: string, queue: SupervisedQueue, objectives: SupervisedObjective[], o: SupervisedObjective) {
  atomicWrite(root, ".autopilot/queue.json", JSON.stringify({ queue, objectives: objectives.map(({ id, position, sourcePath, status }) => ({ id, position, sourcePath, status })) }, null, 2));
  const base = `.autopilot/objectives/${o.id}`;
  atomicWrite(root, `${base}/OBJECTIVE.md`, o.content);
  atomicWrite(root, `${base}/REQUIREMENTS.json`, JSON.stringify(o.requirements, null, 2));
  atomicWrite(root, `${base}/TODO.md`, o.requirements.map(r => `- [${r.status === "validated" ? "x" : " "}] ${r.id}: ${r.acceptance}`).join("\n"));
  atomicWrite(root, `${base}/PROGRESS.md`, `${o.phase}\n\n${o.reason}\n\nPendentes: ${o.requirements.filter(r => r.status !== "validated").map(r => r.id).join(", ")}`);
  atomicWrite(root, `${base}/MEMORY.md`, redact(o.memory));
  atomicWrite(root, `${base}/checkpoints/latest.json`, JSON.stringify(o.checkpoint, null, 2));
  atomicWrite(root, `${base}/REPORT.md`, objectiveReport(o));
  for (const evidence of o.evidence) atomicWrite(root, `${base}/evidence/${evidence.id}.json`, JSON.stringify(evidence, null, 2));
  for (const audit of o.audits) atomicWrite(root, `${base}/audits/${audit.id}.json`, JSON.stringify(audit, null, 2));
  // This file is inside the generated directory and never changes the user's root .gitignore.
  atomicWrite(root, ".autopilot/.gitignore", "*\n");
}
export function sourceChanged(queue: SupervisedQueue, o: SupervisedObjective) {
  if (!o.watchSource) return false;
  try { return digest(readFileSync(contained(queue.workspace, o.sourcePath))) !== o.contentHash; }
  catch { return true; }
}
/** Explicit selective restoration: never delete new files, overwrite changed user data, or touch original backup. */
export function restoreFile(workspace: string, backupRoot: string, o: SupervisedObjective, path: string, expectedHash: string) {
  const entry = o.baseline?.files[relativePath(path)];
  if (!entry) throw new HttpError(409, "Arquivo não existe no backup inicial; remoção automática não é permitida.");
  const target = contained(workspace, path);
  const current = existsSync(target) ? digest(readFileSync(target)) : "missing";
  if (current !== expectedHash) throw new HttpError(409, "Arquivo mudou desde a seleção. Revise antes de restaurar.");
  const backup = contained(backupRoot, `${o.id}/original/files/${path}`);
  const bytes = readFileSync(backup);
  if (digest(bytes) !== entry.hash) throw new HttpError(409, "Backup não confere com o inventário original.");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}
