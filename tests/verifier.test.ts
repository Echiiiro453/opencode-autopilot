import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVerifierPrompt, parseVerifierReply, validateReferences, verifierEvidence, type VerifierBundle } from "../server/verifier";
import { completeDelivery, requestProgress } from "../server/etapas-evidence";
import { reviewSchema } from "../server/supervised-protocol";

const bundle: VerifierBundle = {
  objective: "Corrija a saída", instructions: "Teste também", result: "Resolvido",
  validationCommand: "npm test", validationOutput: "1 passou", revision: "abc",
  diffs: [{ file: "src/a.ts", patch: "+return true;" }], diffsTruncated: false,
};
function cite(path: string, quote: string, data = bundle) {
  return { path, quote, pageId: verifierEvidence(data).pages.find(p => p.path === path)!.id };
}
const approved = { approved: true, justification: "Conferido", gaps: [], references: [cite("src/a.ts", "+return true;")] };

test("verificador tolera cercas, aspas curvas, vírgula final e quebras de linha", () => {
  const raw = '```json\n{“approved”:false,"justification":"falta\nteste","gaps":["teste"],}\n```';
  assert.deepEqual(parseVerifierReply(raw), { approved: false, justification: "falta\nteste", gaps: ["teste"], references: [] });
  assert.deepEqual(parseVerifierReply(`Observação: ${JSON.stringify(approved)}`), approved);
});

test("E04 R2: aprovação exige pageId entregue, rejeição aceita caminho e trecho", () => {
  const ref = { path: "src/a.ts", quote: "+return true;" };
  const without = { ...approved, references: [ref] };
  assert.throws(() => parseVerifierReply(JSON.stringify(without)));
  assert.throws(() => validateReferences(without, bundle));
  const review = { ambiguity: "", omissions: [], verdicts: [{ requirementId: "R001", approved: true,
    evidenceIds: [], justification: "Conferido", references: [ref] }] };
  assert.equal(reviewSchema.safeParse(review).success, false);
  assert.ok(reviewSchema.safeParse({ ...review, verdicts: [{ ...review.verdicts[0], references: approved.references }] }).success);
  validateReferences({ ...without, approved: false, gaps: ["Revisar"] }, bundle);
  validateReferences(approved, bundle);
});

test("E04 R2: patches ausentes, inválidos, binários e sensíveis bloqueiam o verificador", () => {
  for (const data of [{ ...bundle, diffsUnavailable: true },
    ...[".env", "../fora.ts", "asset.bin", "empty"].map(file => ({ ...bundle,
      diffs: [...bundle.diffs, { file, patch: file === "asset.bin" ? "\0" : file === "empty" ? "" : "OCULTO" }] }))]) {
    const d = verifierEvidence(data);
    assert.equal(d.counts.pending, 1);
    assert.equal(d.omissions[0].source, "capture");
    assert.ok(!buildVerifierPrompt(data).includes("OCULTO"));
    assert.throws(() => validateReferences(approved, data), /pendentes/);
  }
  const waived = { ...bundle, diffs: [...bundle.diffs, { file: ".env", patch: "OCULTO" }], evidenceExclusions: [".env"] };
  assert.equal(verifierEvidence(waived).counts.waived, 1);
  assert.equal(verifierEvidence(waived).omissions[0].source, "config");
  validateReferences(approved, waived);
});

test("E04 R2: índice paginado bloqueia aprovação até o fim e permite solicitar a última página", () => {
  const data = { ...bundle, result: "citação repetida\n" + "x".repeat(3_500_000) + "citação repetida" };
  let delivery = verifierEvidence(data);
  assert.ok(delivery.available.length > 100 && delivery.nextIndex);
  assert.throws(() => validateReferences(approved, data, delivery), /pendentes/);
  const entries = [...delivery.available];
  while (delivery.nextIndex) {
    const { indexOffset } = requestProgress([delivery.nextIndex], delivery);
    delivery = verifierEvidence({ ...data, indexOffset });
    entries.push(...delivery.available);
  }
  assert.equal(new Set(entries.map(p => p.id)).size, delivery.counts.omitted);
  assert.ok(completeDelivery(delivery, data.revision));
  assert.ok(!completeDelivery({ ...delivery, unindexedFiles: 1 }, data.revision));
  const first = entries[0], last = entries.at(-1)!;
  assert.throws(() => validateReferences({ ...approved, references: [{ path: first.path, quote: "citação repetida",
    pageId: first.id }] }, data, delivery), /Referência/);
  requestProgress([last.id], delivery);
  const extra = verifierEvidence({ ...data, needsPages: [last.id] });
  assert.ok(extra.pages.some(p => p.id === last.id));
  assert.ok(buildVerifierPrompt(data, extra).length <= 300_000);
});

test("verificador exige contrato estrito e referências literais no caminho certo", () => {
  for (const patch of [{ approved: "true" }, { approved: false }, { references: [] }, { extra: true },
    { justification: " " }, { justification: "a".repeat(4001) }, { gaps: ["a".repeat(2001)] },
    { references: Array(51).fill(approved.references[0]) }]) {
    assert.throws(() => parseVerifierReply(JSON.stringify({ ...approved, ...patch })));
  }
  assert.equal(validateReferences(approved, bundle), approved);
  for (const path of ["validacao.txt", "src/ausente.ts"]) {
    assert.throws(() => validateReferences({ ...approved, references: [...approved.references, { ...approved.references[0], path }] }, bundle));
  }
  validateReferences({ ...approved, references: [
    cite("objetivo.txt", "Corrija"), cite("instrucoes.txt", "Teste"),
    cite("resultado-execucao.txt", "Resolvido"), cite("validacao.txt", "passou"),
  ] }, bundle);
});

test("somente evidências exibidas após cortes e redação aceitam citações", () => {
  const huge = "x".repeat(310_000);
  const data = { ...bundle, objective: huge, instructions: huge, result: "oculto" + huge + "fim",
    validationOutput: huge + "Bearer segredo", diffs: [{ file: "a", patch: huge.slice(0, -9000) + "omitido" + huge.slice(-9000) + "fim-patch" }] };
  const prompt = buildVerifierPrompt(data);
  assert.ok(prompt.length <= 300_000);
  assert.match(prompt, /truncado/);
  assert.match(prompt, /fim/);
  validateReferences({ ...approved, references: [cite("a", "fim-patch", data)] }, data);
  assert.doesNotMatch(prompt, /segredo|oculto|omitido/);
  for (const [path, quote] of [["resultado-execucao.txt", "oculto"], ["validacao.txt", "segredo"], ["a", "omitido"]]) {
    const ref = cite(path, quote, data);
    assert.throws(() => validateReferences({ ...approved, references: [ref] }, data));
  }
});
