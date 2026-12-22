import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeSessionExport, parseSessionExport, SESSION_EXPORT_MAX_BYTES } from "../shared/session-export";

test("parseSessionExport: formato V1 (info/messages/parts), sem raciocinio nem saida de ferramenta", () => {
  const raw = JSON.stringify({
    info: { id: "ses_123", title: "Corrigir login", directory: "E:\\projeto" },
    messages: [
      { info: { role: "user" }, parts: [{ type: "text", text: "Corrija o login, apiKey=sk-segredo123456" }] },
      { info: { role: "assistant" }, parts: [
        { type: "reasoning", text: "pensamento interno secreto" },
        { type: "text", text: "Achei o bug no token." },
        { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "src/login.ts" }, output: "conteudo inteiro do arquivo" } },
        { type: "step-finish" },
      ] },
    ],
  });
  const parsed = parseSessionExport(raw);
  assert.equal(parsed.title, "Corrigir login");
  assert.equal(parsed.sessionId, "ses_123");
  assert.equal(parsed.messageCount, 2);
  assert.equal(parsed.userCount, 1);
  assert.equal(parsed.assistantCount, 1);
  assert.match(parsed.context, /### Usuário/);
  assert.match(parsed.context, /Achei o bug/);
  assert.match(parsed.context, /\[ferramenta: edit · concluída · src\/login\.ts\]/);
  assert.doesNotMatch(parsed.context, /pensamento interno/);
  assert.doesNotMatch(parsed.context, /conteudo inteiro/);
  assert.doesNotMatch(parsed.context, /sk-segredo/);
});

test("parseSessionExport: formato V2 (text plano e content) e titulo derivado", () => {
  const raw = JSON.stringify({
    info: { id: "ses_9" },
    messages: [
      { type: "user", text: "Continuar a migracao do banco" },
      { type: "assistant", content: [{ type: "text", text: "Migracao aplicada." }, { type: "reasoning", text: "oculto" }] },
    ],
  });
  const parsed = parseSessionExport(raw);
  assert.equal(parsed.title, "Continuar a migracao do banco");
  assert.match(parsed.context, /Migracao aplicada\./);
  assert.doesNotMatch(parsed.context, /oculto/);
});

test("parseSessionExport: rejeita JSON invalido e arquivo sem mensagens; trunca o meio", () => {
  assert.throws(() => parseSessionExport("nao e json"), /JSON válido/);
  assert.throws(() => parseSessionExport(JSON.stringify({ info: {}, messages: [] })), /sem mensagens/);
  assert.throws(() => parseSessionExport(JSON.stringify({ messages: [{ info: { role: "system" }, parts: [{ type: "text", text: "x" }] }] })), /aproveitáveis/);
  const big = JSON.stringify({ info: { title: "Grande" }, messages: [
    { info: { role: "user" }, parts: [{ type: "text", text: "inicio " + "a".repeat(5000) }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "fim " + "b".repeat(5000) }] },
  ] });
  const parsed = parseSessionExport(big, 2000);
  assert.equal(parsed.truncated, true);
  assert.ok(parsed.context.length <= 2000);
  assert.match(parsed.context, /meio da sessão omitido/);
  assert.match(parsed.context, /inicio/);
});

test("exportacao com BOM UTF-8 ou UTF-16 do Windows preserva acentos", () => {
  const raw = JSON.stringify({ messages: [{ role: "user", text: "Continuar sessão de validação" }] });
  assert.equal(parseSessionExport("\uFEFF" + raw).title, "Continuar sessão de validação");
  const utf16le = Buffer.from("\uFEFF" + raw, "utf16le");
  const utf16be = Buffer.from(utf16le).swap16();
  for (const bytes of [Buffer.from("\uFEFF" + raw, "utf8"), utf16le, utf16be]) {
    assert.equal(parseSessionExport(decodeSessionExport(bytes)).title, "Continuar sessão de validação");
  }
  assert.throws(() => decodeSessionExport(new Uint8Array([0xff, 0xff])), /UTF-8 ou UTF-16/);
});

test("limite de exportacao de 64 MB inclui bytes multibyte e recusa excesso", () => {
  assert.throws(() => parseSessionExport("x".repeat(SESSION_EXPORT_MAX_BYTES + 1)), /64 MB/);
  assert.throws(() => parseSessionExport("ã".repeat(SESSION_EXPORT_MAX_BYTES / 2 + 1)), /64 MB/);
  assert.throws(() => decodeSessionExport(new Uint8Array(SESSION_EXPORT_MAX_BYTES + 1)), /64 MB/);
});
