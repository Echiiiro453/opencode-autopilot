import { defaultSupervisedLimits, type MarkdownInput } from "../shared/supervised";

export function parseCommands(text: string) {
  return text.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const [id, parser, ...command] = line.split("|").map(s => s.trim());
    if (!id || !["tap", "node", "pytest", "vitest"].includes(parser) || !command.join("|").trim()) {
      throw new Error("Comando inválido: use ID | parser | comando.");
    }
    return { id, parser, command: command.join("|").trim() };
  });
}

export function stagedPayload(form: FormData, files: MarkdownInput[], text: string, requestId: string) {
  if (files.length !== 1 || files[0].content.trim().length < 10) throw new Error("Selecione um único Markdown válido.");
  const limits = { ...defaultSupervisedLimits };
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    if (form.has(key)) limits[key] = Number(form.get(key));
  }
  return {
    requestId, files, name: form.get("title") ?? form.get("name"), workspace: form.get("workspace"),
    staged: true, rigorous: true, dualReview: true, autoStart: true,
    pauseForPlan: form.has("pauseForPlan"), readConcurrency: Number(form.get("readConcurrency") || 2),
    commands: parseCommands(text), limits, objectiveLimits: limits,
    ...Object.fromEntries(["model", "agent", "plannerModel", "reviewerModel", "leadModel"]
      .filter(key => form.get(key)).map(key => [key, form.get(key)])),
  };
}
