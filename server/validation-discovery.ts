import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Descobre o comando de validação determinística do workspace quando a
 * tarefa não configurou um: a autonomia total não depende de o usuário
 * lembrar de cadastrar o teste. Retorna "" quando nada reconhecível existe.
 */
export function discoverValidationCommand(workspace: string): string {
  const has = (name: string) => existsSync(join(workspace, name));
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const npm = process.platform === "win32" ? "npm.cmd" : "npm";
      const test = scripts.test?.trim();
      if (test && !/no test specified/i.test(test)) return `${npm} test`;
      const parts: string[] = [];
      if (scripts.check) parts.push(`${npm} run check`);
      if (scripts.build) parts.push(`${npm} run build`);
      if (parts.length) return parts.join(" && ");
    } catch { /* package.json ilegível: segue para os outros ecossistemas */ }
  }
  if (has("Cargo.toml")) return "cargo test";
  if (has("go.mod")) return "go test ./...";
  if (has("pyproject.toml") || has("pytest.ini") || has("tox.ini") || has("setup.cfg")) {
    return "python -m pytest";
  }
  if (has("pom.xml")) return process.platform === "win32" ? "mvn.cmd test" : "mvn test";
  if (has("gradlew.bat") && process.platform === "win32") return ".\\gradlew.bat test";
  if (has("gradlew")) return "./gradlew test";
  if (has("build.gradle") || has("build.gradle.kts")) return "gradle test";
  return "";
}
