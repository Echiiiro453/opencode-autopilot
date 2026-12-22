import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Project root, independent of the process working directory. */
export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Resolve a configured path relative to the project root, never to the cwd. */
export function resolveFromProject(path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(projectRoot, path);
}

export function parsePort(value: string | undefined, fallback = 4310): number {
  const port = value === undefined || value.trim() === "" ? fallback : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`PORT inválida: ${value ?? ""}. Use um inteiro entre 1 e 65535.`);
  }
  return port;
}

/** The project requires Node >= 22.13 (see package.json engines). */
export function isSupportedNode(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(part => Number.parseInt(part, 10) || 0);
  return major > 22 || (major === 22 && minor >= 13);
}
