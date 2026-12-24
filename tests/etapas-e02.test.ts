import assert from "node:assert/strict";
import { test } from "node:test";
import type { EtapaPlan, EtapaRequirement, UnitClassification } from "../shared/etapas";
import { locate, readMarkdown } from "../server/etapas-markdown";
import { coverageReport, eligibleStages, secondReadFocus, unifyRequirements, validatePlan } from "../server/etapas-plan";
import { criarMissao } from "./fixtures/etapas";

function mission() {
  const storedText = criarMissao();
  const { units, version } = readMarkdown(storedText);
  const requirements: EtapaRequirement[] = [
    "O executor deve preservar ação, café e 🧪.", "Aceite PNG válido.", "Preserve o vídeo no chat.",
    "Verifique as duas entregas.\nFIM_ETAPAS_96494"
  ].map((source, i) => {
    const position = locate(storedText, source)!;
    const unitId = units.find(u => u.start <= position.start && u.end >= position.end)!.id;
    return {
      id: `R${i + 1}`, stageId: `E${i + 1}`, source, position, unitId,
      kind: "obligation", acceptance: source, verification: "review"
    };
  });
  const plan: EtapaPlan = {
    version: 1, documentVersion: version, constraints: ["C1"],
    stages: requirements.map((r, i) => ({
      id: r.stageId, title: ["Leitura", "Imagem", "Vídeo", "Integração"][i],
      requirements: [r.id], dependsOn: [[], ["E1"], ["E1"], ["E2", "E3"]][i], commands: ["check"]
    }))
  };
  const ctx = {
    units, storedText, registeredCommandIds: new Set(["check"]), existingRequirementIds: requirements.map(r => r.id),
    requirements, constraints: [{ id: "C1", rule: "Preservar o trabalho existente", verification: "review" as const, appliesToAllStages: true as const }]
  };
  return { plan, ctx };
}

test("E02 T01: missão completa, E99 e AUTOPILOT_DONE inertes", () => {
  const { plan, ctx } = mission();
  const { storedText, units, requirements } = ctx;
  const headings = units.filter(u => u.kind === "heading").map(u => storedText.slice(u.start, u.end));
  assert.deepEqual(headings.flatMap(h => h.match(/\bE\d+\b/g) ?? []), ["E1", "E2", "E3", "E4"]);
  const example = units.find(u => storedText.slice(u.start, u.end).includes("AUTOPILOT_DONE"))!;
  assert.equal(example.kind, "fence");
  assert.match(storedText.slice(example.start, example.end), /## E99/);
  const last = requirements[3];
  assert.ok(last.position.start > 80_000);
  assert.equal(last.position.start, storedText.indexOf(last.source));
  assert.equal(last.position.end, 96_493);
  assert.equal(last.unitId, units.at(-1)!.id);
  assert.deepEqual(validatePlan(plan, ctx), plan);
});

test("E02 T02: BOM, CRLF, tabela, nota, cercas longas e anexo preservam origens", () => {
  const text = [
    "\uFEFF# ação 🧪", "café", "- item", "1. dois", "> citação", "| ação | café |", "| --- | :---: |", "| 🧪 | sim |",
    "~~~~md", "~~~", "## fictício", "~~~~~", "````js", "```", "## exemplo", "````",
    "###### Anexo", "[^1]: Deve preservar café 🧪."
  ].join("\r\n");
  const doc = readMarkdown(text);
  assert.equal(doc.text, text);
  assert.notEqual(doc.version, readMarkdown(text.replaceAll("\r", "")).version);
  assert.deepEqual(doc.units.map(u => u.kind), [
    "heading", "paragraph", "listItem", "listItem", "blockquote", "table", "fence", "fence", "heading", "paragraph"
  ]);
  assert.deepEqual(doc.units.map(u => [u.startLine, u.endLine]), [
    [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 8], [9, 12], [13, 16], [17, 17], [18, 18]
  ]);
  assert.equal(doc.units.map(u => text.slice(u.start, u.end)).join(""), text);
  for (const source of ["ação 🧪", "café", "citação", "| 🧪 | sim |", "~~~\r\n## fictício", "Deve preservar café 🧪."]) {
    const p = locate(text, source)!;
    assert.equal(text.slice(p.start, p.end), source);
    assert.ok(doc.units.some(u => u.start <= p.start && p.end <= u.end));
  }
  assert.equal(locate(text, "cafe"), undefined);
  const focus = secondReadFocus(mission().plan, doc.units);
  for (const i of [1, 6, 7, 8, 9]) assert.ok(focus.includes(doc.units[i].id));
});

test("E02: elegibilidade do grafo de integração", () => {
  const { plan, ctx } = mission();
  const valid = validatePlan(plan, ctx);
  const ready = (...ids: string[]) => eligibleStages(valid, new Set(ids)).map(s => s.id);
  assert.deepEqual(ready(), ["E1"]);
  assert.deepEqual(ready("E1"), ["E2", "E3"]);
  assert.deepEqual(ready("E1", "E2"), ["E3"]);
  assert.deepEqual(ready("E1", "E3"), ["E2"]);
  assert.deepEqual(ready("E1", "E2", "E3"), ["E4"]);
  assert.deepEqual(ready("E1", "E2", "E3", "E4"), []);
});

test("E02 T03: erros específicos, sem mutação dos dados", () => {
  const cases: [RegExp, (m: ReturnType<typeof mission>) => void][] = [
    [/Ciclo.*E1/, m => m.plan.stages[0].dependsOn.push("E4")],
    [/Autorreferência.*E1/, m => m.plan.stages[0].dependsOn.push("E1")],
    [/inexistente.*E99/, m => m.plan.stages[0].dependsOn.push("E99")],
    [/Etapa: ID duplicado E1/, m => m.plan.stages[1].id = "E1"],
    [/Etapa vazia/, m => m.plan.stages[1].requirements = []],
    [/Requisito duplicado: R1/, m => m.plan.stages[1].requirements.push("R1")],
    [/Requisito: ID duplicado R1/, m => m.ctx.requirements.push(m.ctx.requirements[0])],
    [/não registrado: shell/, m => m.plan.stages[0].commands.push("shell")],
    [/não registrado: shell/, m => m.ctx.requirements[0].testCommandId = "shell"],
    [/órfão: R4/, m => m.plan.stages.pop()],
    [/órfão: R5/, m => m.ctx.existingRequirementIds.push("R5")],
    [/Origem literal.*R1/, m => m.ctx.requirements[0].source = "ação inexistente"],
    [/Origem literal.*R1/, m => m.ctx.requirements[0].unitId = "u1"],
    [/Origem literal.*R1/, m => m.ctx.requirements[0].position.startLine++],
    [/Versão/, m => m.ctx.storedText += " "],
    [/sem regra/, m => m.ctx.constraints[0].rule = "  "],
    [/Decisão opcional/, m => m.ctx.requirements[0].kind = "option"],
    [/sem obrigação/, m => m.ctx.requirements.forEach(r => Object.assign(r, { kind: "option", optionalDecision: "deferred" }))],
    [/Unrecognized key/, m => Object.assign(m.plan.stages[0], { approved: true })]
  ];
  for (const [reason, mutate] of cases) {
    const m = mission();
    mutate(m);
    const before = structuredClone(m);
    assert.throws(() => validatePlan(m.plan, m.ctx), reason);
    assert.deepEqual(m, before);
  }
});

test("E02 T04: identidade estável, critérios distintos e conflito de condições", () => {
  const [r] = mission().ctx.requirements;
  const duplicate = { ...r, id: "outro" };
  assert.deepEqual(unifyRequirements([r], [duplicate]), { merged: [r], newIds: [], changedIds: [] });
  const distinct = { ...duplicate, acceptance: "Também preservar o BOM" };
  assert.deepEqual(unifyRequirements([r], [distinct]), { merged: [r, distinct], newIds: ["outro"], changedIds: [] });
  assert.throws(() => unifyRequirements([r], [{ ...duplicate, verification: "test" }]), /Condições conflitantes/);
  assert.throws(() => unifyRequirements([r], [r, { ...duplicate, stageId: "E2" }]), /Origens conflitantes/);
  assert.deepEqual(unifyRequirements([r], [{ ...duplicate, stageId: "E2" }]).changedIds, ["R1"]);
});

test("E02: cerca em item de lista e cerca sem fechamento não expõem títulos internos", () => {
  const text = "10. ~~~md\n    ## E99\n    ~~~\n## E1\n```md\n## E98";
  assert.deepEqual(readMarkdown(text).units.map(u => [u.kind, u.startLine, u.endLine]), [
    ["fence", 1, 3], ["heading", 4, 4], ["fence", 5, 6]
  ]);
});

test("E02: partes de cerca grande preservam emoji e exigem cobertura individual", () => {
  const text = "```md\n🧪## E99\nAUTOPILOT_DONE\n```\n";
  const { units } = readMarkdown(text, 7);
  assert.equal(units.length, 1);
  const [unit] = units;
  assert.equal(unit.kind, "fence");
  assert.ok(unit.parts.length > 1);
  assert.equal(unit.parts.map((p, i) => {
    assert.equal(p.unitId, unit.id);
    assert.equal(p.id, `${unit.id}:part:${i + 1}`);
    assert.ok(p.requiresCoverage && p.end - p.start <= 7);
    const slice = text.slice(p.start, p.end);
    assert.doesNotMatch(slice, /[\uD800-\uDFFF]/u);
    return slice;
  }).join(""), text);
  const labels = new Map<string, UnitClassification>([[unit.id, "example"]]);
  for (const p of unit.parts.slice(1)) labels.set(p.id, "example");
  const partial = coverageReport(units, labels);
  assert.deepEqual(partial.unclassified, [unit.parts[0].id]);
  assert.equal(partial.coveredChars, text.length - 6);
  labels.set(unit.parts[0].id, "informational");
  assert.deepEqual(coverageReport(units, labels), {
    classified: unit.parts.length, unclassified: [], totalChars: text.length, coveredChars: text.length
  });
});
