import { useEffect, useState, type FormEvent } from "react";
import type { MarkdownInput, SupervisedState, SupervisedLimits, SupervisedQueue, SupervisedObjective } from "../shared/supervised";
import { defaultSupervisedLimits, reportedUsage, strategyMetrics } from "../shared/supervised";
import type { OpenCodeOptions } from "../shared/types";
import "./supervised.css";

async function request(path: string, body?: unknown) {
  const response = await fetch(`/api/supervised${path}`, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Falha no modo supervisionado.");
  return result;
}
const labels: Record<string, string> = {
  pending: "Na fila", running: "Em execução", paused: "Pausado", blocked: "Bloqueado", failed: "Falhou",
  cancelled: "Cancelado", skipped: "Pulado", completed: "Concluído", waiting: "Aguardando arquivos",
  peer: "Revisor da microtarefa", lead: "Orquestrador", secondPlan: "Segundo planejamento", blind: "Auditoria às cegas", queued: "Em espera", baseline: "Backup inicial", planning: "Planejamento", coverage: "Conferência de cobertura",
  executing: "Execução", testing: "Testes do backend", auditing: "Auditoria independente",
};
const limitLabels: Record<keyof SupervisedLimits, string> = {
  maxRuntimeMinutes: "Tempo (min)", maxTokens: "Tokens", maxCostUsd: "Custo (US$)",
  maxCorrections: "Rodadas de correção", maxNoProgress: "Tentativas sem progresso",
};
function Limits({ value, onChange }: { value: SupervisedLimits; onChange: (value: SupervisedLimits) => void }) {
  return <div className="supervised-limits">{Object.entries(limitLabels).map(([key, label]) => <label key={key}>{label}
    <input aria-label={label} type="number" min={0} step={key === "maxCostUsd" ? "0.01" : "1"} value={value[key as keyof SupervisedLimits]}
      onChange={e => onChange({ ...value, [key]: Number(e.target.value) })} required />
  </label>)}</div>;
}
function Files({ files, onChange, onError, disabled }: { files: MarkdownInput[]; onChange: (files: MarkdownInput[]) => void; onError: (message: string) => void; disabled: boolean }) {
  const [loading, setLoading] = useState(false);
  async function load(selected: FileList | null) {
    if (!selected) return;
    setLoading(true);
    try {
      const added = await Promise.all([...selected].map(async file => {
        if (!/\.(md|markdown)$/i.test(file.name) || file.size > 256 * 1024) throw new Error("Use arquivos .md de até 256 KB.");
        const content = await file.text();
        if (content.trim().length < 10 || content.length > 100_000) throw new Error(`${file.name}: informe entre 10 e 100.000 caracteres.`);
        return { path: file.webkitRelativePath || file.name, content, watchSource: false };
      }));
      if (files.length + added.length > 50) throw new Error("Adicione até 50 arquivos por envio.");
      onChange([...files, ...added]);
    } catch (error) { onError((error as Error).message); }
    finally { setLoading(false); }
  }
  function move(i: number, delta: number) {
    const next = [...files]; [next[i], next[i + delta]] = [next[i + delta], next[i]]; onChange(next);
  }
  return <fieldset disabled={disabled || loading}><legend>Arquivos Markdown — ordem de execução</legend>
    <label>Selecionar vários arquivos<input type="file" accept=".md,.markdown" multiple onChange={e => { void load(e.target.files); e.target.value = ""; }} /></label>
    <ol className="supervised-file-list">{files.map((file, i) => <li key={i}>
      <label>Caminho relativo<input value={file.path} onChange={e => onChange(files.map((f, n) => n === i ? { ...f, path: e.target.value } : f))} /></label>
      <span>{file.content.length.toLocaleString("pt-BR")} caracteres</span>
      <label className="supervised-check"><input type="checkbox" checked={file.watchSource} onChange={e => onChange(files.map((f, n) => n === i ? { ...f, watchSource: e.target.checked } : f))} />Conferir alterações neste caminho dentro do projeto</label>
      <button type="button" className="button secondary" aria-label={`Subir ${file.path}`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
      <button type="button" className="button secondary" aria-label={`Descer ${file.path}`} disabled={i === files.length - 1} onClick={() => move(i, 1)}>↓</button>
      <button type="button" className="button secondary" onClick={() => onChange(files.filter((_, n) => n !== i))}>Remover</button>
    </li>)}</ol>
    <p>Uploads têm cópia congelada. Para monitorar o original, informe o caminho dentro do projeto e marque a opção acima.</p>
  </fieldset>;
}
function Commands({ text, setText }: { text: string; setText: (text: string) => void }) {
  return <label>Comandos de teste autorizados (um por linha)
    <textarea value={text} onChange={e => setText(e.target.value)} rows={3} placeholder={'regressao | tap | node --test --test-reporter=tap tests/*.test.js\nsinteticos | pytest | pytest -v tests/synthetic'} />
    <small>Formato: ID | parser (tap, node, pytest ou vitest) | comando. Use saída com nomes individuais dos casos.</small>
  </label>;
}
function parseCommands(text: string) {
  return text.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const [id, parser, ...command] = line.split("|").map(s => s.trim());
    if (!id || !["tap", "node", "pytest", "vitest"].includes(parser) || !command.length) throw new Error("Comando inválido: use ID | parser | comando.");
    return { id, parser, command: command.join("|").trim() };
  });
}
type Action = (path: string, body: unknown) => Promise<boolean>;
export function Supervised({ state, root, mode }: { state: SupervisedState; root: string; mode: string }) {
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [options, setOptions] = useState<OpenCodeOptions>();
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/opencode/options", { signal: controller.signal }).then(r => r.json()).then(setOptions).catch(() => {});
    return () => controller.abort();
  }, []);
  const metrics = strategyMetrics(state);
  const queue = state.queues.find(q => q.id === selected) ?? state.queues[0];
  const action: Action = async (path, body) => {
    setBusy(true); setError("");
    try { await request(path, body); return true; }
    catch (error) { setError((error as Error).message); return false; }
    finally { setBusy(false); }
  };
  return <section className="supervised-stack">
    <div className="panel supervised-panel"><h2>Supervisionado · fila de Markdown</h2><p>Um objetivo por vez. Somente o backend libera o próximo após evidências e auditoria.</p>
      <button className="button primary" disabled={mode !== "opencode" || busy} onClick={() => setCreating(!creating)}>Nova fila supervisionada</button>
      {mode !== "opencode" && <p>Ative AUTOPILOT_MODE=opencode para usar este modo.</p>}
      {error && <p role="alert" className="notice error">{error}</p>}
      {creating && <Create root={root} options={options} busy={busy} onError={setError} action={action} onCreated={() => setCreating(false)} />}
      <div className="supervised-actions">{state.queues.map(q => <button className="button secondary" key={q.id} aria-pressed={queue?.id === q.id} onClick={() => setSelected(q.id)}>{q.name} · {labels[q.status]}{q.dualReview ? " · Dupla revisão" : q.rigorous && " · Revisão rigorosa"}</button>)}</div>
      {!state.queues.length && !creating && <p>Cadastre os arquivos, confira a ordem e inicie a fila.</p>}
    </div>
    {metrics.length > 0 && <details className="panel supervised-panel">
      <summary>Comparar estratégias por fila</summary>
      <p>Apenas objetivos concluídos. Compare filas com tarefas semelhantes. Os tokens incluem todas as etapas.</p>
      <div style={{ overflowX: "auto" }}><table className="strategy-table">
        <thead><tr>{["Fila", "Planejamento", "Execução", "Auditoria", "Concluídos", "Requisitos obrigatórios validados", "Correções", "Tokens por requisito"].map(h => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{metrics.map(({queue: q, count, validated, corrections, perRequirement}) =>
          <tr key={q.id}><th scope="row">{q.name}</th><td>{q.plannerModel || q.reviewerModel || q.model || "Padrão"}</td>
            <td>{q.model || "Padrão"}</td><td>{q.reviewerModel || q.model || "Padrão"}</td>
            <td>{count}</td><td>{validated}</td><td>{corrections}</td><td>{perRequirement?.toLocaleString("pt-BR") ?? "Indisponível"}</td></tr>)}</tbody>
      </table></div>
    </details>}
    {queue && <Queue key={queue.id} queue={queue} objectives={state.objectives.filter(o => o.queueId === queue.id)} busy={busy} action={action} onError={setError} />}
  </section>;
}
function Create({ root, options, busy, action, onCreated, onError }: { root: string; options?: OpenCodeOptions; busy: boolean; action: Action; onCreated: () => void; onError: (message: string) => void }) {
  const [files, setFiles] = useState<MarkdownInput[]>([]);
  const [commands, setCommands] = useState("");
  const [limits, setLimits] = useState({ ...defaultSupervisedLimits });
  const [rigorous, setRigorous] = useState(true);
  const [dual, setDual] = useState(true);
  const [objectiveLimits, setObjectiveLimits] = useState({ ...defaultSupervisedLimits });
  const [requestId] = useState(() => crypto.randomUUID());
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    try {
      if (await action("/queues", {
        rigorous, dualReview: rigorous && dual,
        ...(form.get("leadModel") ? { leadModel: form.get("leadModel") } : {}), requestId, name: form.get("name"), workspace: form.get("workspace"), files, commands: parseCommands(commands),
        limits, objectiveLimits, ...(form.get("model") ? { model: form.get("model") } : {}),
        ...(form.get("plannerModel") ? { plannerModel: form.get("plannerModel") } : {}),
        ...(form.get("reviewerModel") ? { reviewerModel: form.get("reviewerModel") } : {}),
        ...(form.get("agent") ? { agent: form.get("agent") } : {}),
      })) onCreated();
    } catch (error) { onError((error as Error).message); }
  }
  return <form className="supervised-form" onSubmit={submit}>
    <fieldset disabled={busy}><legend>Configuração da fila</legend>
      <label>Nome<input name="name" required minLength={3} maxLength={120} placeholder="Melhorias do Gateway" /></label>
      <label>Projeto<input name="workspace" required defaultValue={root} /></label>
      <label><span><input type="checkbox" name="rigorous" checked={rigorous} onChange={e => setRigorous(e.target.checked)} /> Revisão rigorosa</span>
        Dois planos independentes, uma sessão por microtarefa e duas auditorias. Pode consumir mais tokens.</label>
      {rigorous && <label><span><input type="checkbox" checked={dual} onChange={e => setDual(e.target.checked)} /> Dupla revisão por microtarefa</span>
        Duas sessões extras por entrega. Um veto impede o avanço.</label>}
      {rigorous && dual && <label>Modelo do orquestrador<select name="leadModel"><option value="">Mesmo modelo do planejador</option>{options?.models?.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}</select></label>}
      <label>Modelo executor<select name="model"><option value="">Padrão do OpenCode/Autopilot</option>{options?.models?.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}</select></label>
      <label>Modelo planejador<select name="plannerModel"><option value="">Mesmo modelo do auditor</option>{options?.models?.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}</select></label>
      <label>Modelo auditor<select name="reviewerModel"><option value="">Mesmo modelo do executor</option>{options?.models?.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}</select></label>
      <label>Agente executor<select name="agent"><option value="">Padrão</option>{options?.agents?.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      <Commands text={commands} setText={setCommands} />
      <h3>Limites da fila (0 = ilimitado)</h3><Limits value={limits} onChange={setLimits} />
      <h3>Limites de cada objetivo (0 = ilimitado)</h3><Limits value={objectiveLimits} onChange={setObjectiveLimits} />
    </fieldset>
    <Files files={files} onChange={setFiles} onError={onError} disabled={busy} />
    <button className="button primary" disabled={busy || !files.length}>Cadastrar fila pausada</button>
  </form>;
}
function Queue({ queue: q, objectives, busy, action, onError }: { queue: SupervisedQueue; objectives: SupervisedObjective[]; busy: boolean; action: Action; onError: (message: string) => void }) {
  const [files, setFiles] = useState<MarkdownInput[]>([]);
  const [adding, setAdding] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [limits, setLimits] = useState(q.limits);
  const [commands, setCommands] = useState(q.commands.map(c => `${c.id} | ${c.parser} | ${c.command}`).join("\n"));
  const usage = reportedUsage(objectives);
  const next = objectives.find(o => !["completed", "skipped"].includes(o.status));
  async function add() {
    if (await action(`/queues/${q.id}/files`, { requestId, files })) { setFiles([]); setAdding(false); setRequestId(crypto.randomUUID()); }
  }
  function move(id: string, delta: number) {
    const ids = objectives.filter(o => o.status === "pending").map(o => o.id);
    const index = ids.indexOf(id), target = index + delta;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]]; void action(`/queues/${q.id}/reorder`, { ids });
  }
  return <div className="panel supervised-panel">
    <h2>{q.name} · {labels[q.status]}{q.dualReview ? " · Dupla revisão" : q.rigorous && " · Revisão rigorosa"}</h2><p className="break">{q.workspace}</p>
    <p>{objectives.filter(o => o.status === "completed").length} de {objectives.length} concluídos · {objectives.filter(o => o.status === "skipped").length} pulados</p>
    <p>Atual/próximo: {next?.sourcePath ?? "Aguardando novos arquivos"}</p>
    <p>Tokens: {usage.tokens.toLocaleString("pt-BR")}{!usage.tokensAvailable && " conhecidos · total indisponível"} · Custo: US$ {usage.costUsd.toFixed(4)}{!usage.costAvailable && " conhecidos · total indisponível"}
      {q.startedAt && <> · Tempo desde início: {Math.floor((Date.now() - q.startedAt) / 60_000)} min</>}</p>
    <p>{q.reason}</p>
    <div className="supervised-actions">
      <button className="button secondary" disabled={busy} onClick={() => void action(`/queues/${q.id}/control`, { action: q.status === "paused" ? "resume" : "pause" })}>{q.status === "paused" ? "Iniciar / liberar fila" : "Pausar fila"}</button>
      <button className="button secondary" disabled={busy} onClick={() => setAdding(!adding)}>Adicionar Markdown ao fim</button>
    </div>
    {adding && <div className="supervised-form"><Files files={files} onChange={setFiles} onError={onError} disabled={busy} /><button className="button primary" disabled={busy || !files.length} onClick={() => void add()}>Adicionar à sequência</button></div>}
    <details><summary>Editar limites/comandos da fila</summary><Limits value={limits} onChange={setLimits} />
      <button className="button secondary" disabled={busy} onClick={() => void action(`/queues/${q.id}/limits`, { limits })}>Salvar limites sem zerar consumo</button>
      <Commands text={commands} setText={setCommands} />
      <button className="button secondary" disabled={busy || q.status !== "paused"} onClick={() => {
        try { void action(`/queues/${q.id}/commands`, { commands: parseCommands(commands) }); } catch (e) { onError((e as Error).message); }
      }}>Salvar comandos (fila pausada)</button>
    </details>
    <ol className="supervised-objectives">{objectives.map(o => <li key={o.id}>
      <Objective objective={o} queue={q} busy={busy} action={action} onError={onError} />
      {o.status === "pending" && <div className="supervised-actions">
        <button className="button secondary" disabled={busy || objectives.filter(o => o.status === "pending")[0]?.id === o.id} onClick={() => move(o.id, -1)}>↑ Subir</button>
        <button className="button secondary" disabled={busy || objectives.filter(o => o.status === "pending").at(-1)?.id === o.id} onClick={() => move(o.id, 1)}>↓ Descer</button>
      </div>}
    </li>)}</ol>
  </div>;
}
function Objective({ objective: o, queue: q, busy, action, onError }: { objective: SupervisedObjective; queue: SupervisedQueue; busy: boolean; action: Action; onError: (message: string) => void }) {
  const [limits, setLimits] = useState(o.limits);
  const [reason, setReason] = useState("");
  const [changes, setChanges] = useState<{ path: string; expectedHash: string; restorable: boolean }[]>([]);
  const mandatory = o.requirements.filter(r => r.kind !== "option");
  const validated = mandatory.filter(r => r.status === "validated").length;
  const stopped = ["paused", "blocked", "failed"].includes(o.status) && !o.stopRequested;
  const run = o.runs.at(-1);
  return <details open={o.status === "running"}>
    <summary><strong>{o.position}. {o.sourcePath}</strong> · {labels[o.status]} · {labels[o.phase]}</summary>
    {o.sourceChanged && <p role="status" className="notice">O original mudou/não está acessível. A versão congelada continua ativa. Adicione o arquivo novamente para cadastrar uma nova versão.</p>}
    <p>Cobertura obrigatória: {mandatory.length ? `${validated}/${mandatory.length} · ${Math.round(validated / mandatory.length * 100)}%` : "em planejamento"}</p>
    <p>Pendentes: {mandatory.filter(r => r.status !== "validated").map(r => r.id).join(", ") || (mandatory.length ? "nenhum" : "em planejamento")}</p>
    <p>Correções: {o.corrections}/{o.limits.maxCorrections || "∞"} · Sem progresso: {o.noProgress}/{o.limits.maxNoProgress || "∞"}</p>
    <p>Última decisão: {o.reason || "Aguardando início."}</p>
    {["testing", "executing", "peer", "lead"].includes(o.phase) && !!o.microtasks?.length && <p>Microtarefa atual · {o.microtasks[0]} · {o.microtasks.length} restantes nesta rodada</p>}
    {run && <p>Sessão {run.role}: <code>{run.sessionId}</code><br />Permissões e esclarecimentos são resolvidos nesta sessão no OpenCode.</p>}
    <div className="supervised-actions">
      {stopped && <>{(["resume", "retry", "audit"] as const).map((actionName, i) => <button key={actionName} className="button secondary" disabled={busy || (actionName === "audit" && (!o.requirements.length || (q.rigorous && !["testing", "auditing", "blind"].includes(o.phase))))} onClick={() => void action(`/objectives/${o.id}/control`, { action: actionName })}>{["Retomar", "Tentar novamente", "Revalidar e repetir auditoria"][i]}</button>)}</>}
      {!["completed", "skipped", "cancelled"].includes(o.status) && <button className="button secondary" disabled={busy || !!o.stopRequested} onClick={() => void action(`/objectives/${o.id}/control`, { action: "cancel" })}>Cancelar objetivo</button>}
      <a className="button secondary" href={`/api/supervised/objectives/${o.id}/report`} download>Relatório</a>
      <a className="button secondary" href={`/api/supervised/objectives/${o.id}/records`} download>Registros e evidências</a>
    </div>
    {!["running", "completed", "skipped"].includes(o.status) && !o.stopRequested && <div className="supervised-actions">
      <label>Motivo para pular<input value={reason} onChange={e => setReason(e.target.value)} maxLength={2000} /></label>
      <button className="button secondary" disabled={busy || !reason.trim()} onClick={() => void action(`/objectives/${o.id}/control`, { action: "skip", reason })}>Pular com registro</button>
    </div>}
    <details><summary>Checklist, critérios e trechos originais</summary><ul>{o.requirements.map(r => <li key={r.id}>
      <strong>{r.status === "validated" ? "✓" : "○"} {r.id} · {r.kind}</strong> {r.acceptance}
      <blockquote>{r.source}</blockquote><small>Casos: {r.caseNames.join(", ") || "parecer qualitativo"} · Evidências: {r.evidenceIds.join(", ") || "pendentes"}</small>
    </li>)}</ul></details>
    {!!o.microReviews?.length && <details><summary>Revisões por microtarefa ({o.microReviews.length})</summary>
      {o.microReviews.map(v => <p key={v.sessionId}><strong>{v.verdict.requirementId} · {labels[v.role]} · {v.accepted ? "Aprovado" : "Reprovado"}</strong> · {v.reason} {v.verdict.justification}</p>)}
    </details>}
    <details><summary>Auditorias ({o.audits.length}) e testes ({o.evidence.length})</summary>
      {o.audits.map(a => <div key={a.id}><strong>{a.decision}</strong> · {a.reason}<ul>{a.verdicts.map(v => <li key={v.requirementId}>{v.requirementId}: {v.justification}</li>)}</ul></div>)}
      {o.evidence.map(e => <div key={e.id}><code>{e.command}</code><p>Saída: {e.exitCode ?? "indisponível"} · Casos: {e.cases.length} · {e.reason}</p><pre>{e.output}</pre></div>)}
    </details>
    {!["completed", "skipped"].includes(o.status) && <details><summary>Limites deste objetivo (0 = ilimitado)</summary><Limits value={limits} onChange={setLimits} />
      <button className="button secondary" disabled={busy} onClick={() => void action(`/queues/${q.id}/limits`, { objectiveId: o.id, limits })}>Salvar limites</button>
    </details>}
    {o.baseline && <details><summary>Restauração seletiva do backup inicial</summary>
      <p>Confira cada arquivo. A restauração preserva o backup e exige fila pausada; novos arquivos não são excluídos.</p>
      <button className="button secondary" disabled={busy || q.status !== "paused"} onClick={() => {
        void request(`/objectives/${o.id}/changes`).then(setChanges).catch(e => onError(e.message));
      }}>Conferir arquivos alterados</button>
      <ul>{changes.map(c => <li key={c.path}><code>{c.path}</code> <button className="button secondary" disabled={busy || !c.restorable || q.status !== "paused"} onClick={() => void action(`/objectives/${o.id}/restore`, { path: c.path, expectedHash: c.expectedHash })}>Restaurar este arquivo</button></li>)}</ul>
    </details>}
  </details>;
}
