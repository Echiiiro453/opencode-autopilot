import { sensitive } from "./supervised-files";
import { permittedRuntimeName } from "./runtime-policy";
import { MUSE_RUNTIME_FILES } from "../shared/types";

/**
 * Classificação de privacidade de um patch isolado (seção 5 / P0).
 *
 * Um patch só é seguro para exposição pública ou para o verificador quando
 * ele se refere exclusivamente ao arquivo declarado em `file` — ou a um
 * rename/copy seguro entre dois caminhos de código, sendo `file` um dos
 * lados. Material misto (várias seções `diff --git`, cabeçalhos de outro
 * arquivo), rename a partir/para caminho protegido ou operacional,
 * caminho inválido e patch binário nunca são expostos: o chamador retém
 * (público) ou bloqueia como evidência pendente (verificador).
 *
 * Linhas de conteúdo do hunk (prefixos `+`, `-`, ` `) nunca são tratadas
 * como cabeçalho, então código que contém texto parecido com um cabeçalho
 * de diff continua preservado.
 */
export interface DiffLike {
  file: string;
  patch: string;
  status?: string;
}

/**
 * Únicos nomes operacionais dispensáveis, exatos e case-sensitive, na raiz
 * do workspace. Qualquer outro caminho listado em `operationalPaths`
 * (caixa diferente, subpasta, glob, absoluto ou outro nome) é ignorado.
 */
export const OPERATIONAL_DIFF_PATHS: readonly string[] = MUSE_RUNTIME_FILES;

export type DiffWithholdReason =
  | "invalid-path"
  | "protected"
  | "operational"
  | "mixed"
  | "unsafe-rename"
  | "binary";

export interface DiffPrivacy {
  /** Seguro para expor o patch verbatim (público ou verificador). */
  safe: boolean;
  reason?: DiffWithholdReason;
  /** `file` é caminho protegido/sensível. */
  protected: boolean;
  /** `file` é um dos dois nomes operacionais e consta exatamente na lista. */
  operational: boolean;
  /**
   * Elegível à dispensa operacional no verificador: nome operacional
   * exato, somente modificação referente só a ele — nunca criação,
   * remoção, rename/copy ou material misto.
   */
  waivableOperational: boolean;
  binary: boolean;
  empty: boolean;
  mixed: boolean;
  creation: boolean;
  deletion: boolean;
  rename: boolean;
  /** `file` traz nome codificado (percent-encoding, invisível etc.). */
  encoded: boolean;
}

/**
 * Normaliza um caminho relativo de diff, ou devolve `undefined` quando ele
 * não é um caminho relativo seguro (absoluto, `..`, segmento vazio/`.`/
 * terminando em ponto ou espaço, controle ou `:`).
 */
export function normalizeDiffPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.replaceAll("\\", "/");
  if (!path || path.length > 1000 || path.startsWith("/") || /^[A-Za-z]:/.test(path)
    || /[:\x00-\x1f\x7f]/.test(path)
    || path.split("/").some(part => !part || part === "." || part === ".." || /[. ]$/.test(part))) {
    return undefined;
  }
  return path;
}

/** Variantes decodificadas de um nome: percent-encoding (inclusive duplo),
 * NFKC (pontos/letras fullwidth) e remoção de caracteres invisíveis. */
function decodedVariants(path: string): string[] {
  const variants = new Set<string>();
  let current = path;
  for (let round = 0; round < 4; round++) {
    const cleaned = current.normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/g, "");
    variants.add(cleaned);
    if (!cleaned.includes("%")) break;
    try {
      const decoded = decodeURIComponent(cleaned);
      if (decoded === cleaned) break;
      current = decoded;
    } catch { break; }
  }
  variants.add(current.normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/g, ""));
  return [...variants];
}

/** Nome percent-codificado cuja decodificação muda o caminho. */
function encodedName(path: string): boolean {
  return path.includes("%") && decodedVariants(path).some(variant => variant !== path);
}

/**
 * Caminho protegido: a regra central é `sensitive()` (supervised-files),
 * aplicada também às variantes decodificadas do nome — `%2Eenv`,
 * `cookies%2Dmuse.txt` e similares são protegidos.
 */
export function protectedDiffPath(path: string): boolean {
  return decodedVariants(path).some(sensitive);
}

function operationalSet(paths: readonly string[] | undefined): Set<string> {
  return new Set((paths ?? []).filter(entry => OPERATIONAL_DIFF_PATHS.includes(entry)));
}

/** Decodifica um caminho C-quoted do git (`"a/com\\303\\251.txt"`). */
function unquoteGitPath(raw: string): string {
  const text = raw.trim();
  if (!(text.startsWith('"') && text.endsWith('"') && text.length >= 2)) return text;
  const bytes: number[] = [];
  const body = text.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const next = body[++i] ?? "";
    if (/[0-7]/.test(next)) {
      let octal = next;
      while (octal.length < 3 && /[0-7]/.test(body[i + 1] ?? "")) octal += body[++i];
      bytes.push(parseInt(octal, 8));
    } else {
      bytes.push(...Buffer.from({ n: "\n", t: "\t", r: "\r" }[next] ?? next, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Extrai o primeiro token C-quoted e o restante da linha. */
function quotedToken(text: string): [string, string] | undefined {
  if (!text.startsWith('"')) return undefined;
  for (let i = 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return [unquoteGitPath(text.slice(0, i + 1)), text.slice(i + 1).trim()];
  }
  return undefined;
}

type HeaderPath = string | null | undefined; // null = /dev/null, undefined = inválido

function headerPath(raw: string, prefix: "a/" | "b/" | ""): HeaderPath {
  let text = raw.trim();
  if (text.startsWith('"')) {
    const token = quotedToken(text);
    if (!token) return undefined;
    text = token[0];
  } else {
    text = text.split("\t")[0].trim();
  }
  if (text === "/dev/null") return null;
  const stripped = prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
  return normalizeDiffPath(stripped);
}

interface PatchRefs {
  paths: string[];
  renameFrom?: string;
  renameTo?: string;
  sections: number;
  invalid: boolean;
  binary: boolean;
  symlink: boolean;
  creation: boolean;
  deletion: boolean;
}

function analyzePatch(patch: string, file: string): PatchRefs {
  const refs: PatchRefs = {
    paths: [], sections: 0, invalid: false, binary: patch.includes("\0"), symlink: false,
    creation: false, deletion: false,
  };
  const add = (path: HeaderPath) => {
    if (path === undefined) { refs.invalid = true; return; }
    if (path === null) return;
    // Nome codificado em cabeçalho não é caminho confiável.
    if (encodedName(path)) { refs.invalid = true; return; }
    refs.paths.push(path);
  };
  const lines = patch.split("\n")
    .map(raw => raw.endsWith("\r") ? raw.slice(0, -1) : raw);
  let inHunk = false;
  let remainingOld = 0, remainingNew = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.startsWith("diff --git ")) {
      refs.sections++;
      inHunk = false;
      const rest = line.slice("diff --git ".length).trim();
      const first = quotedToken(rest);
      if (first) {
        const second = quotedToken(first[1]);
        if (!second) refs.invalid = true;
        else {
          add(headerPath(first[0], "a/"));
          add(headerPath(second[0], "b/"));
        }
        continue;
      }
      const candidates: [string, string][] = [];
      for (let at = rest.indexOf(" b/"); at >= 0; at = rest.indexOf(" b/", at + 1)) {
        const left = rest.slice(0, at);
        const right = rest.slice(at + 1);
        if (left.startsWith("a/") && right.startsWith("b/")) {
          candidates.push([left.slice(2), right.slice(2)]);
        }
      }
      // Caminhos com espaços geram candidatos ambíguos; vale o que confere
      // com o arquivo declarado. Sem candidato conferindo, é mistura.
      const chosen = candidates.find(([a, b]) =>
        a.toLowerCase() === file.toLowerCase() || b.toLowerCase() === file.toLowerCase())
        ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (!chosen) refs.invalid = true;
      else {
        add(normalizeDiffPath(chosen[0]));
        add(normalizeDiffPath(chosen[1]));
      }
      continue;
    }
    if (inHunk) {
      const exhausted = remainingOld <= 0 && remainingNew <= 0;
      const next = lines[index + 1] ?? "";
      // Segunda seção unificada sem `diff --git`: par ---/+++ após o hunk.
      // Dentro do hunk, o par só é conteúdo quando refere o próprio arquivo
      // e ainda há linhas declaradas no cabeçalho @@.
      if (line.startsWith("--- ") && next.startsWith("+++ ")) {
        const pair = [headerPath(line.slice(4), "a/"), headerPath(next.slice(4), "b/")];
        const otherPair = pair.some(path => path !== null
          && (path === undefined || encodedName(path)
            || path.toLowerCase() !== file.toLowerCase()));
        if (exhausted || otherPair) {
          inHunk = false;
          refs.sections = Math.max(refs.sections + 1, 2);
        } else {
          remainingOld--;
          continue;
        }
      } else if (!exhausted && (line === "" || /^[ +\-\\]/.test(line))) {
        if (line.startsWith("-")) remainingOld--;
        else if (line.startsWith("+")) remainingNew--;
        else if (!line.startsWith("\\")) { remainingOld--; remainingNew--; }
        continue;
      } else {
        inHunk = false; // linha sem prefixo de conteúdo: próximo cabeçalho
      }
    }
    if (line.startsWith("@@")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      remainingOld = hunk ? Number(hunk[1] ?? 1) : Number.POSITIVE_INFINITY;
      remainingNew = hunk ? Number(hunk[2] ?? 1) : Number.POSITIVE_INFINITY;
      inHunk = true;
      continue;
    }
    const rename = /^(?:rename|copy) (from|to) (.+)$/.exec(line);
    if (rename) {
      const path = headerPath(rename[2], "");
      if (rename[1] === "from") refs.renameFrom = path ?? undefined;
      else refs.renameTo = path ?? undefined;
      add(path);
      continue;
    }
    if (line.startsWith("--- ")) {
      const path = headerPath(line.slice(4), "a/");
      if (path === null) refs.creation = true;
      add(path);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = headerPath(line.slice(4), "b/");
      if (path === null) refs.deletion = true;
      add(path);
      continue;
    }
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      refs.binary = true;
      const sides = line.slice("Binary files ".length, -" differ".length).split(" and ");
      if (sides.length !== 2) refs.invalid = true;
      else {
        const before = headerPath(sides[0], "a/");
        const after = headerPath(sides[1], "b/");
        if (before === null) refs.creation = true;
        if (after === null) refs.deletion = true;
        add(before);
        add(after);
      }
      continue;
    }
    if (line.startsWith("GIT binary patch")) refs.binary = true;
    if (/^new file mode /.test(line)) refs.creation = true;
    if (/^deleted file mode /.test(line)) refs.deletion = true;
    if (/^(?:new file mode|old mode|new mode) 120000$/.test(line)) refs.symlink = true;
  }
  return refs;
}

export function classifyDiff(diff: DiffLike, operationalPaths?: readonly string[], projectPaths?: readonly string[]): DiffPrivacy {
  const operationalPathsSet = operationalSet(operationalPaths);
  for (const name of projectPaths ?? []) if (permittedRuntimeName(name)) operationalPathsSet.add(name);
  const file = normalizeDiffPath(diff?.file);
  const patch = typeof diff?.patch === "string" ? diff.patch : "";
  const empty = !patch.trim();
  if (!file) {
    return {
      safe: false, reason: "invalid-path",
      protected: typeof diff?.file === "string" && protectedDiffPath(diff.file),
      operational: false, waivableOperational: false,
      binary: patch.includes("\0"), empty, mixed: false,
      creation: false, deletion: false, rename: false,
      encoded: typeof diff?.file === "string" && encodedName(diff.file),
    };
  }
  const lower = file.toLowerCase();
  // Nome codificado em `file` é tratado como material protegido.
  const isProtected = protectedDiffPath(file) || encodedName(file);
  const operational = operationalPathsSet.has(file); // exato, case-sensitive
  const refs = analyzePatch(patch, file);
  const same = (path: string) => operational ? path === file : path.toLowerCase() === lower;
  const others = refs.paths.filter(path => !same(path));
  const isRename = refs.renameFrom !== undefined || refs.renameTo !== undefined
    || diff.status === "renamed";
  const creation = refs.creation || diff.status === "added";
  const deletion = refs.deletion || diff.status === "deleted";
  const safeRename = isRename && refs.renameFrom !== undefined && refs.renameTo !== undefined
    && (same(refs.renameFrom) || same(refs.renameTo))
    && ![refs.renameFrom, refs.renameTo].some(path =>
      protectedDiffPath(path) || operationalPathsSet.has(path))
    && others.every(path =>
      path.toLowerCase() === refs.renameFrom!.toLowerCase()
      || path.toLowerCase() === refs.renameTo!.toLowerCase());
  // Um único outro caminho de código, com os dois lados visíveis no patch,
  // é um par rename/copy seguro mesmo sem as linhas `rename from/to`.
  const distinctOthers = [...new Map(others.map(path => [path.toLowerCase(), path])).values()];
  const safePair = distinctOthers.length === 1 && refs.paths.some(same) && !isProtected && !operational
    && !protectedDiffPath(distinctOthers[0])
    && !operationalPathsSet.has(distinctOthers[0])
    && (!isRename || safeRename);
  // Várias seções do mesmo arquivo não são mistura; mistura é referenciar
  // outro material além do par seguro, cabeçalho inválido ou symlink.
  const mixed = refs.invalid || refs.symlink || (isRename && !safeRename)
    || (others.length > 0 && (!safePair || refs.sections > 1));
  // Dispensa só para modificação do nome operacional exato.
  const waivableOperational = operational && !refs.binary && !mixed && !isRename && !creation && !deletion;
  const base = {
    protected: isProtected, operational, waivableOperational,
    binary: refs.binary, empty, mixed, creation, deletion, rename: isRename,
    encoded: encodedName(file),
  };
  if (isProtected) return { ...base, safe: false, reason: "protected" };
  if (mixed) return { ...base, safe: false, reason: isRename ? "unsafe-rename" : "mixed" };
  if (operational) return { ...base, safe: false, reason: "operational" };
  if (refs.binary) return { ...base, safe: false, reason: "binary" };
  return { ...base, safe: true };
}
