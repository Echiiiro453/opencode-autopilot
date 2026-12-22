import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("data/supervised-smoke/run-ISIGM1/supervised.sqlite", { readOnly: true });
const rows = db.prepare("SELECT id, data FROM supervised_objectives ORDER BY rowid").all()
  .map(r => JSON.parse(r.data)).sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
const stamp = v => (v ? new Date(v).toISOString().slice(11, 19) : null);
for (const o of rows) {
  console.log("====", o.sourcePath, o.status, o.phase, "| reason:", o.reason.slice(0, 120));
  console.log("corrections:", o.corrections, "noProgress:", o.noProgress);
  for (const r of o.runs ?? []) console.log(`  run ${r.role.padEnd(9)} ${r.dispatch.padEnd(8)} tokens=${r.tokens ?? "-"} turns=${(r.turnIds ?? []).length} @${stamp(r.startedAt)}`);
  for (const e of o.evidence ?? []) console.log(`  evid ${e.commandId} valid=${e.valid} exit=${e.exitCode} casos=${e.cases.length} passed=${e.cases.filter(c => c.status === "passed").length} revIgual=${e.revision === e.afterRevision}`);
  for (const a of o.audits ?? []) console.log(`  audit decisão=${a.decision} omissões=${(a.omissions ?? []).length} vereditos=${(a.verdicts ?? []).length} ${String(a.reason ?? "").slice(0, 100)}`);
  const toks = (o.runs ?? []).reduce((n, r) => n + (r.tokens ?? 0), 0);
  console.log("  tokens acumulados:", toks);
  console.log("  requisitos:", (o.requirements ?? []).map(r => `${r.id}:${r.status}`).join(" "));
}
const q = db.prepare("SELECT data FROM supervised_queues").all().map(r => JSON.parse(r.data));
for (const queue of q) console.log("fila:", queue.name, queue.status, "| limits fila:", JSON.stringify(queue.limits));
