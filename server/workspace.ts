import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { HttpError } from "./errors";

export async function resolveWorkspace(root: string, input: string, allowAny = false): Promise<string> {
  const [base, target] = await Promise.all([realpath(root), realpath(resolve(root, input))]).catch(() => {
    throw new HttpError(400, "Workspace inexistente ou inacessível.");
  });
  if (!allowAny) {
    const path = relative(base, target);
    if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
      throw new HttpError(400, "O projeto precisa estar dentro de WORKSPACE_ROOT.");
    }
  }
  if (!(await stat(target)).isDirectory()) throw new HttpError(400, "O workspace precisa ser uma pasta.");
  return target;
}
