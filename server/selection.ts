import { z } from "zod";
import type { TaskSelection } from "../shared/types";

export const modelId = z.string().trim().max(200).regex(/^[^/\s]+\/[^\s]+$/, "Use provider/model.");
export const agentId = z.string().trim().max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Agente inválido.");
export const subagents = z.array(agentId).max(8);
export const subagentModels = z.array(z.object({ agent: agentId, model: modelId }).strict()).max(8);
export const parallelism = z.number().int().min(1).max(8);

export function checkDelegation(input: Pick<TaskSelection, "subagents" | "subagentModels">, ctx: z.RefinementCtx) {
  const items = input.subagentModels ?? [];
  if (new Set(items.map(item => item.agent)).size !== items.length
    || items.some(item => input.subagents && !input.subagents.includes(item.agent))) {
    ctx.addIssue({ code: "custom", path: ["subagentModels"], message: "Cada modelo deve pertencer a um subagente selecionado, sem duplicatas." });
  }
}

const editable = (schema: z.ZodString) => z.preprocess(
  value => typeof value === "string" && !value.trim() ? null : value, schema.nullable().optional());

export const selectionEditSchema = z.object({
  model: editable(modelId), agent: editable(agentId), verifierModel: editable(modelId),
  subagents: subagents.optional(), subagentModels: subagentModels.optional(),
  maxParallelSubagents: parallelism.optional(),
}).strict().superRefine(checkDelegation).refine(input => Object.keys(input).length > 0, "Informe pelo menos um campo.");

export type SelectionEdit = z.infer<typeof selectionEditSchema>;
