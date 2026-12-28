import { useEffect, useState } from "react";
import type { Task } from "../shared/types";

export const museRules = [
  "V2 usa o alias e preserva V1, JSON e JSONC | scripts/muse_facil.py#compaction,jsonc | tests/test_muse_facil.py#compaction,jsonc",
  "Sessão principal recebe a ferramenta uma única vez e os históricos ficam separados | tests/test_compaction_isolation.py#duplicad,tool_result,marcador | server.py#_run_compaction_round",
  "Três APIs rejeitam vazio, erro, interrupção e cancelamento sem sucesso nem persistência | tests/test_compaction_http.py#cancel,stream,erro | server.py#_run_chat_round_impl",
  "Buffer limitado e geração única | tests/test_compaction_http.py#buffer,limite | server.py#compaction",
  "Migração e reversão documentadas | docs/COMPACTION.md#migra,revers",
  "Histórico longo mantém o formato e o pedido seguinte recupera os fatos após sucesso ou falha | muse/bridge.py#_flatten,compaction,format | tests/test_compaction_http.py#previous_response_id | tests/test_sessao_longa_ensaio.py#formato,ensaio_90",
].join("\n");
const labels = {met:"Comprovado",gap:"Corrigir",evidence:"Falta prova"};
type Overview = {started?:number;history:{cycle:number;round:number;excerpts?:number;rows:{id:string;status:keyof typeof labels;count:number}[]}[]};
type Props = {task:Task; load:(path:string,signal:AbortSignal)=>Promise<Overview>;
  save:(rules:string,generation:number)=>Promise<void>};

export function MissionPanel({task,load,save}:Props) {
  const [value,setValue] = useState(task.missionRules ?? "");
  const [data,setData] = useState<Overview>();
  const [feedback,setFeedback] = useState("");
  const [busy,setBusy] = useState(false);
  const [confirmed,setConfirmed] = useState(false);
  useEffect(()=>{
    setValue(task.missionRules ?? ""); setConfirmed(false); setData(undefined);
  },[task.missionRules]);
  useEffect(()=>{
    if (!task.missionRules) return;
    const ctl = new AbortController();
    void load("/api/tasks/"+encodeURIComponent(task.id)+"/mission",ctl.signal)
      .then(d=>{ if (!ctl.signal.aborted) setData(d); })
      .catch(()=>{ if (!ctl.signal.aborted) setFeedback("Falha ao consultar o histórico da matriz."); });
    return ()=>ctl.abort();
  },[task.id,task.generation,task.missionRules,load]);
  const titles = (task.missionRules ?? "").split(/\r?\n/).filter(l=>l.trim()).map(l=>l.split("|")[0].trim());
  const last = data?.history.at(-1);
  const allowed = task.status==="paused" && !task.providerWait && !task.stopRequested && !busy;
  function edit(s:string) { setValue(s); setConfirmed(false); setFeedback(""); }
  async function submit() {
    if (!allowed || !confirmed || task.generation === undefined) return;
    setBusy(true);
    try {
      await save(value.trim(),task.generation);
      setConfirmed(false);
      setFeedback("Configuração salva. Confira a prévia de retomada em Resultado e valide novamente.");
    } catch(e) { setFeedback((e as Error).message); }
    finally { setBusy(false); }
  }
  if (task.mode !== "opencode") return <p>O progresso por requisito está disponível em sessões reais.</p>;
  return <section style={{overflowWrap:"anywhere",display:"grid",gap:12,minWidth:0}}>
    <h3>Progresso por requisito</h3>
    {task.verifier?.matrixDecision==="evidence" && task.verifier.reason &&
      <details><summary>O que falta comprovar</summary>
        <div style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{task.verifier.reason}</div>
      </details>}
    {titles.length ? <>
      <p>{last ? "Último parecer · ciclo "+last.cycle+" · revisão "+last.round+" · "+last.rows.filter(r=>r.status==="met").length+" de "+titles.length+" comprovados" : "Aguardando o primeiro parecer válido."}</p>
      {last?.excerpts !== undefined && <small>Trechos complementares entregues na última revisão · {last.excerpts}</small>}
      {data?.started && <small>Base de comparação desde {new Date(data.started).toLocaleString("pt-BR")}. Cada revisão confere novamente as provas.</small>}
      {titles.map((title,i)=>{
        const id="R"+(i+1), row=last?.rows.find(r=>r.id===id);
        return <div key={id} style={{borderLeft:"3px solid "+(row?.status==="met"?"#497451":"#bb9154"),paddingLeft:10}}>
          <strong>{id} · {title}</strong><br/>
          <small>{row ? labels[row.status]+" · "+row.count+" referência(s)" : "Sem parecer"}</small>
        </div>;
      })}
      {data && data.history.length>1 && <details><summary>Histórico de pareceres</summary>
        {data.history.slice().reverse().map((h,i)=><p key={i}>Ciclo {h.cycle} · revisão {h.round} · {h.rows.map(r=>r.id+" "+labels[r.status]).join(" · ")}</p>)}
      </details>}
    </> : <p>Escolha as fontes que o revisor deve receber mesmo quando ficam fora das alterações mais recentes.</p>}
    {!allowed && !busy && <small>Pause a tarefa para editar. Se houver espera pelo provedor, aguarde ou suspenda a retomada automática.</small>}
    <label>Um requisito por linha
      <textarea rows={9} style={{width:"100%",resize:"vertical",fontFamily:"monospace"}} maxLength={6000}
        disabled={!allowed} value={value} onChange={e=>edit(e.target.value)} placeholder="Entrega única | tests/test_exemplo.py#nome_do_teste | server.py#nome_da_funcao"/>
    </label>
    <small>Separe os arquivos com | e use # para indicar termos separados por vírgulas. Até 12 requisitos e 12 arquivos públicos. Confira os nomes no projeto. A matriz complementa o objetivo original.</small>
    <div><button className="button secondary" disabled={!allowed} type="button" onClick={()=>edit(museRules)}>Modelo Muse</button>{" "}
      <button className="button secondary" disabled={!allowed} type="button" onClick={()=>edit("")}>Limpar campos</button></div>
    <label style={{display:"flex",gap:8,alignItems:"center"}}>
      <input type="checkbox" style={{width:"auto"}} checked={confirmed} disabled={!allowed} onChange={e=>setConfirmed(e.target.checked)}/>
      {value.trim() ? "Autorizo enviar recortes destes arquivos ao revisor. A mudança reinicia a matriz e exige nova validação." :
        "Desativar a matriz e apagar seu histórico. Será necessário validar de novo."}
    </label>
    <button className="button primary" type="button" disabled={!allowed || !confirmed || value.trim()===(task.missionRules ?? "")} onClick={()=>void submit()}>
      {busy ? "Salvando…" : value.trim() ? "Salvar requisitos" : "Desativar matriz"}
    </button>
    <div role="status">{feedback}</div>
  </section>;
}
