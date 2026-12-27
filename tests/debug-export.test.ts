import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import yauzl from "yauzl";
import type { Task } from "../shared/types";
import { buildDebugArchive } from "../server/debug-export";

async function unzip(bytes: Buffer) {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error, file) => error ? reject(error) : resolve(file)));
  const files = new Map<string, Buffer>();
  zip.on("entry", entry => {
    zip.openReadStream(entry, async (error, stream) => {
      if (error) { zip.emit("error", error); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      files.set(entry.fileName, Buffer.concat(chunks));
      zip.readEntry();
    });
  });
  const done = once(zip, "end");
  zip.readEntry();
  await done;
  return files;
}

test("D01/D04/D07 | ZIP legível offline, allowlist protege campos privados e manifesto confere hash", async () => {
  const marker = "SEGREDO_SINTETICO_NAO_EXPORTAR";
  const task = {
    id: "real-id-never-exported", title: marker, workspace: `C:\\Users\\andrey\\${marker}`,
    objective: marker, result: marker, validationOutput: marker, validationCommand: marker,
    status: "paused", mode: "opencode", autonomy: "full", attempt: 2, cycles: 3,
    maxAttempts: 5, maxCycles: 10, maxRuntimeMinutes: 0, idleTimeoutMinutes: 0,
    maxTokens: 0, maxCostUsd: 0, tokens: 12, costUsd: 0.3, generation: 8, updatedAt: 1_800_000_000_000,
    verifier: { sessionId: marker, promptId: marker, dispatch: "sent", startedAt: 1_800_000_000_000, rounds: 2 },
    resume: { version: 1, generation: 8, attempt: 2, instructionId: null, resumePhase: "verification",
      pauseCode: "verifier_transport", executor: { sessionId: marker, promptId: marker, dispatch: "sent", terminalConfirmed: true }, savedAt: 1 },
  } as unknown as Task;
  const result = await buildDebugArchive(task, [], [{
    seq: 42, at: 1_800_000_000_000,
    data: { operation: "poll_session", result: "error", cause: "timeout", phase: "verification",
      attempt: 2, cycle: 3, round: 4, dispatch: "confirmed", networkCode: "ETIMEDOUT" },
  }], { scope: "task", includeService: true }, { appVersion: "0.1.0", nodeVersion: "v22", platform: "win32" });
  const files = await unzip(result.bytes);
  assert.ok(files.has("LEIA-ME.md"));
  assert.ok(files.has("manifest.json"));
  for (const name of ["timeline.jsonl", "task.json", "review/rounds.jsonl", "review/pages.jsonl",
    "review/transport.jsonl", "validation/runs.jsonl", "workspace/comparisons.jsonl",
    "resume/checkpoints.jsonl", "usage.json", "service/health.json", "privacy.json"]) assert.ok(files.has(name), name);
  const all = [...files].map(([name, data]) => name + data.toString("utf8")).join("\n");
  assert.ok(!all.includes(marker));
  assert.ok(!all.includes(task.id));
  const timeline = files.get("timeline.jsonl")!.toString("utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(timeline[0].operation, "poll_session");
  assert.equal(timeline[0].cause, "timeout");
  const manifest = JSON.parse(files.get("manifest.json")!.toString("utf8"));
  for (const [name, descriptor] of Object.entries(manifest.entries) as [string, { size: number; sha256: string }][]) {
    const content = files.get(name)!;
    assert.equal(content.length, descriptor.size);
    assert.equal(createHash("sha256").update(content).digest("hex"), descriptor.sha256);
  }
});

test('L7 ZIP inclui estatística de páginas, separa consumo do painel e descarta campos livres', async () => {
  const marker = 'CONTEUDO_PRIVADO_DO_REVISOR';
  const task = { id:'id-local', status:'paused', mode:'opencode', autonomy:'full', attempt:221, cycles:38,
    tokens:120, spentTokens:250, costUsd:0, updatedAt:1800000000000,
    verifierUsage:{tokens:30,costUsd:0} } as Task;
  const pages = { sent:32, novel:2, pending:0, requested:3, freshRequests:2, repeated:1,
    decision:'request' as const, final:false, raw:marker };
  const bytes = await buildDebugArchive(task, [], [{seq:1,at:task.updatedAt,data:{
    operation:'parse_reply',result:'ok',pages,round:49,attempt:221,cycle:38,
  }}],{scope:'task',includeService:false},{appVersion:'0.1',nodeVersion:'v24',platform:'test'});
  const files = await unzip(bytes.bytes);
  const stats = JSON.parse(files.get('review/pages.jsonl')!.toString('utf8'));
  assert.equal(stats.resent,30);
  assert.equal(stats.review,'R49');
  assert.equal(stats.freshRequests,2);
  const usage = JSON.parse(files.get('usage.json')!.toString('utf8'));
  assert.equal(usage.reported.tokens,120);
  assert.equal(usage.panelTotals.tokens,370);
  assert.equal(usage.verifier.tokens,30);
  for (const file of files.values()) assert.ok(!file.toString('utf8').includes(marker));
});

test('provas 4971 | ZIP registra cinco passos e oculta comandos e saídas',async()=>{
  const secret="NAO_EXPORTAR_4971";
  const task={updatedAt:1,status:'paused',mode:'opencode',attempt:221,cycles:49,
    verifier:{dispatch:'done',verdict:'rejected',matrixDecision:'evidence',evidenceFocus:['R2','R3','R4','R6']}} as Task;
  const steps=Array.from({length:5},(_,i)=>({ok:true,exitCode:0,durationMs:i+1,output:secret}));
  const result=await buildDebugArchive(task,[{kind:'validation',at:1,attempt:221,command:secret,
    result:{ok:true,exitCode:0,series:{planned:5,steps}}}],[],{scope:'task',includeService:false},
    {appVersion:"test",nodeVersion:"v24",platform:"test"});
  const files=await unzip(result.bytes);
  const data=JSON.parse(files.get("validation/runs.jsonl")!.toString());
  assert.equal(data.series.planned,5);
  assert.deepEqual(data.series.steps.map((s:{position:number})=>s.position),[1,2,3,4,5]);
  assert.equal(JSON.parse(files.get('task.json')!.toString()).verifier.matrixDecision,'evidence');
  for(const buf of files.values())assert.equal(buf.includes(secret),false);
});
