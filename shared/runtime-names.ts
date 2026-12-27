import { MUSE_RUNTIME_FILES } from "./types";

export const MAX_RUNTIME_NAMES = 32;
export const legacyName = (name: string) => (MUSE_RUNTIME_FILES as readonly string[]).includes(name);

// A single literal basename. No shell syntax, path separators, DOS aliases or wildcard patterns.
export function journalName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 96 && !/[^a-z0-9_.-]/.test(name)
    && /^[a-z0-9][a-z0-9_-]*\.(?:log|jsonl|ndjson)(?:\.old)?$/.test(name)
    && !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])\./.test(name);
}
export const runtimeName = (name: string) => legacyName(name) || journalName(name);
export type ProfileScope = "task" | "remember" | "forget";
