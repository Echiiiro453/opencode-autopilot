import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVerifierPrompt, parseVerifierReply, validateReferences, type VerifierBundle } from "../server/verifier";

const bundle: VerifierBundle = {
  objective: "Corrija a saída", instructions: "Teste também", result: "Resolvido",
  validationCommand: "npm test", validationOutput: "1 passou", revision: "abc",
  diffs: [{ file: "src/a.ts", patch: "+return true;" }], diffsTruncated: false,
};
const approved = { approved: true, justification: "Conferido", gaps: [], references: [{ path: "src/a.ts", quote: "+return true;" }] };

test("verificador tolera cercas, aspas curvas, vírgula final e quebras de linha", () => {
  const raw = '```json\n{“approved”:false,"justification":"falta\nteste","gaps":["teste"],}\n```';
  assert.deepEqual(parseVerifierReply(raw), { approved: false, justification: "falta\nteste", gaps: ["teste"], references: [] });
  assert.deepEqual(parseVerifierReply(`Observação: ${JSON.stringify(approved)}`), approved);
});

test("verificador exige contrato estrito e referências literais no caminho certo", () => {
  for (const patch of [{ approved: "true" }, { approved: false }, { references: [] }, { extra: true },
    { justification: " " }, { justification: "a".repeat(4001) }, { gaps: ["a".repeat(2001)] },
    { references: Array(51).fill(approved.references[0]) }]) {
    assert.throws(() => parseVerifierReply(JSON.stringify({ ...approved, ...patch })));
  }
  assert.equal(validateReferences(approved, bundle), approved);
  for (const path of ["validacao.txt", "src/ausente.ts"]) {
    assert.throws(() => validateReferences({ ...approved, references: [...approved.references, { path, quote: "return" }] }, bundle));
  }
  validateReferences({ ...approved, references: [
    { path: "objetivo.txt", quote: "Corrija" }, { path: "instrucoes.txt", quote: "Teste" },
    { path: "resultado-execucao.txt", quote: "Resolvido" }, { path: "validacao.txt", quote: "passou" },
  ] }, bundle);
});

test("somente evidências exibidas após cortes e redação aceitam citações", () => {
  const huge = "x".repeat(310_000);
  const data = { ...bundle, objective: huge, instructions: huge, result: "oculto" + huge + "fim",
    validationOutput: huge + "Bearer segredo", diffs: [{ file: "a", patch: huge + "omitido" }] };
  const prompt = buildVerifierPrompt(data);
  assert.ok(prompt.length <= 300_000);
  assert.match(prompt, /truncado/);
  assert.match(prompt, /fim/);
  assert.doesNotMatch(prompt, /segredo|oculto|omitido/);
  for (const [path, quote] of [["resultado-execucao.txt", "oculto"], ["validacao.txt", "segredo"], ["a", "omitido"]]) {
    assert.throws(() => validateReferences({ ...approved, references: [{ path, quote }] }, data));
  }
});
