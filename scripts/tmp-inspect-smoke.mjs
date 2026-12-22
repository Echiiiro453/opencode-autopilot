import { DatabaseSync } from "node:sqlite";
const file = process.argv[2];
const db = new DatabaseSync(file, { readOnly: true });
const rows = db.prepare("SELECT id, data FROM supervised_objectives ORDER BY rowid").all()
  .map(r => JSON.parse(r.data)).sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
const stamp = v => (v ? new Date(v).toISOString().slice(11, 19) : null);
for (const o of rows) {
  console.log("====", o.sourcePath, o.status, o.phase, "| reason:", o.reason.slice(0, 160));
  console.log(" corrections:", o.corrections, "noProgress:", o.noProgress, "requisitos:", (o.requirements ?? []).map(r => `${r.id}:${r.status}`).join(" "));
  for (const r of o.runs ?? []) console.log(`  run ${r.role.padEnd(9)} ${r.dispatch.padEnd(8)} tokens=${r.tokens ?? "-"} custo=${r.costUsd ?? "-"} turns=${(r.turnIds ?? []).length} lembrados=${r.remindedTurns} compaction=${r.compactionId || "-"} @${stamp(r.startedAt)}`);
  for (const e of o.evidence ?? []) console.log(`  evid ${e.commandId} valid=${e.valid} exit=${e.exitCode} casos=${e.cases.length}`);
  const toks = (o.runs ?? []).reduce((n, r) => n + (r.tokens ?? 0), 0);
  console.log("  tokens acumulados:", toks);
}
