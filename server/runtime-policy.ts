import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MUSE_RUNTIME_FILES, type RuntimePolicy } from "../shared/types";
import type { ProjectRevision } from "../shared/supervised";
import { relativePath, revision, sensitive } from "./supervised-files";
import { digest } from "./supervised-store";

import { MAX_RUNTIME_NAMES, runtimeName, legacyName } from "../shared/runtime-names";

// V1 keeps the two legacy literals. V2 permits explicit, non-sensitive journal names.
// No extension is ever sufficient for tolerance. Registration, root, Git and file
// identity checks apply again at every capture. Critical entries always win.
export const permittedRuntimeName = (value: string) =>
  legacyName(value) || (runtimeName(value) && !sensitive(value));

export function projectKey(root: string) {
  const canonical = realpathSync(root);
  const info = statSync(canonical, { bigint: true });
  if (!info.isDirectory() || !info.ino) throw new Error("Pasta sem identidade estável.");
  return digest(JSON.stringify([canonical, String(info.dev), String(info.ino), String(info.birthtimeNs)]));
}

const LITERALS = new Set<string>(MUSE_RUNTIME_FILES);
const fold = (value: string) => value.toLowerCase();

function canonicalList(values: string[], label: string, allowEmpty: boolean, project: boolean): string[] {
  if (!Array.isArray(values) || (!allowEmpty && !values.length))
    throw new Error(`Política de runtime: ${label} deve ser uma lista${allowEmpty ? "" : " não vazia"}.`);
  if (values.length > MAX_RUNTIME_NAMES) throw new Error("Limite de arquivos excedido.");
  for (const value of values)
    if (typeof value !== "string" || !(project ? permittedRuntimeName(value) : LITERALS.has(value)))
      throw new Error(project ? "Use um log ou journal local permitido na raiz." : `Política de runtime: ${label} aceita somente cookies-muse.txt e metrics_history.jsonl na raiz.`);
  return [...new Set(values)].sort();
}

function validatePolicy(policy: RuntimePolicy): RuntimePolicy {
  const project = policy?.version === 2 && policy?.profile === "project";
  if (!policy || typeof policy !== "object" || !(project || policy.version === 1 && policy.profile === "muse-gateway")
    || typeof policy.root !== "string" || !isAbsolute(policy.root))
    throw new Error("Política de execução inválida. Confira ou desative o perfil antes de revalidar.");
  return {
    version: policy.version, profile: policy.profile, root: policy.root,
    paths: canonicalList(policy.paths, "paths", false, project),
    critical: canonicalList(policy.critical, "critical", true, project),
  };
}

/** Elegível = declarado em paths e NÃO em critical (critical prevalece). */
const eligible = (path: string, policy: RuntimePolicy) =>
  policy.paths.includes(path) && !policy.critical.includes(path);

const presenceMarker = (path: string) => ({
  hash: digest(`runtime-policy:v1:present:${path}`), size: 0,
});

/** Somente ENOENT prova ausência. */
function lstatOrNull(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`Política de runtime: erro ao inspecionar o projeto (${code ?? "desconhecido"}); recusado.`);
  }
}

// Node's lstat reports junctions and symlinks but not every Windows reparse
// tag, and it never enumerates NTFS alternate data streams (ADS). A fixed
// `dir /a:-l-d /r <literal>` in the trusted root covers both: /A:-L-D only
// lists non-reparse, non-directory entries and /R adds one
// `<size> <name>:<stream>:$DATA` line per alternate stream (names only,
// never stream content; /B would hide those lines). The literal name is a
// separate argv entry, never interpolated, so no project path can inject.
// PowerShell Get-Item -Stream was measured at several seconds per capture
// here, too slow for every inventory; cmd answers in milliseconds.
// Any alternate stream, a missing main entry and any inspection failure
// refuse the capture (fail-closed): an ADS added between captures blocks
// instead of keeping a stable presence hash.
function checkWindowsAttributes(root: string, present: Set<string>) {
  if (process.platform !== "win32" || !present.size) return;
  try {
    if (!/^[A-Za-z]:\\/.test(root) || !process.env.SystemRoot) throw new Error();
    for (const name of present) {
      if (!permittedRuntimeName(name)) throw new Error();
      const listed = execFileSync(join(process.env.SystemRoot, "System32/cmd.exe"),
        ["/d", "/c", "dir", "/a:-l-d", "/r", name], { cwd: root, env: { ...process.env, DIRCMD: "" },
          encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 3000 });
      const lines = listed.split(/\r?\n/);
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Entrada principal: `<data> <hora> <tamanho> <nome>` (locale varia,
      // o sufixo não). Sem ela, reparse/filtro escondeu o arquivo: recusa.
      if (!lines.some(line => line.trimEnd().endsWith(` ${name}`))) throw new Error();
      // Linha de ADS: `<tamanho> <nome>:<fluxo>:$DATA`, ancorada no tamanho
      // para o cabeçalho com a raiz nunca contar como fluxo.
      if (lines.some(line => new RegExp(`^\\s*\\d+\\s+${escaped}:.*:\\$DATA\\s*$`).test(line)))
        throw new Error(`fluxo alternativo (ADS) em ${name}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("fluxo alternativo"))
      throw new Error(`Arquivos de execução: ${error.message}; recusado.`);
    throw new Error("Arquivos de execução: ponto de reanálise, fluxo alternativo (ADS) ou falha ao conferir atributos no Windows.");
  }
}

function checkLiteralFiles(root: string, policy: RuntimePolicy) {
  // Caixa: variante de caixa do literal na raiz seria lida como arquivo comum
  // (e no Windows é o mesmo arquivo) — recusar em vez de adivinhar.
  const names = new Set([...LITERALS, ...policy.paths, ...policy.critical]);
  for (const entry of readdirSync(root))
    if (!names.has(entry) && names.has(fold(entry)))
      throw new Error(`Política de runtime: variante de caixa do literal na raiz: ${entry}; recusado.`);
  const present = new Set<string>();
  for (const path of new Set([...policy.paths, ...policy.critical])) {
    const target = join(root, path);
    const stat = lstatOrNull(target);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error(`Política de runtime: ${path} deve ser arquivo regular, sem link/reparse.`);
    if (stat.nlink !== 1)
      throw new Error(`Política de runtime: ${path} tem hard link (nlink=${stat.nlink}); recusado.`);
    present.add(path);
  }
  checkWindowsAttributes(root, present);
  for (const path of present) {
    const target = join(root, path);
    const stat = lstatSync(target);
    // Acesso de leitura: abre e fecha SEM ler o corpo; confere identidade.
    let fd: number;
    try { fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
    catch { throw new Error(`Política de runtime: ${path} sem acesso de leitura; recusado.`); }
    try {
      const opened = fstatSync(fd);
      if (!stat.isFile() || !opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino || opened.dev !== stat.dev)
        throw new Error(`Política de runtime: ${path} mudou durante a inspeção; recusado.`);
    } finally { closeSync(fd); }
  }
  return present;
}

function git(root: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024, stdio: "pipe",
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
  });
}

const hasGitAncestor = (root: string) => {
  for (let dir = root; ; dir = dirname(dir)) {
    if (lstatOrNull(join(dir, ".git"))) return true; // erro de inspeção recusa, não vira "sem Git"
    if (dirname(dir) === dir) return false;
  }
};

/**
 * Sem `.git` em nenhum ancestral: aceito sem Git. Com `.git`: qualquer erro
 * do Git recusa (fail-closed), e elegível rastreado no índice OU no HEAD
 * recusa — excluir do corpo/hash não pode esconder arquivo versionado.
 * Não exige .gitignore. HEAD ainda não nascido (branch sem commit) não tem
 * árvore para conferir; HEAD corrompido/destacado inválido recusa.
 */
function checkGit(root: string, policy: RuntimePolicy) {
  const targets = policy.paths.filter(path => !policy.critical.includes(path));
  if (!targets.length || !hasGitAncestor(root)) return;
  let top: string;
  try { top = git(root, ["rev-parse", "--show-toplevel"]).trim(); }
  catch { throw new Error("Política de runtime: erro do Git no workspace com .git; recusado."); }
  const prefix = relative(realpathSync(top), root).split(sep).join("/");
  if (prefix === ".." || prefix.startsWith("../"))
    throw new Error("Política de runtime: root fora do repositório Git.");
  // HEAD: commit válido, ou branch simbólica ainda sem commit. Qualquer
  // outra coisa (lixo, objeto não-commit, destacado inválido) recusa.
  let hasHead = true;
  try { git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]); }
  catch (error) {
    if ((error as { status?: number }).status !== 1) throw new Error("Política de runtime: erro do Git ao conferir HEAD.");
    try {
      const branch = git(root, ["symbolic-ref", "-q", "HEAD"]).trim();
      if (!branch.startsWith("refs/heads/")) throw new Error();
      try {
        git(root, ["show-ref", "--verify", "--quiet", branch]);
        throw new Error();
      } catch (lookup) {
        if ((lookup as { status?: number }).status !== 1) throw lookup;
      }
    } catch { throw new Error("Política de runtime: HEAD inválido; recusado."); }
    hasHead = false;
  }
  // Lista índice/HEAD a partir do topo (-C top): com root em subpasta,
  // pathspec com prefixo a partir de root apontaria para o lugar errado.
  // Comparação com fold pega variante de caixa rastreada no Windows.
  let indexed: string[], inHead: string[];
  try {
    const specs = targets.map(path => `:(icase,literal)${prefix ? prefix + "/" : ""}${path}`);
    indexed = git(top, ["ls-files", "-z", "--", ...specs]).split("\0").filter(Boolean);
    inHead = hasHead
      ? git(root, ["ls-tree", "-z", "--name-only", "HEAD"]).split("\0").filter(Boolean)
      : [];
  } catch { throw new Error("Política de runtime: erro do Git ao conferir índice/HEAD; recusado."); }
  for (const path of targets) {
    const full = prefix ? `${prefix}/${path}` : path;
    if (indexed.some(file => fold(file) === fold(full)) || inHead.some(file => fold(file) === fold(path)))
      throw new Error(`Política de runtime: ${path} está rastreado no índice ou no HEAD; recusado.`);
  }
}

/** Canonicaliza root, valida literais e confere Git; não escreve nada. */
export function normalizeRuntime(root: string, paths: string[], critical: string[], project = false): RuntimePolicy {
  if (typeof root !== "string" || !root.trim()) throw new Error("Política de runtime: root inválido.");
  const resolved = resolve(root);
  let rootStat;
  try { rootStat = statSync(resolved); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error; // erro de acesso não vira "não existe"
    throw new Error("Política de runtime: root deve ser um diretório existente.");
  }
  if (!rootStat.isDirectory())
    throw new Error("Política de runtime: root deve ser um diretório existente.");
  const policy = validatePolicy({
    version: project ? 2 : 1, profile: project ? "project" : "muse-gateway", root: realpathSync(resolved), paths, critical,
  });
  const present = checkLiteralFiles(policy.root, policy);
  for (const name of policy.paths)
    if (eligible(name, policy) && !legacyName(name) && !present.has(name))
      throw new Error("O arquivo de execução precisa existir na raiz do projeto.");
  checkGit(policy.root, policy);
  return policy;
}

/**
 * Hash de inventário já salvo (ex.: B), sem reler o disco. Com política, a
 * identidade inclui versão/perfil/root/paths/critical além dos files (que já
 * trazem o marcador de presença dos elegíveis): trocar política ou raiz
 * invalida o B salvo. Sem política, é o hash estrito de `revision()`.
 * Preserva a ordem das chaves recebidas, como `revision()` gera.
 */
export function inventoryHash(files: ProjectRevision["files"], policy?: RuntimePolicy | null): string {
  if (!files || typeof files !== "object" || Array.isArray(files))
    throw new Error("Inventário inválido.");
  const kept: ProjectRevision["files"] = Object.create(null);
  for (const [path, info] of Object.entries(files)) {
    relativePath(path);
    if (!info || typeof info !== "object" || !/^[a-f0-9]{64}$/.test(info.hash)
      || !Number.isSafeInteger(info.size) || info.size < 0)
      throw new Error(`Inventário inválido em: ${path}`);
    kept[path] = { hash: info.hash, size: info.size };
  }
  if (!policy) return digest(JSON.stringify(kept));
  const normalized = validatePolicy(policy);
  return digest(JSON.stringify({
    policy: normalized,
    files: kept,
  }));
}

/**
 * Sem política: revisão estrita. Com política: root é o próprio workspace
 * canônico; elegível presente não é lido (marcador em files + metadados em
 * observations), elegível ausente não gera observação nem marcador, e
 * crítico é lido/inventariado normalmente.
 */
export function runtimeRevision(
  workspace: string, policy?: RuntimePolicy | null,
): ProjectRevision & { observations?: Record<string, string> } {
  if (!policy) return revision(workspace);
  const normalized = validatePolicy(policy);
  const canonicalWorkspace = realpathSync(workspace);
  if (canonicalWorkspace !== normalized.root)
    throw new Error("Política de runtime: root difere do workspace.");
  const effective = { ...normalized, root: canonicalWorkspace };
  checkGit(canonicalWorkspace, effective);
  const present = checkLiteralFiles(canonicalWorkspace, effective);
  const names = new Set([...LITERALS, ...effective.paths, ...effective.critical]);
  const observations: Record<string, string> = Object.create(null);
  const result = revision(canonicalWorkspace, (path, metadata) => {
    if (!names.has(path) && names.has(fold(path)))
      throw new Error(`Política de runtime: variante de caixa do literal na raiz: ${path}; recusado.`);
    if (names.has(path) && metadata.nlink !== 1)
      throw new Error(`Política de runtime: ${path} tem hard link (nlink=${metadata.nlink}); recusado.`);
    if (!eligible(path, effective)) return undefined;
    if (!present.has(path)) throw new Error(`${path} surgiu durante o inventário.`);
    observations[path] = `present;size=${metadata.size};mtimeMs=${Math.trunc(metadata.mtimeMs)}`;
    if (!legacyName(path)) {
      const st = lstatSync(join(canonicalWorkspace, path), { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || !st.ino)
        throw new Error("Arquivo operacional sem identidade estável.");
      return { hash: digest(JSON.stringify(["runtime-v2", path, String(st.dev), String(st.ino), String(st.birthtimeNs)])), size: 0 };
    }
    return presenceMarker(path);
  });
  for (const path of present) {
    if (!Object.hasOwn(result.files, path)) throw new Error(`${path} desapareceu durante o inventário.`);
  }
  return { hash: inventoryHash(result.files, effective), files: result.files, observations };
}
