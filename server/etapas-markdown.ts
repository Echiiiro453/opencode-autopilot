import { createHash } from "node:crypto";
import type { MarkdownPosition } from "../shared/etapas";

export interface MarkdownPart extends MarkdownPosition {
  id: string;
  unitId: string;
  requiresCoverage: true;
}

export interface MarkdownUnit extends MarkdownPosition {
  id: string;
  kind: "heading" | "paragraph" | "listItem" | "table" | "fence" | "blockquote";
  parts: MarkdownPart[];
}

export function documentVersion(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function splitsPair(text: string, offset: number) {
  return /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(offset));
}

/** Only the recognition view strips BOM and line endings. Every offset is native. */
export function markdownIndex(text: string) {
  const starts = [0];
  for (const m of text.matchAll(/\r\n?|\n/g)) starts.push(m.index! + m[0].length);
  function lineAt(offset: number) {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (starts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return lo + 1;
  }
  function position(start: number, end: number): MarkdownPosition {
    return { start, end, startLine: lineAt(start), endLine: lineAt(end - 1) };
  }
  function locate(substring: string, from = 0) {
    const start = text.indexOf(substring, from);
    const end = start + substring.length;
    if (!substring || start < 0 || splitsPair(text, start) || splitsPair(text, end)) return undefined;
    return position(start, end);
  }
  return { starts, position, locate };
}

export function locate(text: string, substring: string) {
  return markdownIndex(text).locate(substring);
}

const fence = /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})/;
const heading = /^ {0,3}#{1,6}(?:\s|$)/;
const item = /^\s*(?:[-+*]|\d{1,9}[.)])(?:\s|$)/;
const quote = /^ {0,3}>/;

function openingMarker(line: string) {
  return fence.exec(line.replace(item, ""))?.[1];
}

export function readMarkdown(text: string, charBudget = 20_000) {
  if (!Number.isSafeInteger(charBudget) || charBudget < 2) throw new Error("Orçamento mínimo: 2 unidades UTF-16.");
  const { starts, position } = markdownIndex(text);
  const lines = starts.map((start, i) => text.slice(start, starts[i + 1]).replace(/[\r\n]+$/, ""));
  lines[0] = lines[0].replace(/^\uFEFF/, "");
  function table(i: number) {
    const divider = lines[i + 1];
    return lines[i].includes("|") && divider?.includes("|") &&
      divider.trim().replace(/^\||\|$/g, "").split("|").every(cell => /^:?-+:?$/.test(cell.trim()));
  }
  function kindAt(i: number): MarkdownUnit["kind"] {
    const line = lines[i];
    if (openingMarker(line)) return "fence";
    if (heading.test(line)) return "heading";
    if (quote.test(line)) return "blockquote";
    if (item.test(line)) return "listItem";
    return table(i) ? "table" : "paragraph";
  }

  const units: MarkdownUnit[] = [];
  let i = 0;
  while (i < lines.length && starts[i] < text.length) {
    const start = starts[i];
    while (i + 1 < lines.length && !lines[i].trim()) i++;
    const kind = kindAt(i);
    const first = lines[i++];
    if (kind === "fence") {
      const marker = openingMarker(first)!;
      const indent = item.exec(first)?.[0].length ?? 0;
      const close = new RegExp(`^ {0,${indent + 3}}${marker[0]}{${marker.length},}[ \\t]*$`);
      while (i < lines.length && !close.test(lines[i++])) { /* consume through closing fence or EOF */ }
    } else if (kind === "blockquote") {
      while (i < lines.length && quote.test(lines[i])) i++;
    } else if (kind === "table") {
      i++; // divider
      while (i < lines.length && lines[i].includes("|") && kindAt(i) === "paragraph") i++;
    } else if (kind !== "heading") {
      while (i < lines.length && lines[i].trim() && kindAt(i) === "paragraph") i++;
    }
    // Own adjacent separators too, so coverage spans the exact stored string.
    while (i < lines.length && !lines[i].trim()) i++;
    const end = starts[i] ?? text.length;
    const id = `u${units.length + 1}`;
    const parts: MarkdownPart[] = [];
    if (end - start > charBudget) {
      for (let a = start; a < end;) {
        let b = Math.min(a + charBudget, end);
        if (splitsPair(text, b)) b--;
        parts.push({ id: `${id}:part:${parts.length + 1}`, unitId: id, requiresCoverage: true, ...position(a, b) });
        a = b;
      }
    }
    units.push({ id, kind, ...position(start, end), parts });
  }
  return { text, version: documentVersion(text), units };
}
