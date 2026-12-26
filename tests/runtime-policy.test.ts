import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inventoryHash, normalizeRuntime, runtimeRevision } from "../server/runtime-policy";
import { backupProject, revision, sensitive } from "../server/supervised-files";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

function workspace(t: { after: (fn: () => void) => void }, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "runtime-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

test("sensitive cobre cookies/credentials/métricas/sessões e variantes, sem pegar código", () => {
  for (const path of [
    ".env", ".env.local", "credentials", "credentials.json", "aws-credentials.txt", "creds.db",
    "cookies.json", "Cookie.txt", ".cookies", "auth/cookies.sqlite", "cookie-jar.dat", "cookies-muse.txt",
    "metrics.json", "gateway-metrics.log", "metrics_history.jsonl", "métricas.json", "metricas.db",
    "session.json", "sessions.db", "sessões.json", "session-data/state.bin", "auth.json", "tokens.json",
    "certs/server.pem", "id_rsa", ".npmrc",
    // Achado 1 da auditoria: nomes alternativos de credencial e direnv,
    // em qualquer diretório/caixa, inclusive diretório de chaves.
    "api-key.txt", "API-KEY.TXT", "config/private-key.txt", "private_key.json",
    "deploy/access-key", "client-secret.txt", ".envrc", "sub/.envrc", "envrc.local",
    "api-keys/prod.txt", "private-keys/id.txt",
  ]) assert.equal(sensitive(path), true, path);
  for (const path of [
    "src/session.ts", "src/metrics.ts", "src/cookies.ts", "src/auth/login.ts",
    "src/session-manager.tsx", "docs/metrics-guide.md", "author.json", "src/index.ts",
    "server.py", "src/api-key.ts", "src/private-key-loader.py", "docs/api-key-guide.md",
  ]) assert.equal(sensitive(path), false, path);
});

test("ADS NTFS em elegível recusa antes da configuração e entre capturas (Windows)", (t) => {
  if (process.platform !== "win32") { t.skip("ADS NTFS é específico do Windows"); return; }
  for (const name of ["cookies-muse.txt", "metrics_history.jsonl"]) {
    // Entre capturas: hash de presença não pode ficar estável com ADS novo.
    const root = workspace(t, { [name]: "base" });
    const policy = normalizeRuntime(root, [name], []);
    assert.ok(runtimeRevision(root, policy).hash);
    try { writeFileSync(join(root, `${name}:payload`), "x"); }
    catch { t.skip("sistema de arquivos temporário sem suporte a ADS/permissão"); return; }
    assert.throws(() => runtimeRevision(root, policy), /fluxo alternativo \(ADS\)/, name);
    // Antes da configuração: normalizeRuntime também recusa.
    assert.throws(() => normalizeRuntime(root, [name], []), /fluxo alternativo \(ADS\)/, name);
  }
});

test("normalizeRuntime aceita só os dois literais na raiz, nunca .gitignore", (t) => {
  const root = workspace(t, { "src/index.ts": "x" });
  const policy = normalizeRuntime(root + "/", ["metrics_history.jsonl", "cookies-muse.txt", "cookies-muse.txt"], ["cookies-muse.txt"]);
  assert.deepEqual(policy, {
    version: 1, profile: "muse-gateway", root: realpathSync(root),
    paths: ["cookies-muse.txt", "metrics_history.jsonl"], critical: ["cookies-muse.txt"],
  }); // sobreposição com critical é aceita: critical prevalece
  for (const bad of [".gitignore", "runtime/cookies-muse.txt", "./cookies-muse.txt", "Cookies-Muse.txt",
    "cookies-muse.txt.bak", "gateway.log", "metrics.json", "../cookies-muse.txt", "",
    "C:\\cookies-muse.txt", "/cookies-muse.txt", "cookies-muse.txt:private", "tests\\cookies-muse.txt",
    "sessions.json", "metrics_history.jsonl.old", "metrics_history.jsonl.bak", "tests//metrics_history.jsonl"])
    assert.throws(() => normalizeRuntime(root, [bad], []), /somente cookies-muse/, bad);
  assert.throws(() => normalizeRuntime(root, [], []), /não vazia/);
  assert.throws(() => normalizeRuntime(root, ["cookies-muse.txt"], [".gitignore"]), /somente cookies-muse/);
});

test("sem .git em ancestrais aceita; com .git, índice/HEAD rastreado ou erro recusa", (t) => {
  const plain = workspace(t, { "cookies-muse.txt": "a" });
  assert.ok(normalizeRuntime(plain, ["cookies-muse.txt"], []));

  const repo = workspace(t, { "cookies-muse.txt": "a", "src/index.ts": "x" });
  git(repo, "init", "-q");
  // HEAD não nascido + não rastreado + fora do .gitignore: aceito.
  assert.ok(normalizeRuntime(repo, ["cookies-muse.txt"], []));
  git(repo, "add", "cookies-muse.txt");
  assert.throws(() => normalizeRuntime(repo, ["cookies-muse.txt"], []), /índice ou no HEAD/);
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  git(repo, "commit", "-qm", "init");
  git(repo, "rm", "-q", "--cached", "cookies-muse.txt"); // sai do índice, fica no HEAD
  assert.throws(() => normalizeRuntime(repo, ["cookies-muse.txt"], []), /índice ou no HEAD/);
  // Critical prevalece: rastreado deixa de ser elegível e é aceito.
  assert.ok(normalizeRuntime(repo, ["cookies-muse.txt"], ["cookies-muse.txt"]));

  const corrupt = workspace(t, { "cookies-muse.txt": "a" });
  mkdirSync(join(corrupt, ".git"));
  assert.throws(() => normalizeRuntime(corrupt, ["cookies-muse.txt"], []), /erro do Git/);
});

test("runtimeRevision não lê corpo elegível: marcador estável + metadados privados", (t) => {
  const root = workspace(t, {
    "src/index.ts": "export {}", "cookies-muse.txt": "segredo-1", "metrics_history.jsonl": "{}",
  });
  const policy = normalizeRuntime(root, ["cookies-muse.txt", "metrics_history.jsonl"], []);
  const strict = runtimeRevision(root);
  assert.equal(strict.observations, undefined);
  assert.equal(strict.files["cookies-muse.txt"].size, 9);
  assert.equal(inventoryHash(strict.files), strict.hash);
  assert.equal(inventoryHash(revision(root).files, null), strict.hash);

  const a = runtimeRevision(root, policy);
  assert.equal(a.files["cookies-muse.txt"].size, 0); // marcador, não o corpo
  assert.notEqual(a.files["cookies-muse.txt"].hash, strict.files["cookies-muse.txt"].hash);
  assert.match(a.observations!["cookies-muse.txt"], /^present;size=9;mtimeMs=\d+$/);
  assert.deepEqual(Object.keys(a.observations!).sort(), ["cookies-muse.txt", "metrics_history.jsonl"]);
  assert.equal(inventoryHash(a.files, policy), a.hash); // confere B salvo

  writeFileSync(join(root, "cookies-muse.txt"), "segredo-2-maior");
  const b = runtimeRevision(root, policy);
  assert.equal(b.hash, a.hash); // conteúdo/tamanho do elegível não muda o hash
  assert.deepEqual(b.files["cookies-muse.txt"], a.files["cookies-muse.txt"]);
  assert.match(b.observations!["cookies-muse.txt"], /^present;size=15;mtimeMs=\d+$/);

  rmSync(join(root, "metrics_history.jsonl"));
  const absent = runtimeRevision(root, policy);
  assert.notEqual(absent.hash, a.hash); // ausência vs presença altera o hash
  assert.equal(absent.files["metrics_history.jsonl"], undefined);
  assert.equal(absent.observations!["metrics_history.jsonl"], undefined); // só elegíveis presentes

  writeFileSync(join(root, "src/index.ts"), "export { x }");
  assert.notEqual(runtimeRevision(root, policy).hash, absent.hash); // código continua no hash
  assert.throws(() => runtimeRevision(root, { ...policy, root: join(root, "src") }), /root difere/);
});

test("elegível gigante não é lido nem conta bytes; critical sobreposto é lido", (t) => {
  const root = workspace(t, { "src/index.ts": "x", "cookies-muse.txt": "a" });
  truncateSync(join(root, "cookies-muse.txt"), 300 * 1024 * 1024); // esparso, acima do teto estrito
  const policy = normalizeRuntime(root, ["cookies-muse.txt"], []);
  const result = runtimeRevision(root, policy);
  assert.match(result.observations!["cookies-muse.txt"], /size=314572800/);
  assert.equal(result.files["cookies-muse.txt"].size, 0);
  assert.throws(() => revision(root), /256 MB/); // estrito continua lendo/contando

  const root2 = workspace(t, { "cookies-muse.txt": "um" });
  const critical = normalizeRuntime(root2, ["cookies-muse.txt"], ["cookies-muse.txt"]);
  const first = runtimeRevision(root2, critical);
  assert.deepEqual({ ...first.observations }, {});
  assert.equal(first.files["cookies-muse.txt"].size, 2); // lido normalmente
  writeFileSync(join(root2, "cookies-muse.txt"), "dois!!");
  assert.notEqual(runtimeRevision(root2, critical).hash, first.hash);
});

test("inventoryHash inclui política e raiz na identidade do B salvo", (t) => {
  const root = workspace(t, { "cookies-muse.txt": "a" });
  const other = workspace(t, { "cookies-muse.txt": "a" });
  const policy = normalizeRuntime(root, ["cookies-muse.txt"], []);
  const saved = runtimeRevision(root, policy);
  assert.equal(inventoryHash(saved.files, policy), saved.hash);
  assert.notEqual(inventoryHash(saved.files, { ...policy, critical: ["cookies-muse.txt"] }), saved.hash);
  assert.notEqual(inventoryHash(saved.files, { ...policy, paths: ["metrics_history.jsonl"] }), saved.hash);
  assert.notEqual(inventoryHash(saved.files, { ...policy, root: realpathSync(other) }), saved.hash);
  assert.notEqual(inventoryHash(saved.files), saved.hash);
  const tampered = { ...saved.files, "cookies-muse.txt": { hash: "0".repeat(64), size: 0 } };
  assert.notEqual(inventoryHash(tampered, policy), saved.hash);
  assert.throws(() => inventoryHash({ "../x": { hash: "0".repeat(64), size: 0 } }, policy));
});

test("literal como diretório/link é recusado", (t) => {
  const root = workspace(t);
  mkdirSync(join(root, "cookies-muse.txt"));
  writeFileSync(join(root, "cookies-muse.txt", "inner.txt"), "x");
  assert.throws(() => normalizeRuntime(root, ["cookies-muse.txt"], []), /arquivo regular/);
  const root2 = workspace(t, { "real/inner.txt": "x" });
  try { symlinkSync(join(root2, "real"), join(root2, "metrics_history.jsonl"), "junction"); }
  catch { return t.skip("Sistema sem suporte a junções."); }
  assert.throws(() => normalizeRuntime(root2, ["metrics_history.jsonl"], []), /arquivo regular/);
});

test("backup preservado: inventário estrito e cópia incluem sensíveis/runtime", (t) => {
  const root = workspace(t, {
    "src/index.ts": "x", "cookies-muse.txt": "cookie-secreto", "metrics_history.jsonl": "{\"m\":1}",
  });
  const backupRoot = workspace(t);
  const baseline = backupProject(root, backupRoot, { id: "obj-runtime" } as never);
  assert.equal(baseline.files["cookies-muse.txt"].size, 14);
  assert.equal(readFileSync(join(backupRoot, "obj-runtime/original/files/cookies-muse.txt"), "utf8"), "cookie-secreto");
  assert.equal(readFileSync(join(backupRoot, "obj-runtime/original/files/metrics_history.jsonl"), "utf8"), "{\"m\":1}");
  const manifest = JSON.parse(readFileSync(join(backupRoot, "obj-runtime/original/manifest.json"), "utf8"));
  assert.equal(manifest.hash, baseline.hash);
  assert.ok(manifest.files["cookies-muse.txt"]);
});

test("hard link, variante de caixa e .git inválido são recusados", (t) => {
  const hard = workspace(t, { "cookies-muse.txt": "a" });
  linkSync(join(hard, "cookies-muse.txt"), join(hard, "copia.txt"));
  assert.throws(() => normalizeRuntime(hard, ["cookies-muse.txt"], []), /hard link \(nlink=2\)/);

  const cased = workspace(t, { "Cookies-Muse.txt": "a" });
  assert.throws(() => normalizeRuntime(cased, ["cookies-muse.txt"], []), /variante de caixa/);

  const gitFile = workspace(t, { "cookies-muse.txt": "a", ".git": "gitdir: C:/nao-existe-runtime-policy\n" });
  assert.throws(() => normalizeRuntime(gitFile, ["cookies-muse.txt"], []), /erro do Git/);
});

test("Git com root em subpasta confere índice/HEAD no caminho certo", (t) => {
  const repo = workspace(t, { "cookies-muse.txt": "pai", "sub/cookies-muse.txt": "filho", "sub/src/index.ts": "x" });
  git(repo, "init", "-q");
  git(repo, "add", "cookies-muse.txt"); // rastreado no pai não bloqueia o filho
  const sub = join(repo, "sub");
  assert.ok(normalizeRuntime(sub, ["cookies-muse.txt"], []));
  git(repo, "add", "sub/cookies-muse.txt");
  assert.throws(() => normalizeRuntime(sub, ["cookies-muse.txt"], []), /índice ou no HEAD/);
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  git(repo, "commit", "-qm", "init");
  git(repo, "rm", "-q", "--cached", "sub/cookies-muse.txt"); // só no HEAD
  assert.throws(() => normalizeRuntime(sub, ["cookies-muse.txt"], []), /índice ou no HEAD/);
  writeFileSync(join(repo, ".git/HEAD"), "lixo\n");
  assert.throws(() => normalizeRuntime(sub, ["metrics_history.jsonl"], []), /HEAD inválido|erro do Git/);
});

test("mesmo nome, raízes diferentes; troca atômica, remoção, tipo e versão", t => {
  const parent = workspace(t, { "a/proj/cookies-muse.txt": "a", "b/proj/cookies-muse.txt": "b" });
  const root = join(parent, "a/proj");
  const file = join(root, "cookies-muse.txt");
  const policy = normalizeRuntime(root, ["cookies-muse.txt"], []);
  const a = runtimeRevision(root, policy);
  assert.throws(() => runtimeRevision(join(parent, "b/proj"), policy), /root difere/);
  assert.throws(() => runtimeRevision(root, { ...policy, version: 2 }), /inválida/);
  writeFileSync(file + ".tmp", "novo");
  renameSync(file + ".tmp", file);
  assert.equal(runtimeRevision(root, policy).hash, a.hash);
  rmSync(file);
  const absent = runtimeRevision(root, policy);
  assert.notEqual(absent.hash, a.hash);
  assert.equal(runtimeRevision(root, policy).hash, absent.hash);
  mkdirSync(file);
  assert.throws(() => runtimeRevision(root, policy), /regular/);
});

test("link simbólico criado após a configuração é bloqueado", t => {
  const root = workspace(t, { "entrega.txt": "a" });
  const policy = normalizeRuntime(root, ["cookies-muse.txt"], []);
  try { symlinkSync(join(root, "entrega.txt"), join(root, "cookies-muse.txt"), "file"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Windows sem privilégio para criar symlink de arquivo.");
    throw error;
  }
  assert.throws(() => runtimeRevision(root, policy), /regular/);
});

test("falha de leitura de subdiretório impede a captura completa", t => {
  const root = realpathSync(workspace(t, { "tests/unit.ts": "x" }));
  const policy = normalizeRuntime(root, ["cookies-muse.txt"], []);
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, "readdirSync", (...args: Parameters<typeof read>) => {
    if (args[0] === join(root, "tests")) throw Object.assign(new Error("EACCES simulado"), { code: "EACCES" });
    return read(...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => runtimeRevision(root, policy), /EACCES/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("troca por link bloqueia antes de abrir o alvo mesmo em sistemas sem privilégio de symlink", t => {
  const root = realpathSync(workspace(t, { "cookies-muse.txt": "a" }));
  const policy = normalizeRuntime(root, ["cookies-muse.txt"], []);
  const stat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (path: string) => path === join(root, "cookies-muse.txt")
    ? { isSymbolicLink: (): boolean => true } : stat(path));
  syncBuiltinESMExports();
  try { assert.throws(() => runtimeRevision(root, policy), /sem link/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
});
