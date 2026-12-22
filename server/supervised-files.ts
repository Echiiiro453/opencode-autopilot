import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { ProjectRevision, SupervisedObjective, SupervisedQueue } from "../shared/supervised";
import { digest } from "./supervised-store";
import { HttpError } from "./errors";

const omitted = new Set([".git", ".autopilot", "node_modules", ".venv", "venv", "__pycache__", ".cache", "coverage", "dist", "build", ".next"]);
const sensitive = (path: string) => /(^|\/)(\.env($|\.)|.*\.(pem|key|p12|pfx)$|credentials|secrets?)(\/|$)/i.test(path);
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
export function redact(text: string): string {
  return text.replace(/(Bearer\s+)[^\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|password|secret|authorization)\s*["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL]")
    .replace(/([A-Z]:\\Users\\|\/(?:home|Users)\/)[^\\/\s]+/g, "$1[USER]");
}
export function revision(workspace: string): ProjectRevision {
  const files: ProjectRevision["files"] = {};
  let bytes = 0;
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (omitted.has(entry.name)) continue;
      const path = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error(`O projeto contém link não inventariado: ${path}. Use uma cópia isolada sem links.`);
      if (entry.isDirectory()) walk(join(dir, entry.name), path + "/");
      else if (entry.isFile()) {
        const stat = lstatSync(join(dir, entry.name));
        bytes += stat.size;
        if (bytes > 256 * 1024 * 1024 || Object.keys(files).length >= 20_000) throw new Error("Inventário excede 256 MB/20.000 arquivos. Use uma cópia isolada menor.");
        files[path] = { hash: digest(readFileSync(join(dir, entry.name))), size: stat.size };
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
export function auditSources(workspace: string, current: ProjectRevision, baseline?: ProjectRevision) {
  const sources: Record<string, string> = {};
  let length = 0;
  for (const [path, info] of Object.entries(current.files)) {
    if (sensitive(path)) continue;
    // Include all human-readable source/config/docs, including unchanged tests.
    const raw = readFileSync(contained(workspace, path));
    if (raw.includes(0)) continue;
    const text = raw.toString("utf8");
    length += text.length;
    if (length > 1_000_000) throw new Error("Código para auditoria excede 1.000.000 de caracteres. Use um projeto de teste/cópia de escopo menor.");
    sources[path] = redact(text);
    if (digest(raw) !== info.hash) throw new Error("Código mudou durante a captura para auditoria.");
  }
  const removed = Object.keys(baseline?.files ?? {}).filter(path => !current.files[path]);
  return { sources, removed };
}
function atomicWrite(root: string, path: string, text: string) {
  const target = contained(root, path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = target + "." + randomUUID() + ".tmp";
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, target);
}
export function objectiveReport(o: SupervisedObjective) {
  return [
    `# ${o.sourcePath}`, `Objetivo: ${o.id} | Estado: ${o.status} | Etapa: ${o.phase}`,
    `Hash original: ${o.contentHash}`, `Decisão: ${o.reason}`,
    `Correções: ${o.corrections} | Sem progresso: ${o.noProgress}`,
    "## Requisitos", ...o.requirements.map(r => `- [${r.status === "validated" ? "x" : " "}] ${r.id} (${r.kind}) ${r.acceptance}\n  Origem: ${r.source}\n  Evidências: ${r.evidenceIds.join(", ") || "pendentes"}`),
    ...(o.microReviews?.length ? ["## Dupla revisão", ...o.microReviews.map(v =>
      `${v.verdict.requirementId} · ${v.role === "lead" ? "Orquestrador" : "Revisor"} · ${v.accepted ? "aprovado" : "reprovado"} · ${v.revision} — ${v.reason} — ${v.verdict.justification}`)] : []),
    "## Auditorias", ...o.audits.map(a => `${a.id}: ${a.decision} — ${a.reason}\n${a.verdicts.map(v => `${v.requirementId}: ${v.justification}`).join("\n")}`),
    "## Testes", ...o.evidence.map(e => `${e.id}: ${e.command}\nSaída ${e.exitCode ?? "indisponível"}; casos ${e.cases.length}; válida: ${e.valid}; revisão ${e.revision}\n${e.reason}`),
    "## Retomada", "No painel Supervisionado, confira o motivo, edite limites se necessário e use Retomar. O consumo e o checklist serão preservados.",
  ].join("\n\n");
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
