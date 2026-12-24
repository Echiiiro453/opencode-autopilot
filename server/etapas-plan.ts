import { z } from "zod";
import type { EtapaConstraint, EtapaPlan, EtapaRequirement, UnitClassification } from "../shared/etapas";
import { documentVersion, markdownIndex, type MarkdownUnit } from "./etapas-markdown";

const nonempty = z.string().regex(/\S/);
const ids = z.array(nonempty);
const verification = z.enum(["test", "review"]);
export const etapaPlanSchema = z.strictObject({
  version: z.literal(1), documentVersion: nonempty, constraints: ids,
  stages: z.array(z.strictObject({
    id: nonempty, title: nonempty, requirements: ids.min(1, "Etapa vazia"),
    dependsOn: ids, commands: ids
  })).min(1, "Plano sem etapas")
});

const offset = z.int().nonnegative();
const requirementSchema = z.strictObject({
  id: nonempty, source: nonempty, acceptance: nonempty, stageId: nonempty, unitId: nonempty,
  kind: z.enum(["obligation", "option", "constraint", "reference"]),
  verification, testCommandId: nonempty.optional(), caseNames: ids.optional(),
  optionalDecision: z.enum(["deferred", "rejected", "accepted"]).optional(),
  position: z.strictObject({ start: offset, end: offset, startLine: offset, endLine: offset })
});
const constraintSchema = z.strictObject({
  id: nonempty, rule: z.string().regex(/\S/, "Restrição sem regra de aplicação"),
  verification, appliesToAllStages: z.literal(true)
});

export interface PlanContext {
  units: readonly MarkdownUnit[];
  storedText: string;
  registeredCommandIds: Iterable<string>;
  existingRequirementIds: Iterable<string>;
  requirements: readonly EtapaRequirement[];
  constraints?: readonly EtapaConstraint[];
}

function byId<T extends { id: string }>(values: readonly T[], label: string) {
  const map = new Map<string, T>();
  for (const value of values) {
    if (map.has(value.id)) throw new Error(`${label}: ID duplicado ${value.id}`);
    map.set(value.id, value);
  }
  return map;
}

function validateDependencies(plan: EtapaPlan) {
  const stages = byId(plan.stages, "Etapa");
  const active = new Set<string>(), done = new Set<string>();
  function visit(id: string) {
    if (done.has(id)) return;
    if (active.has(id)) throw new Error(`Ciclo de dependências: ${id}`);
    const stage = stages.get(id);
    if (!stage) throw new Error(`Dependência inexistente: ${id}`);
    active.add(id);
    for (const dep of stage.dependsOn) {
      if (dep === id) throw new Error(`Autorreferência: ${id}`);
      visit(dep);
    }
    active.delete(id);
    done.add(id);
  }
  for (const id of stages.keys()) visit(id);
}

export function validatePlan(input: unknown, ctx: PlanContext): EtapaPlan {
  const plan = etapaPlanSchema.parse(input);
  if (plan.documentVersion !== documentVersion(ctx.storedText)) throw new Error("Versão do documento divergente");
  validateDependencies(plan);
  const rules = byId(z.array(constraintSchema).parse(ctx.constraints ?? []), "Restrição");
  const selected = new Set(plan.constraints);
  if (selected.size !== plan.constraints.length) throw new Error("Restrição duplicada");
  for (const id of selected) if (!rules.has(id)) throw new Error(`Restrição sem regra de aplicação: ${id}`);
  for (const id of rules.keys()) if (!selected.has(id)) throw new Error(`Restrição omitida: ${id}`);

  const units = byId(ctx.units, "Unidade");
  const { locate } = markdownIndex(ctx.storedText);
  const commands = new Set(ctx.registeredCommandIds);
  const requirements = byId(z.array(requirementSchema).parse(ctx.requirements), "Requisito");
  const assigned = new Set<string>();
  for (const stage of plan.stages) {
    for (const cmd of stage.commands) {
      if (!commands.has(cmd)) throw new Error(`Comando não registrado: ${cmd}`);
    }
    let work = false;
    for (const id of stage.requirements) {
      if (assigned.has(id)) throw new Error(`Requisito duplicado: ${id}`);
      assigned.add(id);
      const r = requirements.get(id);
      if (!r) throw new Error(`Requisito desconhecido: ${id}`);
      if (r.stageId !== stage.id) throw new Error(`Etapa responsável divergente: ${id}`);
      if ((r.kind === "option") !== (r.optionalDecision !== undefined)) throw new Error(`Decisão opcional inválida: ${id}`);
      if (r.kind === "obligation" || r.optionalDecision === "accepted") work = true;
      if (r.testCommandId && !commands.has(r.testCommandId)) throw new Error(`Comando não registrado: ${r.testCommandId}`);
      if (r.verification === "test" && (!r.testCommandId || !stage.commands.includes(r.testCommandId))) {
        throw new Error(`Teste sem comando da etapa: ${id}`);
      }
      const unit = units.get(r.unitId);
      const p = r.position;
      const found = locate(r.source, p.start);
      if (!unit || !found || found.start !== p.start || found.end !== p.end ||
          found.startLine !== p.startLine || found.endLine !== p.endLine ||
          p.start < unit.start || p.end > unit.end) throw new Error(`Origem literal inválida: ${id}`);
    }
    if (!work) throw new Error(`Etapa sem obrigação ou opção aceita: ${stage.id}`);
  }
  for (const id of [...ctx.existingRequirementIds, ...requirements.keys()]) {
    if (!assigned.has(id)) throw new Error(`Requisito órfão: ${id}`);
  }
  return plan;
}

export function eligibleStages(plan: EtapaPlan, approved: ReadonlySet<string>) {
  return plan.stages.filter(s => !approved.has(s.id) && s.dependsOn.every(id => approved.has(id)));
}

/** An additive reread. Never overwrite an earlier criterion with a different one. */
export function unifyRequirements(previous: readonly EtapaRequirement[], next: readonly EtapaRequirement[]) {
  const merged: EtapaRequirement[] = [];
  const identities = new Map<string, number>();
  const keys = new Map<string, string>();
  const seenThisRead = new Set<string>();
  const newIds: string[] = [], changedIds = new Set<string>();
  function add(r: EtapaRequirement, reread: boolean) {
    const key = JSON.stringify([r.source, r.acceptance]);
    if (keys.has(r.id) && keys.get(r.id) !== key) throw new Error(`Critérios conflitantes: ${r.id}`);
    keys.set(r.id, key);
    const repeated = seenThisRead.has(key);
    seenThisRead.add(key);
    const index = identities.get(key);
    if (index === undefined) {
      identities.set(key, merged.length);
      merged.push(r);
      if (reread) newIds.push(r.id);
      return;
    }
    const old = merged[index];
    if (old.kind !== r.kind || old.optionalDecision !== r.optionalDecision || old.verification !== r.verification ||
        old.testCommandId !== r.testCommandId || JSON.stringify(old.caseNames ?? []) !== JSON.stringify(r.caseNames ?? [])) {
      throw new Error(`Condições conflitantes: ${old.id}`);
    }
    const a = old.position, b = r.position;
    if (old.stageId !== r.stageId || old.unitId !== r.unitId || a.start !== b.start || a.end !== b.end ||
        a.startLine !== b.startLine || a.endLine !== b.endLine) {
      if (repeated) throw new Error(`Origens conflitantes: ${old.id}`);
      changedIds.add(old.id);
      merged[index] = { ...r, id: old.id };
    }
  }
  previous.forEach(r => add(r, false));
  seenThisRead.clear();
  next.forEach(r => add(r, true));
  return { merged, newIds, changedIds: [...changedIds] };
}

const labels = new Set<UnitClassification>(["obligation", "constraint", "reference", "example", "informational"]);

/** For oversized units only the individual part IDs count as evidence of coverage. */
export function coverageReport(units: readonly MarkdownUnit[], classifications: ReadonlyMap<string, UnitClassification>) {
  const unclassified: string[] = [];
  let classified = 0, totalChars = 0, coveredChars = 0;
  for (const unit of units) {
    for (const span of unit.parts.length ? unit.parts : [unit]) {
      const size = span.end - span.start;
      totalChars += size;
      const label = classifications.get(span.id);
      if (label && labels.has(label)) {
        classified++;
        coveredChars += size;
      } else unclassified.push(span.id);
    }
  }
  return { classified, unclassified, totalChars, coveredChars };
}

/** A first-pass plan has no trustworthy exclusion list, even for examples or annex titles. */
export function secondReadFocus(_previousPlan: EtapaPlan, units: readonly MarkdownUnit[]) {
  return units.map(unit => unit.id);
}
