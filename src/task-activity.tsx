import { useEffect, useState } from "react";
import type { Task, TaskSessionDetail, AuditEvent } from "../shared/types";

export function ProviderWait({ task, suspend, disabled }: {task: Task; suspend: () => void; disabled: boolean}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const wait = task.providerWait;
  if (!wait) return null;
  const seconds = Math.ceil((wait.until - now) / 1000);
  return <section className="notice" style={{flexWrap:"wrap"}}>
    <div style={{ flex: "1 1 260px" }}>
      <strong>{wait.kind === "quota" ? "Aguardando cota" : "Limite temporário"} · {wait.phase === "execution" ? "Executor" : "Revisor"}</strong>
      <div>Espera {wait.count}/4 · {seconds > 0 ? `faltam ${Math.floor(seconds / 60)}min ${seconds % 60}s` : "aguardando a fila"}</div>
      <div>Retomada automática a partir de {new Date(wait.until).toLocaleString("pt-BR")}, se a fila e os limites permitirem. O horário de renovação da cota pode variar.</div>
    </div>
    <button className="button secondary" disabled={disabled} onClick={suspend}>Suspender retomada</button>
  </section>;
}

function publicEvent(event: AuditEvent) {
  const message = event.message;
  if (/^Revisor · rodada \d+ · \d+ novas · \d+ reenviadas · \d+ pendentes obrigatórias\.$/.test(message)
    || /^Pedido do revisor · \d+ novas · \d+ já entregues · \d+ fora do índice\.$/.test(message)
    || ["Revisor avançou no índice de evidências.", "Leituras repetidas. Solicitando parecer final.",
      "Limite de rodadas atingido. Solicitando parecer final.", "O revisor pediu novas páginas na rodada final."].includes(message))
    return message;
  if (/^Revisor: \d+ páginas enviadas, \d+ pendentes\.$/.test(message)) return message;
  if (/^Verificador reprovou/.test(message)) return "Revisor vetou a entrega";
  if (/^Verificador aprovou/.test(message)) return "Revisor aprovou a entrega";
  if (/^Verificador sem veredito/.test(message)) return "Parecer inválido";
  if (/^Autonomia total: reparo/.test(message)) return "Reparo encaminhado ao executor";
  if (/^Verificador independente/.test(message)) return "Revisão iniciada";
  if (/^Cota do provedor/.test(message)) return "Cota do provedor esgotada";
  if (/^Limite temporário/.test(message)) return "Limite temporário do provedor";
  if (/^Acesso recusado/.test(message)) return "Acesso recusado pelo provedor";
  if (/^Validação/i.test(message)) return event.level === "info" ? "Validação" : "Alerta de validação";
  return event.level === "error" ? "Falha" : event.level === "warning" ? "Alerta" : "Estado atualizado";
}

export function TaskActivity({ task, events, session }: { task: Task; events: AuditEvent[]; session?: TaskSessionDetail }) {
  const rows = [
    ...(session?.activity ?? []).map(item => ({ at: item.at, label: item.action,
      text: item.status + (item.exit === undefined ? "" : " · saída " + item.exit) })),
    ...events.filter(e => e.taskId === task.id).map(e => ({
      at: e.at, label: "Autopilot", text: publicEvent(e),
    })),
  ].sort((a,b) => b.at - a.at).slice(0, 80);
  const phase = task.providerWait ? "Aguardando provedor" : ({
    pending: "Na fila", running: "Execução", verifying: "Revisão independente",
    validating: "Validação", paused: "Pausa", cancelled: "Cancelada", completed: "Concluída", failed: "Falha",
  })[task.status];
  return <section aria-label="Atividade da tarefa" style={{marginBottom:12}}>
    <strong>{phase} · Ciclo {task.cycles ?? 0} · Revisão {task.verifier?.rounds ?? 0}</strong>
    <div>{((task.spentTokens ?? 0) + task.tokens).toLocaleString("pt-BR")} tokens observados na tarefa · saldo do provedor indisponível</div>
    {!!session?.diffs.length && <details style={{marginTop:8}}>
      <summary style={{cursor:"pointer"}}>Alterações públicas na sessão · {session.diffs.length}{session.diffsTruncated ? "+" : ""}</summary>
      <div style={{maxHeight:140, overflowY:"auto", overflowWrap:"anywhere"}}>
        {session.diffs.map((diff,i) => <div key={i}><code>{diff.file}</code> · +{diff.additions} / −{diff.deletions}</div>)}
      </div>
    </details>}
    <details open style={{marginTop:8}}>
      <summary style={{cursor:"pointer"}}>Ações recentes · mais novas primeiro</summary>
      <div style={{maxHeight:"min(25vh, 240px)", overflowY:"auto", overflowWrap:"anywhere"}}>
        {!rows.length && <p>Sem ações registradas até agora.</p>}
        {rows.map((row,i) => <div key={row.at + "-" + i} style={{padding:"7px 3px", borderBottom:"1px solid #8883"}}>
          <time>{new Date(row.at).toLocaleTimeString("pt-BR")}</time> · <strong>{row.label}</strong> · {row.text}
        </div>)}
      </div>
    </details>
  </section>;
}
