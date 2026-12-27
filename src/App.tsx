import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { ProfileScope } from "../shared/runtime-names";
import { ProjectRuntimeFields } from "./runtime-policy-ui";
import { createPortal } from "react-dom";
import {
  Activity, ArrowDownToLine, ArrowRight, ArrowUpRight, Bot, Check, CheckCircle2, ChevronRight,
  Circle, CircleAlert, CircleHelp, Clock3, Command, Cpu, FileDiff, FileText, FolderGit2, Gauge, LayoutDashboard,
  ListTodo, LoaderCircle, MessageSquare, Pause, Play, Plus, Radio, RefreshCw, Search, Settings2, ShieldAlert, ShieldCheck,
  Square, Terminal, User, Wallet, X, Zap,
} from "lucide-react";
import { MissionPanel } from "./mission-panel";
import { ProviderWait, TaskActivity } from "./task-activity";
import type { AgentOption, AuditEvent, DiffView, ModelOption, OpenCodeOptions, PermissionView, RuntimePolicy, SessionMessageView, Snapshot, Task, TaskLimits, TaskSessionDetail, TaskStatus } from "../shared/types";
import { SESSION_EXPORT_MAX_BYTES, SESSION_EXPORT_SIZE_ERROR, type ParsedSessionExport } from "../shared/session-export";
import { Commands, StageOptions, Supervised } from "./Supervised";
import {
  ComparisonsView, ReviewButton, RuntimePolicyFields, RuntimePolicySummary, RuntimePreviewSummary,
  omitRuntimeFileNames, runtimeFilesOnly, type RuntimeFile,
} from "./runtime-policy-ui";
import { stagedPayload } from "./staged";
import "./supervised.css";
import { verifierSummary } from "../shared/types";

const isActive = (task: Task) => ["running", "validating", "verifying"].includes(task.status);
const labels: Record<TaskStatus, string> = {
  pending: "Na fila", running: "Executando", validating: "Validando", verifying: "Verificando",
  completed: "Concluída", paused: "Pausada", failed: "Falhou", cancelled: "Cancelada",
};
const number = (n: number) => new Intl.NumberFormat("pt-BR", { notation: n > 9999 ? "compact" : "standard", maximumFractionDigits: 1 }).format(n);
const money = (n: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "USD" }).format(n);
const time = (n: number) => new Date(n).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const folder = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
const navigation = [
  { id: "overview", label: "Visão geral", icon: LayoutDashboard },
  { id: "queue", label: "Fila de tarefas", icon: ListTodo },
  { id: "supervised", label: "Supervisionado", icon: ShieldCheck },
  { id: "events", label: "Eventos", icon: Activity },
  { id: "reports", label: "Relatórios", icon: FileText },
  { id: "limits", label: "Limites e execução", icon: Settings2 },
];
const unreachable = "Não foi possível falar com o servidor do Autopilot. Verifique se ele está em execução.";
const focusable = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

async function post<T = unknown>(path: string, body = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch { throw new Error(unreachable); }
  // Erros da API chegam como JSON ({ error } ou { message }); resposta sem JSON (proxy do Vite, HTML etc.) significa que o Autopilot não atendeu.
  const data = await response.json().catch(() => undefined) as { error?: unknown; message?: unknown } | undefined;
  if (!response.ok) throw new Error(typeof data?.error === "string" && data.error ? data.error : typeof data?.message === "string" && data.message ? data.message : unreachable);
  return data as T;
}

/** GET com as mesmas mensagens amigáveis do post; `signal` descarta a resposta quando o modal já fechou. */
async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { signal, cache: "no-store" });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(unreachable);
  }
  const data = await response.json().catch(() => undefined) as { error?: unknown; message?: unknown } | undefined;
  if (!response.ok) throw new Error(typeof data?.error === "string" && data.error ? data.error : typeof data?.message === "string" && data.message ? data.message : unreachable);
  return data as T;
}

function Badge({ status }: { status: TaskStatus }) {
  return <span className={`badge ${status}`}><span />{labels[status]}</span>;
}

function DebugExport({ taskId, compact = false }: { taskId: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"task" | "last_incident">("task");
  const [includeService, setIncludeService] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [position, setPosition] = useState<{ left: number; bottom: number }>({ left: 12, bottom: 12 });
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    const pointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false);
    };
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", pointer);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("pointerdown", pointer); };
  }, [open]);
  function toggle() {
    if (!open) {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (rect) setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - 330)),
        bottom: Math.max(12, window.innerHeight - rect.top + 8) });
    }
    setOpen(value => !value);
  }
  async function download() {
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/debug-export`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, includeService }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string; message?: string };
        throw new Error(body.error ?? body.message ?? "Não foi possível gerar o diagnóstico.");
      }
      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") ?? "";
      const name = /filename="([^"]+)"/i.exec(disposition)?.[1] ?? "autopilot-debug.zip";
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url; anchor.download = name; anchor.click();
      URL.revokeObjectURL(url);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Falha ao gerar o diagnóstico.");
    } finally { setBusy(false); }
  }
  return <span className="debug-export">
    <button ref={buttonRef} type="button" className="button secondary" aria-expanded={open}
      aria-controls={panelId} onClick={toggle}>
      <ArrowDownToLine size={15} />{compact ? "Debug ZIP" : "Exportar debug completo (.zip)"}
    </button>
    {open && createPortal(<div ref={panelRef} id={panelId} className="debug-export-popover" role="dialog"
      aria-label="Opções de exportação" style={{ left: position.left, bottom: position.bottom }}>
      <label>Escopo <select value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
        <option value="task">Tarefa inteira</option><option value="last_incident">Último incidente</option>
      </select></label>
      <label><input type="checkbox" checked={includeService} onChange={e => setIncludeService(e.target.checked)} /> Incluir diagnóstico local do serviço</label>
      <small>Conteúdo livre, caminhos e credenciais são omitidos. Nada é enviado a terceiros.</small>
      <button type="button" className="button primary" disabled={busy} onClick={() => void download()}>
        {busy ? "Gerando…" : "Baixar ZIP"}
      </button>
      {error && <small role="alert">{error}</small>}
    </div>, document.body)}
  </span>;
}

type Link = "connecting" | "live" | "offline";

/** Snapshot via SSE. Quando a resposta não é um event-stream (ex.: 500 do proxy durante o reinício do backend),
 * o navegador fecha o stream de vez (readyState CLOSED); aí reconectamos com backoff e tentamos carregar pela REST. */
function useSnapshot() {
  const [state, setState] = useState<Snapshot>();
  const [link, setLink] = useState<Link>("connecting");
  useEffect(() => {
    let source: EventSource | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let live = false;
    let disposed = false;
    const fallback = async () => {
      try {
        const response = await fetch("/api/state");
        if (response.ok && !disposed) setState(await response.json() as Snapshot);
      } catch { /* o stream segue tentando */ }
    };
    const connect = () => {
      retry = undefined;
      const stream = new EventSource("/api/events");
      source = stream;
      stream.onopen = () => { attempts = 0; live = true; clearTimeout(grace); setLink("live"); };
      stream.onmessage = event => { try { setState(JSON.parse(event.data) as Snapshot); } catch { /* ignora quadro inválido */ } };
      stream.onerror = () => {
        if (disposed) return;
        if (live) setLink("offline");
        else grace ??= setTimeout(() => setLink("offline"), 4000); // nunca conectou: "conectando" por alguns segundos antes de "sem conexão"
        if (stream.readyState !== EventSource.CLOSED) return; // CONNECTING: o próprio navegador reconecta
        stream.close();
        void fallback();
        retry = setTimeout(connect, Math.min(1000 * 2 ** Math.min(attempts++, 4), 15_000));
      };
    };
    connect();
    return () => { disposed = true; clearTimeout(grace); clearTimeout(retry); source?.close(); };
  }, []);
  return { state, link };
}

/** Detalhes da sessão (conversa, alterações, autorizações). Carrega ao abrir o modal e repete enquanto a tarefa está
 * ativa ou há autorizações pendentes. Um pedido por vez: o próximo é agendado só depois da resposta. Cada ciclo tem um
 * AbortController próprio, então fechar o modal, trocar de tarefa ou atualizar manualmente descarta respostas atrasadas. */
function useSession(task: Task, refreshKey: number) {
  const [session, setSession] = useState<TaskSessionDetail>();
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [error, setError] = useState("");
  const pending = useRef(false); // autorizações pendentes na última leitura: mantém a atualização mesmo com a tarefa pausada
  const active = isActive(task);
  useEffect(() => {
    const lifecycle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let failures = 0;
    function schedule() {
      if (disposed || (!active && !pending.current)) return;
      timer = setTimeout(() => void load(), failures ? Math.min(30_000, 3000 * 2 ** failures) : 3000);
    }
    async function load() {
      timer = undefined;
      const request = new AbortController();
      const abort = () => request.abort();
      lifecycle.signal.addEventListener("abort", abort);
      const timeout = setTimeout(abort, 20_000);
      try {
        const data = await get<TaskSessionDetail>(`/api/tasks/${encodeURIComponent(task.id)}/session`, request.signal);
        if (disposed) return;
        setSession(data); setUpdatedAt(Date.now()); setError(""); failures = 0;
        pending.current = data.permissions.length > 0;
      } catch (e) {
        if (disposed) return;
        failures++;
        // Tempo esgotado (20 s) chega como AbortError; o resto vem como mensagem do servidor ou da rede.
        setError((e as Error).name === "AbortError" ? "O Autopilot demorou para responder." : (e as Error).message || unreachable);
      } finally {
        clearTimeout(timeout);
        lifecycle.signal.removeEventListener("abort", abort);
        if (!disposed) schedule();
      }
    }
    void load();
    return () => { disposed = true; lifecycle.abort(); clearTimeout(timer); };
  }, [task.id, active, refreshKey]);
  return { session, updatedAt, error };
}

/** Dialog modal acessível: foco inicial, armadilha de Tab, Escape, fundo inerte, scroll travado e foco restaurado ao fechar. */
function Dialog({ onClose, busy = false, label, describedBy, className = "", children }: {
  onClose: () => void; busy?: boolean; label: string; describedBy?: string; className?: string; children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  const busyRef = useRef(busy);
  const outside = useRef(false);
  useLayoutEffect(() => { close.current = onClose; busyRef.current = busy; });
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const root = document.getElementById("root");
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const { overflow, paddingRight } = document.body.style;
    const scrollbar = window.innerWidth - document.documentElement.clientWidth;
    const targets = () => Array.from(dialog.querySelectorAll<HTMLElement>(focusable)).filter(element => element.getClientRects().length > 0);
    root?.setAttribute("inert", "");
    document.body.style.overflow = "hidden";
    if (scrollbar > 0) document.body.style.paddingRight = `${scrollbar}px`;
    (dialog.querySelector<HTMLElement>("[data-autofocus]") ?? dialog).focus();
    const keydown = (event: KeyboardEvent) => {
      // Com um diálogo sobre outro (ex.: configurar validação sobre o detalhe), só o de cima responde ao teclado.
      const backdrops = document.querySelectorAll(".modal-backdrop");
      if (dialog.parentElement !== backdrops.item(backdrops.length - 1)) return;
      if (event.key === "Escape") {
        if (busyRef.current) return; // operação em andamento: não fechar e perder o retorno
        if (event.target instanceof HTMLSelectElement) return; // primeiro fecha o menu nativo; o modal fecha no próximo Escape
        event.preventDefault(); close.current();
      } else if (event.key === "Tab") {
        const items = targets(), first = items[0], last = items[items.length - 1], current = document.activeElement;
        if (!first) { event.preventDefault(); dialog.focus(); }
        else if (event.shiftKey && (current === first || current === dialog)) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (current === last || current === dialog)) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("keydown", keydown);
      // Fechar um diálogo interno não libera a página enquanto o diálogo de baixo continua aberto.
      if (document.querySelectorAll(".modal-backdrop").length <= 1) {
        root?.removeAttribute("inert");
        document.body.style.overflow = overflow;
        document.body.style.paddingRight = paddingRight;
      }
      if (opener?.isConnected) opener.focus();
      else document.querySelector<HTMLElement>(".heading-actions .primary")?.focus(); // o disparador sumiu (ex.: estado vazio após criar)
    };
  }, []);
  return createPortal(<div className="modal-backdrop"
    onPointerDown={event => { outside.current = event.target === event.currentTarget; }}
    onClick={event => { if (outside.current && event.target === event.currentTarget && !busy) onClose(); outside.current = false; }}>
    <section ref={ref} className={`modal ${className}`} role="dialog" aria-modal="true" aria-labelledby={label} aria-describedby={describedBy} aria-busy={busy || undefined} tabIndex={-1}>{children}</section>
  </div>, document.body);
}

export function App() {
  const { state, link } = useSnapshot();
  const [view, setView] = useState("overview");
  const [queueId, setQueueId] = useState<string>();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** Executa uma ação e devolve a mensagem de erro (vazia em sucesso) para que apareça perto de quem a disparou. */
  async function action(path: string) {
    setBusy(true);
    try { await post(path); return ""; } catch (e) { return (e as Error).message; } finally { setBusy(false); }
  }
  async function control() {
    setError("");
    setError(await action(`/api/control/${state?.paused ? "resume" : "pause"}`));
  }
  const offline = link === "offline";
  const tasks = state?.tasks ?? [];
  const active = tasks.filter(isActive);
  const completed = tasks.filter(t => t.status === "completed");
  const pending = tasks.filter(t => t.status === "pending");
  const selectedTask = tasks.find(t => t.id === selected);
  // "Em execução" reúne execução e validação; os demais filtros comparam o status exato.
  const filtered = tasks.filter(t => (filter === "all" ? true : filter === "running" ? isActive(t) : t.status === filter)
    && `${t.title} ${t.workspace} ${t.objective}`.toLowerCase().includes(search.toLowerCase()));
  // Show the queue in execution order: active first, then pending by
  // priority/age (the scheduler's order), then settled tasks by recency.
  const rank = (t: Task) => isActive(t) ? 0
    : t.status === "pending" ? 1 : t.status === "paused" ? 2
    : t.status === "failed" ? 3 : t.status === "completed" ? 4 : 5;
  const ordered = [...filtered].sort((a, b) => rank(a) - rank(b)
    || (a.status === "pending" && b.status === "pending"
      ? b.priority - a.priority || a.createdAt - b.createdAt
      : b.updatedAt - a.updatedAt));
  const cost = tasks.reduce((total, t) => total + (t.spentCostUsd ?? 0) + t.costUsd, 0);
  const tokens = tasks.reduce((total, t) => total + (t.spentTokens ?? 0) + t.tokens, 0);
  const title = navigation.find(item => item.id === view)?.label;
  const waiting = state ? undefined : "Aguardando dados do servidor";
  const engine = link === "live" ? state?.connection.message ?? "Conectando ao Autopilot…"
    : state ? "Conexão perdida. Reconectando…" : offline ? "O servidor não respondeu. Tentando novamente…" : "Conectando ao Autopilot…";
  const tag = state?.mode === "opencode" ? "LIVE ENGINE" : "DEMO MODE";
  const banner = !state
    ? { tone: offline ? "offline-banner" : "idle-banner", icon: <Radio size={18} />, title: offline ? "Sem conexão com o Autopilot" : "Conectando ao Autopilot", text: offline ? "O servidor não respondeu. Verifique se o Autopilot está em execução; a conexão é retomada automaticamente." : "Aguardando o servidor local enviar o primeiro estado.", tag: offline ? "OFFLINE" : "CONECTANDO" }
    : state.paused
      ? { tone: "paused-banner", icon: <Pause size={18} />, title: "A fila está pausada", text: "Libere a fila para iniciar tarefas pendentes. Tarefas interrompidas precisam de nova tentativa.", tag }
      : !state.connection.ok
        ? { tone: "offline-banner", icon: <Radio size={18} />, title: state.connection.message, text: "O Autopilot respondeu, mas o motor de execução ainda não está disponível. A verificação se repete automaticamente.", tag }
        : { tone: "", icon: <Zap size={18} />, title: state.mode === "opencode" ? "Conectado ao seu OpenCode" : "Um espaço para testar o piloto automático", text: state.mode === "opencode" ? "Sessões reais, com os provedores e as permissões do seu ambiente." : "Modo demonstração: explore o fluxo sem alterar arquivos ou consumir créditos de IA.", tag };
  return <div className="app-shell">
    <aside className="sidebar">
      <a className="brand" href="/" aria-label="Autopilot início"><span className="brand-icon"><Command size={23} /></span><span>autopilot<span className="brand-dot">.</span><small>OPENCODE CONTROL CENTER</small></span></a>
      <div className="workspace-switch"><span className="workspace-icon"><FolderGit2 size={18} /></span><div>Workspace local<small>{state ? folder(state.workspaceRoot) : offline ? "Sem conexão" : "Conectando…"}</small></div><span className="local-tag">LOCAL</span></div>
      <p className="nav-label">CONTROLE</p>
      <nav>{navigation.map(item => <button key={item.id} className={view === item.id ? "nav-item active" : "nav-item"} aria-current={view === item.id ? "page" : undefined} onClick={() => setView(item.id)}>
        <item.icon size={18} /><span>{item.label}</span>{item.id === "queue" && pending.length > 0 && <b>{pending.length}</b>}
      </button>)}</nav>
      <div className="sidebar-bottom">
        <div className="engine-card"><span className={`status-dot ${link === "live" && state?.connection.ok ? "online" : ""}`} /><strong>{state ? state.mode === "opencode" ? "OpenCode Engine" : "Demo Engine" : offline ? "Sem conexão" : "Conectando…"}</strong><p>{engine}</p><div><span>Concorrência</span><code>{active.length} / 1</code></div></div>
        <div className="version"><span><ShieldCheck size={14} /> Execução local</span><span>v0.1.0</span></div>
      </div>
    </aside>

    <div className="main-shell">
      <header className="topbar"><div className="breadcrumb">Workspace <ChevronRight size={14} /><span>{title}</span></div><div className="topbar-right"><span className={`live-indicator ${link === "live" ? "" : "offline"}`}><Radio size={14} />{link === "live" ? "Ao vivo" : state ? "Reconectando" : offline ? "Sem conexão" : "Conectando"}</span><span className="topbar-divider" /><span className="avatar">LOCAL</span></div></header>
      <main>
        <div className="page-heading"><div><div className="eyebrow"><span /> CENTRAL DE OPERAÇÕES</div><h1>{view === "overview" ? "Seu trabalho, em movimento." : title}</h1><p>{view === "overview" ? "Defina o objetivo. Acompanhe a execução. Volte para os resultados." : "Objetivos claros, execução acompanhada e histórico persistente."}</p></div><div className="heading-actions"><button className="button secondary" disabled={busy || !state} onClick={() => void control()}>{state?.paused ? <Play size={15} /> : <Pause size={15} />}{state?.paused ? "Liberar fila" : "Pausar tudo"}</button><button className="button primary" onClick={() => setCreating(true)} disabled={!state}><Plus size={17} /> Nova tarefa</button></div></div>
        {error && <div className="notice error" role="alert">{error}<button aria-label="Fechar aviso" onClick={() => setError("")}><X size={16} /></button></div>}
        <div className={`mode-banner ${banner.tone}`} role="status">
          <span className="mode-icon">{banner.icon}</span><div><strong>{banner.title}</strong><span>{banner.text}</span></div><span className="mode-tag">{banner.tag}</span>
        </div>

        {view === "supervised" && state && <Supervised initialQueue={queueId} state={state.supervised ?? { queues: [], objectives: [] }} root={state.workspaceRoot} mode={state.mode} />}
        {(view === "overview" || view === "queue") && <>
          <section className="metrics" aria-label="Métricas de execução">
            <Metric label="Sessões ativas" value={`${active.length}`} suffix="/ 1" icon={<Terminal size={18} />} note={waiting ?? (active.length ? "Execução em andamento" : "Pronto para o próximo objetivo")} accent />
            <Metric label="Tarefas concluídas" value={String(completed.length)} icon={<CheckCircle2 size={18} />} note={waiting ?? `${pending.length} ${pending.length === 1 ? "tarefa aguardando" : "tarefas aguardando"} na fila`} />
            <Metric label="Tokens reportados" value={number(tokens)} icon={<Gauge size={18} />} note="Acumulado entre tentativas" />
            <Metric label="Custo reportado" value={money(cost)} icon={<Wallet size={18} />} note={waiting ?? (state?.mode === "demo" ? "Nenhum consumo no modo demo" : "Conforme informado pelo provedor")} />
          </section>
          <div className="content-grid">
            <section className="panel task-panel">
              <div className="section-heading"><div><h2>Fila de execução <span className="count">{tasks.length}</span></h2><p>Do próximo passo ao objetivo concluído.</p></div><ListTodo size={19} className="muted" /></div>
              <div className="table-toolbar"><div className="filters">{[["all", "Todas"], ["running", "Em execução"], ["verifying", "Verificando"], ["pending", "Na fila"], ["paused", "Pausadas"], ["failed", "Falharam"], ["completed", "Concluídas"], ["cancelled", "Canceladas"]].map(([id, label]) => <button key={id} onClick={() => setFilter(id)} aria-pressed={filter === id} className={filter === id ? "selected" : ""}>{label}</button>)}</div><label className="search"><Search size={15} /><input aria-label="Buscar tarefa" placeholder="Buscar tarefa" value={search} onChange={e => setSearch(e.target.value)} /></label></div>
              {ordered.length ? <div className="task-list">{ordered.map(task => <button className="task-row" key={task.id} onClick={() => setSelected(task.id)}>
                <span className={`task-icon ${task.status}`}>{task.status === "completed" ? <Check size={19} /> : active.includes(task) ? <LoaderCircle className="spin" size={19} /> : <Terminal size={19} />}</span>
                <div className="task-info"><strong>{task.title}</strong><span><FolderGit2 size={12} />{folder(task.workspace)}<span className="separator">·</span>Tentativa {task.attempt}/{task.maxAttempts || "∞"}<span className="separator">·</span>{task.autonomy === "supervised" ? "Supervisionada" : "Autonomia total"}{(task.cycles ?? 0) > 0 && <> · {task.cycles} ciclo(s)</>}{task.dependsOnTaskId && <> · Etapa encadeada</>}{task.providerWait && <> · {task.providerWait.kind === "quota" ? "Cota" : "Limite temporário"} até {time(task.providerWait.until)}</>}{task.nextAttemptAt && task.nextAttemptAt > Date.now() && <> · retry {time(task.nextAttemptAt)}</>}</span></div><div className="task-row-end"><Badge status={task.status} /><ArrowUpRight size={16} /></div>
              </button>)}</div> : <div className="empty-state"><div className="empty-art"><span /><ListTodo size={28} /><span /></div><h3>{tasks.length ? "Nenhuma tarefa por aqui" : !state ? "Aguardando o servidor do Autopilot" : "Todo grande projeto começa com uma tarefa."}</h3><p>{tasks.length ? "Experimente outra busca ou outro filtro." : !state ? offline ? "Não foi possível conectar. A fila aparece assim que o servidor responder." : "A fila de tarefas aparece assim que a conexão abrir." : "Adicione um objetivo e deixe o Autopilot cuidar da fila, dos limites e do acompanhamento."}</p>{!tasks.length && <button className="button secondary" disabled={!state} onClick={() => setCreating(true)}><Plus size={15} /> Criar primeira tarefa</button>}<div className="empty-caption"><ShieldCheck size={13} /> Você define o objetivo e os limites.</div></div>}
              <div className="panel-footer"><span><span className="status-dot online" /> Checkpoints persistidos em SQLite</span><span>1 sessão por vez</span></div>
            </section>
            <section className="panel activity-panel"><div className="section-heading"><div><h2>Atividade recente</h2><p>O que está acontecendo agora.</p></div><span className="live-dot" /></div><Events events={(state?.events ?? []).slice(0, 6)} compact /><button className="text-link activity-link" onClick={() => setView("events")}>Ver todos os eventos <ArrowRight size={14} /></button></section>
          </div>
          <section className="workflow-strip"><div><span className="workflow-symbol"><Command size={20} /></span><div><h3>Autonomia com direção.</h3><p>Um ciclo simples. Cada etapa registrada.</p></div></div><div className="workflow-steps"><span><Circle size={14} /> Definir</span><ChevronRight size={14} /><span><Play size={13} /> Executar</span><ChevronRight size={14} /><span><ShieldCheck size={14} /> Validar</span><ChevronRight size={14} /><span><FileText size={14} /> Relatar</span></div></section>
        </>}
        {view === "events" && <section className="panel"><div className="section-heading"><div><h2>Histórico de eventos</h2><p>Últimos 150 eventos persistidos. Atualização em tempo real.</p></div><Activity size={20} /></div><Events events={state?.events ?? []} /></section>}
        {view === "reports" && <section className="panel"><div className="section-heading"><div><h2>Resultados e evidências</h2><p>Relatórios em Markdown e pacotes locais de diagnóstico.</p></div><FileText size={20} /></div>{tasks.map(task => <div className="report-row" key={task.id}><FileText size={22} /><div><strong>{task.title}</strong><span>{labels[task.status]} · {new Date(task.updatedAt).toLocaleDateString("pt-BR")}</span></div><a className="button secondary" href={`/api/tasks/${task.id}/report`} download><ArrowDownToLine size={15} /> Relatório</a><DebugExport taskId={task.id} compact /></div>)}{!tasks.length && <div className="empty-state"><FileText size={32} /><h3>Os resultados vão aparecer aqui.</h3><p>Relatórios e diagnósticos ficam disponíveis após criar uma tarefa.</p></div>}</section>}
        {view === "limits" && <div className="settings-stack">
          <section className="panel settings-panel"><div className="section-heading"><div><h2>Como usar</h2><p>Do primeiro teste sem custo até a execução real.</p></div><CircleHelp size={20} /></div>
            <ol className="steps">
              <li><strong>Teste sem custo no modo demo.</strong><p>É o padrão após <code>npm run dev</code>. As tarefas são simuladas em cerca de 12 segundos: nenhuma IA é chamada, nenhum arquivo é alterado e nenhum comando é executado.</p></li>
              <li><strong>Ative o modo real.</strong><p>Copie <code>.env.example</code> para <code>.env</code>, defina <code>AUTOPILOT_MODE=opencode</code> e aponte <code>WORKSPACE_ROOT</code> para a raiz dos seus projetos. Mantenha o OpenCode aberto e reinicie o Autopilot.</p></li>
              <li><strong>Confirme a conexão.</strong><p>Execute <code>npm run opencode:check</code> (não envia prompt nem consome IA) e confira o status de conexão abaixo. Modelos e credenciais ficam configurados no OpenCode.</p></li>
              <li><strong>Crie e acompanhe a tarefa.</strong><p>Use um repositório descartável na primeira execução real. Informe objetivo e limites; modelo e agente são opcionais. Na autonomia total (padrão), o Autopilot aprova permissões, responde formulários, repara validação reprovada e tenta de novo sozinho; na supervisionada, você decide cada pedido no painel ou no OpenCode.</p></li>
            </ol>
          </section>
          <section className="panel settings-panel"><div className="section-heading"><div><h2>Status de conexão</h2><p>Verificado a cada ciclo do supervisor.</p></div><Radio size={20} /></div>
            <dl>
              <div><dt>Modo de execução</dt><dd>{!state ? "Aguardando dados do servidor" : state.mode === "demo" ? <><span className={`status-dot ${state.connection.ok ? "online" : ""}`} />Demo · simulador local, sem IA</> : <><span className={`status-dot ${state.connection.ok ? "online" : ""}`} />OpenCode · sessões reais</>}</dd></div>
              <div><dt>Serviço OpenCode</dt><dd><span className={`status-dot ${link === "live" && state?.connection.ok ? "online" : ""}`} />{state ? state.connection.message : offline ? unreachable : "Conectando ao Autopilot…"}</dd></div>
              <div><dt>Painel e Autopilot</dt><dd><span className={`status-dot ${link === "live" ? "online" : ""}`} />{link === "live" ? "Conectado · atualização em tempo real" : state ? "Conexão perdida · reconectando" : offline ? "Sem conexão" : "Conectando…"}</dd></div>
              <div><dt>Pastas de projeto</dt><dd><code>{state ? (state.allowAnyWorkspace ? `${state.workspaceRoot} (padrão) · qualquer pasta do PC` : state.workspaceRoot) : "—"}</code></dd></div>
            </dl>
          </section>
          <section className="panel settings-panel"><div className="section-heading"><div><h2>Configuração da execução</h2><p>Os limites de tempo, tokens, custo e tentativas são definidos por tarefa.</p></div><ShieldCheck size={20} /></div><dl>
            <div><dt>Motor de execução</dt><dd>{!state ? "Aguardando conexão" : state.mode === "demo" ? "Simulador local" : "OpenCode V2 · cliente oficial"}</dd></div>
            <div><dt>Modelo e agente</dt><dd>{state?.mode === "demo" ? "Não se aplicam no modo demo." : "Opcionais em cada tarefa; sem escolha, vale o padrão do OpenCode."}</dd></div>
            <div><dt>Concorrência</dt><dd>1 sessão por vez</dd></div>
            <div><dt>Persistência</dt><dd>SQLite · WAL · checkpoints antes do envio</dd></div>
            <div><dt>Recuperação</dt><dd>Reconcilia a sessão existente sem reenviar o objetivo; na autonomia total, falhas recuperáveis voltam para a fila com backoff e contexto da tentativa anterior.</dd></div>
            <div><dt>Autorizações</dt><dd>Autonomia total (padrão): permissões da sessão são aprovadas uma vez e formulários são respondidos automaticamente, com registro em eventos. Supervisionada: cada pedido espera sua decisão na aba Autorizações.</dd></div>
            <div><dt>Orçamento</dt><dd>0 = ilimitado para custo, tokens, tempo, inatividade, tentativas e ciclos. Edite no detalhe mesmo durante execução. Consumo continua acumulado entre tentativas; a interrupção pode ocorrer após um passo do modelo.</dd></div>
          </dl><div className="settings-note"><ShieldCheck size={20} /><p>Este painel é local (<code>127.0.0.1</code>) e executa uma sessão por vez. A lista de pastas autorizadas (quando não configurada como "qualquer pasta") impede cadastrar projetos fora da raiz, mas não é um sandbox para as ferramentas do agente: prefira repositórios descartáveis.</p></div></section>
        </div>}
        <footer className="page-footer"><span>AUTOPILOT <span>/</span> Menos supervisão. Mais progresso.</span><span><ShieldCheck size={13} /> Seus objetivos. Seus limites.</span></footer>
      </main>
    </div>
    {creating && state && <CreateTask root={state.workspaceRoot} allowAny={state.allowAnyWorkspace} mode={state.mode} onClose={() => setCreating(false)} onCreated={id => { setCreating(false); setQueueId(id); setView(id ? "supervised" : "queue"); setFilter("all"); }} />}
    {/* A chave reinicia abas, avisos e leitura da sessão a cada tarefa aberta, evitando que estados de uma tarefa valem para outra. */}
    {selectedTask && <TaskDetail events={state?.events ?? []} key={selectedTask.id} task={selectedTask} onClose={() => setSelected(undefined)} busy={busy} onAction={action} />}
  </div>;
}

function Metric({ label, value, suffix, icon, note, accent }: { label: string; value: string; suffix?: string; icon: React.ReactNode; note: string; accent?: boolean }) {
  return <div className={`metric ${accent ? "accent" : ""}`}><div className="metric-label">{label}<span>{icon}</span></div><div className="metric-value">{value}<small>{suffix}</small></div><p>{accent && <span className="status-dot online" />}{note}</p></div>;
}

function Events({ events, compact = false }: { events: AuditEvent[]; compact?: boolean }) {
  if (!events.length) return <div className="events-empty"><span><Activity size={23} /></span><strong>Tudo pronto por aqui.</strong><p>Os eventos de execução aparecem assim que você adicionar uma tarefa.</p></div>;
  return <div className={`events-list ${compact ? "compact" : ""}`}>{events.map(event => <div className={`event ${event.level}`} key={event.id}><span className="event-dot" /><div><p>{event.message}</p><time>{time(event.at)}</time></div>{!compact && <code>{event.taskId?.slice(0, 8) ?? "sistema"}</code>}</div>)}</div>;
}

function readSelection(data: FormData) {
  const subagents = data.getAll("subagents").map(String);
  const subagentModels = subagents.flatMap(agent => {
    const model = String(data.get(`subagentModel:${agent}`) || "");
    return model ? [{ agent, model }] : [];
  });
  return { model: String(data.get("model") || ""), agent: String(data.get("agent") || ""),
    verifierModel: String(data.get("verifierModel") || ""), subagents, subagentModels };
}

function SelectionFields({ task, staged }: { task?: Task; staged?: boolean }) {
  const runtimeHint = useId();
  const [options, setOptions] = useState<OpenCodeOptions>();
  const [optionsError, setOptionsError] = useState("");
  const [optionsAttempt, setOptionsAttempt] = useState(0);
  const [model, setModel] = useState(task?.model ?? "");
  const [verifierModel, setVerifierModel] = useState(task?.verifierModel ?? "");
  const [agent, setAgent] = useState(task?.agent ?? "");
  const [subagents, setSubagents] = useState<string[]>(task?.subagents ?? []);
  const [subagentModels, setSubagentModels] = useState<Record<string, string>>(() => Object.fromEntries((task?.subagentModels ?? []).map(item => [item.agent, item.model])));
  const models = options?.models ?? [];
  const agents = options?.agents ?? [];
  const subagentOptions = options?.subagents ?? [];
  const catalogModels = [...models];
  const catalogAgents = [...agents];
  const catalogSubagents = [...subagentOptions];
  if (task) {
    for (const id of [task.model, task.verifierModel, ...(task.subagentModels ?? []).map(item => item.model)]) {
      if (id && !catalogModels.some(item => item.id === id)) catalogModels.push({ id, name: id, provider: "Seleção atual" });
    }
    if (task.agent && !catalogAgents.some(item => item.id === task.agent)) catalogAgents.push({ id: task.agent, name: task.agent });
    for (const id of task.subagents ?? []) {
      if (!catalogSubagents.some(item => item.id === id)) catalogSubagents.push({ id, name: id });
    }
  }
  const defaultModel = options?.defaultModel && models.some(item => item.id === options.defaultModel) ? options.defaultModel : "";
  const defaultName = defaultModel ? models.find(item => item.id === defaultModel)?.name ?? defaultModel : "";
  const providers = catalogModels.reduce<Record<string, ModelOption[]>>((groups, item) => { (groups[item.provider] ??= []).push(item); return groups; }, {});
  // Lista de modelos/agentes só existe no modo real. Se falhar, o formulário continua utilizável e a tarefa usa o padrão do OpenCode.
  useEffect(() => {
    const controller = new AbortController();
    setOptionsError("");
    get<OpenCodeOptions>("/api/opencode/options", controller.signal)
      .then(data => { if (!controller.signal.aborted) setOptions(data); })
      .catch((e: Error) => { if (!controller.signal.aborted) setOptionsError(e.message); });
    return () => controller.abort();
  }, [optionsAttempt]);
  // A reloaded catalog may no longer offer the previous selection; never
  // submit a model/agent the select no longer shows.
  useEffect(() => {
    if (!options || task) return;
    if (model && !options.models.some(item => item.id === model)) setModel("");
    if (agent && !options.agents.some(item => item.id === agent)) setAgent("");
    setSubagents(current => current.filter(id => options.subagents.some(item => item.id === id)));
  }, [options, model, agent, task]);
  return <>
    <div className="form-divider"><Cpu size={15} /> Orquestração no OpenCode</div>
    <div className="form-grid execution-grid">
      <label>{staged ? "Modelo executor" : "Modelo do orquestrador"} <span className="optional">opcional</span><select name="model" value={model} disabled={!options && !task} onChange={e => setModel(e.target.value)} aria-describedby={runtimeHint}>
        {options || task ? <option value="" disabled={!!(task?.sessionId && task.model)}>{defaultName ? `Padrão do OpenCode · ${defaultName}` : "Padrão do OpenCode"}</option> : <option value="">{optionsError ? "Padrão do OpenCode" : "Carregando modelos…"}</option>}
        {Object.entries(providers).map(([provider, items]) => <optgroup key={provider} label={provider}>{items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup>)}
      </select></label>
      <label>{staged ? "Agente executor" : "Agente orquestrador"} <span className="optional">opcional</span><select name="agent" value={agent} disabled={!options && !task} onChange={e => setAgent(e.target.value)} aria-describedby={runtimeHint}>
        {options || task ? <option value="" disabled={!!(task?.sessionId && task.agent)}>Padrão do OpenCode</option> : <option value="">{optionsError ? "Padrão do OpenCode" : "Carregando agentes…"}</option>}
        {catalogAgents.map(item => <option key={item.id} value={item.id} title={item.description}>{item.name}</option>)}
      </select>{agent && <small className="agent-description">{catalogAgents.find(item => item.id === agent)?.description}</small>}</label>
      {staged ? [["plannerModel", "Planejador", "revisor"], ["reviewerModel", "Revisor técnico", "executor"], ["leadModel", "Orquestrador", "planejador"]].map(([key, name, fallback]) =>
        <label key={key}>{name}<select name={key}><option value="">Mesmo modelo do {fallback}</option>
          {models.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}
        </select></label>) : <><label>Modelo verificador (opcional)
        <select name="verifierModel" value={verifierModel} disabled={!options && !task} onChange={e => setVerifierModel(e.target.value)}>
          <option value="">— nenhum —</option>
          {Object.entries(providers).map(([provider, items]) => <optgroup key={provider} label={provider}>{items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup>)}
        </select>
        <small>Uma IA separada revisará a conclusão antes de encerrar a tarefa.</small>
      </label>
      <fieldset className="subagents-field">
        <legend>Subagentes para delegação <span className="optional">opcional</span></legend>
        {catalogSubagents.length ? <div className="subagents-list">{catalogSubagents.map(item => <label key={item.id} className="subagent-option"><input type="checkbox" checked={subagents.includes(item.id)} onChange={e => setSubagents(current => e.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))} /><span><strong>{item.name}</strong> <code>{item.id}</code>{item.description && <small>{item.description}</small>}</span></label>)}</div>
          : <p className="subagents-empty">{options ? "O OpenCode não informou subagentes disponíveis." : "Carregando subagentes do OpenCode…"}</p>}
        {subagents.map(id => <label key={id}>Modelo para {id} <span className="optional">preferência</span>
          <input type="hidden" name="subagents" value={id} />
          <select name={`subagentModel:${id}`} value={subagentModels[id] ?? ""} onChange={e => setSubagentModels(current => ({ ...current, [id]: e.target.value }))}>
            <option value="">Padrão do subagente</option>
            {Object.entries(providers).map(([provider, items]) => <optgroup key={provider} label={provider}>{items.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}</optgroup>)}
          </select>
        </label>)}
        {!!subagents.length && <small>O modelo é uma instrução ao orquestrador. O uso depende da ferramenta e do subagente aceitarem essa configuração; não é garantido pelo Autopilot.</small>}
        {!!subagents.length && <label>Subagentes simultâneos (máx.)<select name="maxParallelSubagents" defaultValue={task?.maxParallelSubagents ?? 3}>{(task ? [1, 2, 3, 4, 5, 6, 7, 8] : [1, 2, 3, 4, 6, 8]).map(n => <option key={n} value={n}>{n}</option>)}</select></label>}
      </fieldset></>}
      <p id={runtimeHint} className="form-hint" role="status">{optionsError
        ? <>Não foi possível carregar modelos e agentes ({optionsError}). {!task && "A tarefa será criada com o padrão do OpenCode."}<button type="button" className="link-button" onClick={() => setOptionsAttempt(attempt => attempt + 1)}><RefreshCw size={12} />Tentar novamente</button></>
        : options ? <>A sessão é executada de verdade pelo OpenCode e consome créditos do provedor configurado nele. Sem escolha, vale o padrão{defaultName ? ` (${defaultName})` : ""}. Com subagentes marcados, o orquestrador delega as partes independentes e integra o resultado.{!models.length && !agents.length && " O OpenCode não informou modelos ou agentes alternativos."}</>
        : <>Carregando modelos e agentes do OpenCode… {!task && "Você já pode enviar: sem escolha, vale o padrão."}</>}</p>
    </div>
  </>;
}

function CreateTask({ root, allowAny, mode, onClose, onCreated }: { root: string; allowAny?: boolean; mode: string; onClose: () => void; onCreated: (queueId?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const real = mode === "opencode";
  const [instructions, setInstructions] = useState<{ name: string; text: string }>({ name: "", text: "" });
  const [instructionsError, setInstructionsError] = useState("");
  const [sessionExport, setSessionExport] = useState<{ name: string; json: string; parsed: ParsedSessionExport } | null>(null);
  const [sessionExportError, setSessionExportError] = useState("");
  const [sessionExportLoading, setSessionExportLoading] = useState(false);
  const [runtime, setRuntime] = useState(120);
  const [tokenLimit, setTokenLimit] = useState(100000);
  const [attemptLimit, setAttemptLimit] = useState(5);
  const [cycleLimit, setCycleLimit] = useState(5);
  const [autonomy, setAutonomy] = useState("full");
  const staged = autonomy === "staged";
  const [commands, setCommands] = useState("");
  const [requestId] = useState(() => crypto.randomUUID());
  const [costLimit, setCostLimit] = useState(2);
  const [idleLimit, setIdleLimit] = useState(10);
  const sessionExportWorker = useRef<Worker | null>(null);
  useEffect(() => () => { sessionExportWorker.current?.terminate(); }, []);
  const hasAttachment = Boolean(instructions.text.trim() || sessionExport);
  const label = useId(), description = useId(), workspaceHint = useId(), validationHint = useId();
  async function loadInstructions(file: File | undefined) {
    setInstructionsError("");
    if (!file) return;
    if (!/\.(md|markdown)$/i.test(file.name)) { setInstructionsError("Use um arquivo .md ou .markdown."); return; }
    const text = await file.text();
    if (text.trim().length < 10) { setInstructionsError("O arquivo .md está vazio ou curto demais."); return; }
    setInstructions({ name: file.name, text });
  }
  function loadSessionExport(file: File | undefined) {
    if (!file) return;
    sessionExportWorker.current?.terminate();
    sessionExportWorker.current = null;
    setSessionExport(null);
    setSessionExportError("");
    setSessionExportLoading(false);
    if (file.size > SESSION_EXPORT_MAX_BYTES) { setSessionExportError(SESSION_EXPORT_SIZE_ERROR); return; }
    try {
      const worker = new Worker(new URL("./session-export.worker.ts", import.meta.url), { type: "module" });
      sessionExportWorker.current = worker;
      setSessionExportLoading(true);
      const finish = () => {
        worker.terminate();
        sessionExportWorker.current = null;
        setSessionExportLoading(false);
      };
      worker.onmessage = (event: MessageEvent<{ json: string; parsed: ParsedSessionExport; error?: string }>) => {
        if (sessionExportWorker.current !== worker) return;
        if (event.data.error) setSessionExportError(event.data.error);
        else setSessionExport({ name: file.name, json: event.data.json, parsed: event.data.parsed });
        finish();
      };
      worker.onerror = () => {
        if (sessionExportWorker.current !== worker) return;
        setSessionExportError("Não foi possível ler a exportação. Tente selecionar o arquivo novamente.");
        finish();
      };
      worker.postMessage(file);
    } catch (e) {
      sessionExportWorker.current?.terminate();
      sessionExportWorker.current = null;
      setSessionExportLoading(false);
      setSessionExportError((e as Error).message);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !staged && (sessionExportLoading || sessionExportError)) return;
    const data = new FormData(event.currentTarget);
    const { model, agent, verifierModel, subagents, subagentModels } = readSelection(data);
    setBusy(true); setError("");
    try {
      if (staged) {
        const payload = stagedPayload(data, [{ path: instructions.name, content: instructions.text, watchSource: false }], commands, requestId);
        const result = await post("/api/supervised/queues", payload) as { queue?: { id: string } };
        if (!result?.queue?.id) throw new Error("Não foi possível confirmar o cadastro da fila.");
        onCreated(result.queue.id);
        return;
      }
      await post("/api/tasks", {
        title: data.get("title"), objective: data.get("objective") || "", workspace: data.get("workspace"),
        ...(instructions.text.trim() ? { instructionsMarkdown: instructions.text, instructionsFileName: instructions.name || "instrucoes.md" } : {}),
        ...(sessionExport ? { sessionExportJson: sessionExport.json, sessionExportFileName: sessionExport.name } : {}),
        priority: Number(data.get("priority")), maxAttempts: Number(data.get("maxAttempts")), maxCycles: Number(data.get("maxCycles")),
        maxRuntimeMinutes: Number(data.get("maxRuntimeMinutes")), idleTimeoutMinutes: Number(data.get("idleTimeoutMinutes")),
        maxTokens: Number(data.get("maxTokens")), maxCostUsd: Number(data.get("maxCostUsd")),
        validationCommand: data.get("validationCommand"),
        autonomy: data.get("autonomy") || "full",
        // Vazio (ou ausente) = padrão do OpenCode.
        ...(real && model ? { model } : {}), ...(real && agent ? { agent } : {}),
        ...(real && verifierModel ? { verifierModel } : {}),
        ...(real && subagents.length ? { subagents, maxParallelSubagents: Number(data.get("maxParallelSubagents") || 3),
          subagentModels } : {}),
      });
      onCreated();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <Dialog onClose={onClose} busy={busy} label={label} describedBy={description}><div className="modal-heading"><div><span className="eyebrow">PRÓXIMO OBJETIVO</span><h2 id={label}>O que vamos fazer?</h2><p id={description}>Uma tarefa clara, com limites definidos.</p></div><button className="icon-button" aria-label="Fechar" disabled={busy} onClick={onClose}><X size={20} /></button></div>
    <form onSubmit={submit}>
      <label>Nome da tarefa<input name="title" data-autofocus required minLength={3} maxLength={120} placeholder="Ex.: Melhorar a cobertura de testes" /></label>
      <label>Autonomia<select name="autonomy" value={autonomy} onChange={e => setAutonomy(e.target.value)}><option value="full">Total — decide, aprova permissões, repara e tenta de novo sozinho</option><option value="supervised">Supervisionada — espera você em permissões, falhas e formulários</option><option value="staged" disabled={!real}>Por etapas{!real && " — requer OpenCode"}</option></select></label>
      {staged && <StageOptions />}
      <label hidden={staged} style={staged ? { display: "none" } : undefined}>Objetivo {hasAttachment && <span className="optional">opcional com anexo</span>}<textarea disabled={staged} name="objective" required={!hasAttachment} minLength={hasAttachment ? undefined : 10} maxLength={20000} rows={4} placeholder={hasAttachment ? "Opcional: sem objetivo, o agente continua a partir do anexo abaixo." : "Descreva o resultado esperado, o escopo e os critérios de conclusão…"} /></label>
      <div className="instructions-md">
        <label>Instruções via arquivo .md <span className="optional">{staged ? "obrigatório" : "opcional"}</span><input type="file" accept=".md,.markdown,text/markdown" onChange={e => { void loadInstructions(e.target.files?.[0]); e.target.value = ""; }} /></label>
        {instructionsError && <p className="form-hint" role="alert">{instructionsError}</p>}
        {instructions.text.trim() ? <>
          <p className="form-hint" role="status">Carregado: <code>{instructions.name}</code> · {instructions.text.length.toLocaleString("pt-BR")} caracteres. O conteúdo vai junto no prompt do agente. <button type="button" className="link-button" onClick={() => setInstructions({ name: "", text: "" })}>Remover</button></p>
          <label>Conteúdo do .md (editável)<textarea value={instructions.text} rows={8} onChange={e => setInstructions(current => ({ ...current, text: e.target.value }))} /></label>
        </> : <p className="form-hint">{staged ? "O Markdown define o objetivo completo." : "Anexe um .md com as instruções detalhadas; com ele, o objetivo acima vira opcional."}</p>}
      </div>
      {!staged && <div className="instructions-md">
        <label>Exportação de sessão do OpenCode <span className="optional">opcional · até 64 MB, com ou sem extensão</span><input type="file" disabled={busy} onChange={e => { loadSessionExport(e.target.files?.[0]); e.target.value = ""; }} /></label>
        {sessionExportLoading && <p className="form-hint" role="status">Lendo e verificando a exportação…</p>}
        {sessionExportError && <p className="form-hint" role="alert">{sessionExportError} <button type="button" className="link-button" onClick={() => setSessionExportError("")}>Continuar sem exportação</button></p>}
        {sessionExport ? <>
          <p className="form-hint" role="status">Carregado: <code>{sessionExport.name}</code> · sessão “{sessionExport.parsed.title}” · {sessionExport.parsed.messageCount} mensagens ({sessionExport.parsed.userCount} suas, {sessionExport.parsed.assistantCount} do assistente){sessionExport.parsed.truncated ? " · transcrição resumida por tamanho" : ""}. O agente continua de onde a sessão parou. <button type="button" className="link-button" onClick={() => setSessionExport(null)}>Remover</button></p>
          <details><summary>Ver transcrição que vai para o agente</summary><pre className="session-context-preview">{sessionExport.parsed.context}</pre></details>
        </> : <p className="form-hint">Selecione a exportação do OpenCode, inclusive arquivos sem extensão como <code>sessao</code>. O formato JSON é reconhecido pelo conteúdo; não precisa renomear. Só mensagens e resumo das ferramentas entram no contexto.</p>}
      </div>}
      <label>Pasta do projeto<input name="workspace" defaultValue={root} required aria-describedby={workspaceHint} /><small id={workspaceHint} aria-hidden="true">{allowAny ? "Qualquer pasta do PC é aceita; digite o caminho completo." : `Deve estar dentro de ${root}`}</small></label>
      {staged ? <Commands text={commands} setText={setCommands} /> : <label>Comando de validação <span className="optional">opcional</span><input name="validationCommand" placeholder="Ex.: npm test" maxLength={2000} aria-describedby={validationHint} /><small id={validationHint} aria-hidden="true">{mode === "demo" ? "No modo demo, nenhum comando é executado." : "Vazio na autonomia total: o Autopilot descobre o teste do projeto e manda o agente reparar se falhar."}</small></label>}
      <div className="form-divider"><ShieldCheck size={15} /> Limites desta tarefa</div>
      {!staged && <><button type="button" className="button secondary" onClick={() => { setRuntime(480); setTokenLimit(0); setAttemptLimit(10); setCycleLimit(100); setAutonomy("full"); }}><Clock3 size={15} />Aplicar longa duração — 8 horas</button>
      <button type="button" className="button secondary" onClick={() => { setRuntime(0); setTokenLimit(0); setAttemptLimit(0); setCycleLimit(0); setCostLimit(0); setIdleLimit(0); setAutonomy("full"); }}>Sem limites — zerar todos</button>
      <p className="form-hint">Perfil de 8h: autonomia total, sem teto de tokens, 100 ciclos e até 10 tentativas. O limite de custo abaixo continua valendo. A tarefa encerra antes se concluir o objetivo.</p>
      <p className="form-hint">0 = ilimitado em cada campo abaixo. Consumo continua sendo registrado. Conclusão do objetivo, pausa e cancelamento manual continuam funcionando.</p></>}
      <div className="form-grid">
        <label>Tempo máximo (min, 0 = ilimitado)<input name="maxRuntimeMinutes" type="number" min={0} max={1440} value={runtime} onChange={e => setRuntime(Number(e.target.value))} required /></label>
        {!staged && <label>Inatividade (min, 0 = ilimitado)<input name="idleTimeoutMinutes" type="number" min={0} max={60} value={idleLimit} onChange={e => setIdleLimit(Number(e.target.value))} required /></label>}
        <label>Tokens no total (0 = sem teto)<input name="maxTokens" type="number" min={0} max={10000000} value={tokenLimit} onChange={e => setTokenLimit(Number(e.target.value))} required /></label>
        <label>Custo total (US$, 0 = ilimitado)<input name="maxCostUsd" type="number" min={0} max={1000} step={0.01} value={costLimit} onChange={e => setCostLimit(Number(e.target.value))} required /></label>
        {staged ? <>
          <label>Correções (0 = ilimitado)<input type="number" name="maxCorrections" required min={0} max={1000} defaultValue={3} /></label>
          <label>Sem progresso (0 = ilimitado)<input type="number" name="maxNoProgress" required min={0} max={1000} defaultValue={3} /></label>
        </> : <><label>Tentativas (0 = ilimitado)<input name="maxAttempts" type="number" min={0} max={10} value={attemptLimit} onChange={e => setAttemptLimit(Number(e.target.value))} required /></label>
        <label>Ciclos de continuação/reparo (0 = ilimitado)<input name="maxCycles" type="number" min={0} max={1000} value={cycleLimit} onChange={e => setCycleLimit(Number(e.target.value))} required /></label>
        <label>Prioridade<select name="priority" defaultValue="0"><option value="0">Normal</option><option value="5">Alta</option><option value="10">Urgente</option></select></label></>}
      </div>
      {real && <SelectionFields staged={staged} />}
      {error && <div className="notice error" role="alert">{error}</div>}
      <div className="modal-footer"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Voltar</button><button className="button primary" disabled={busy || (staged ? instructions.text.trim().length < 10 : sessionExportLoading || Boolean(sessionExportError))}>{busy || sessionExportLoading ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}{staged ? "Iniciar por etapas" : "Adicionar à fila"}</button></div>
    </form>
  </Dialog>;
}

type TabId = "mission" | "result" | "chat" | "changes" | "permissions";
const tabs: { id: TabId; label: string; icon: typeof FileText }[] = [
  { id: "result", label: "Resultado", icon: FileText }, { id: "chat", label: "Conversa", icon: MessageSquare },
  { id: "mission", label: "Progresso", icon: ListTodo },
  { id: "changes", label: "Alterações", icon: FileDiff }, { id: "permissions", label: "Autorizações", icon: ShieldAlert },
];

type ResumePhaseName = "execution" | "validation" | "verification" | "repair" | "confirmation" | "next_instructions" | "reconciliation";
type ResumePlanActionName = "continue" | "verify_only" | "validate_only" | "configure_validation" | "new_session" | "check_state";
type ResumePhasePostAction = Exclude<ResumePlanActionName, "configure_validation">;
interface ResumePlanAction { action: ResumePlanActionName; available: boolean; reason?: string }
interface ResumePlan {
  taskId: string; status: TaskStatus; attempt: number; generation: number;
  savedPhase: ResumePhaseName | null; pauseCode: string | null; checkpointStale: boolean; terminalConfirmed: boolean;
  executorSessionAvailable: boolean; validationRequired: boolean; validationConfigured: boolean; validationValid: boolean;
  workspaceChecked: boolean; workspaceChanged: boolean | null; workspaceError: string | null;
  verifierConfigured: boolean; verifierVerdict?: "approved" | "rejected" | "invalid" | "error"; reviewRounds: number;
  recommendation: "continue" | "verify_only" | "validate_only" | "configure_validation" | "new_session" | "repair" | "reconcile" | "none";
  reasons: string[]; actions: ResumePlanAction[];
  // Ciclo de revalidação (opcionais: prévias de backend anterior não os trazem).
  historyAvailable?: boolean; divergedDuring?: boolean; divergedAfter?: boolean;
  deltaDuring?: string | null; deltaAfter?: string | null; recurred?: boolean; comparisons?: string[];
}
const resumePhaseLabels: Record<ResumePhaseName, string> = {
  execution: "execução", validation: "validação", verification: "verificação", repair: "reparo",
  confirmation: "confirmação", next_instructions: "próximas instruções", reconciliation: "reconciliação",
};

/** Estado compartilhado das abas que dependem da sessão: carregando, erro com "tentar novamente" ou conteúdo. */
function SessionState({ error, retry }: { error: string; retry: () => void }) {
  return error
    ? <PanelState icon={<CircleAlert size={26} />} title="Não foi possível carregar os detalhes desta sessão." text={error} action={<button className="button secondary" onClick={retry}><RefreshCw size={14} />Tentar novamente</button>} />
    : <PanelState icon={<LoaderCircle size={26} className="spin" />} title="Carregando detalhes da sessão…" />;
}

function PanelState({ icon, title, text, action }: { icon: ReactNode; title: string; text?: string; action?: ReactNode }) {
  return <div className="panel-state">{icon}<strong>{title}</strong>{text && <p>{text}</p>}{action}</div>;
}

/** Diff como texto puro: cada linha é um nó de texto (escapado pelo React) e a cor vem apenas do prefixo +, - ou @@. */
const MAX_DIFF_LINES = 2_000;
const limitInputs: Array<{ key: keyof TaskLimits; label: string; max: number; step?: number }> = [
  { key: "maxRuntimeMinutes", label: "Tempo máximo (min)", max: 1440 },
  { key: "idleTimeoutMinutes", label: "Inatividade (min)", max: 60 },
  { key: "maxTokens", label: "Tokens totais", max: 10_000_000 },
  { key: "maxCostUsd", label: "Custo total (US$)", max: 1000, step: 0.01 },
  { key: "maxAttempts", label: "Tentativas", max: 10 },
  { key: "maxCycles", label: "Ciclos de continuação/reparo", max: 1000 },
];
function Diff({ diff }: { diff: DiffView }) {
  const allLines = diff.patch.split(/\r?\n/);
  const lines = allLines.slice(0, MAX_DIFF_LINES);
  const tone = (line: string) => line.startsWith("+++") || line.startsWith("---") ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
  return <article className="diff"><header className="diff-head"><FileDiff size={15} /><code>{diff.file}</code><span className="diff-stats">{diff.status && <em>{({ added: "adicionado", deleted: "removido", modified: "modificado" } as Record<string, string>)[diff.status] ?? diff.status}</em>}<b className="add">+{diff.additions}</b><b className="del">−{diff.deletions}</b></span></header>
    <pre>{diff.patch ? lines.map((line, index) => <span key={index} className={tone(line)}>{line}{"\n"}</span>) : "O OpenCode não enviou o conteúdo desta alteração."}</pre>{allLines.length > lines.length && <p className="form-hint">Diff truncado na exibição: mostrando {lines.length} de {allLines.length} linhas.</p>}</article>;
}

interface RuntimeResult {
  policy: RuntimePolicy | null; changed: boolean; updateDefault: boolean;
  previewId: string; previousDefault: RuntimePolicy | null;
}
interface RuntimePreview extends RuntimeResult {
  scope: ProfileScope;
  policy: RuntimePolicy | null; changed: boolean;
  attempt: number; generation: number; paths: RuntimeFile[]; critical: RuntimeFile[];
}

function TaskDetail({ task, events, onClose, busy, onAction }: { task: Task; events: AuditEvent[]; onClose: () => void; busy: boolean; onAction: (path: string) => Promise<string> }) {
  const [tab, setTab] = useState<TabId>("result");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editingSelection, setEditingSelection] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [editingLimits, setEditingLimits] = useState(false);
  const [savingLimits, setSavingLimits] = useState(false);
  const [addingInstructions, setAddingInstructions] = useState(false);
  const [instructionText, setInstructionText] = useState("");
  const [instructionFile, setInstructionFile] = useState("");
  const [instructionError, setInstructionError] = useState("");
  const [instructionBusy, setInstructionBusy] = useState(false);
  const [resumePlan, setResumePlan] = useState<ResumePlan>();
  const [resumePlanLoading, setResumePlanLoading] = useState(false);
  const [resumePlanError, setResumePlanError] = useState("");
  const [resumeBusy, setResumeBusy] = useState(false);
  const [divergenceExpanded, setDivergenceExpanded] = useState(false);
  const [validationDialogOpen, setValidationDialogOpen] = useState(false);
  const [validationCommand, setValidationCommand] = useState("");
  const [runtimeDialogOpen, setRuntimeDialogOpen] = useState(false);
  const [runtimePaths, setRuntimePaths] = useState<RuntimeFile[]>([]);
  const [runtimeCritical, setRuntimeCritical] = useState<RuntimeFile[]>([]);
  const [runtimeScope, setRuntimeScope] = useState<ProfileScope>("task");
  const [runtimePreview, setRuntimePreview] = useState<RuntimePreview>();
  const [newSessionDialogOpen, setNewSessionDialogOpen] = useState(false);
  const [resumeDialogError, setResumeDialogError] = useState("");
  const resumeInFlight = useRef(false);
  const canEditLimits = task.status !== "cancelled" && (task.status !== "completed" || task.instructionsReady);
  const [replying, setReplying] = useState<string>();
  const [handled, setHandled] = useState<Record<string, "once" | "reject">>({});
  const [replyError, setReplyError] = useState<{ id: string; message: string }>();
  const [refreshKey, setRefreshKey] = useState(0);
  const { session, updatedAt, error: sessionError } = useSession(task, refreshKey);
  const label = useId(), ids = useId(), validationLabel = useId(), runtimeLabel = useId(), newSessionLabel = useId();
  const tabButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  const refresh = () => setRefreshKey(key => key + 1);
  const pending = (session?.permissions ?? []).filter(request => !handled[request.id]);
  const counts: Record<TabId, number> = { mission: 0, result: 0, chat: session?.messages.length ?? 0, changes: session?.diffs.length ?? 0, permissions: pending.length };
  const automatic = isActive(task) || pending.length > 0;
  const messages = session ? [...session.messages].sort((a, b) => a.createdAt - b.createdAt) : [];
  const fullResume = task.autonomy !== "supervised" && task.mode === "opencode";
  const canResumeByPhase = !task.providerWait && task.status === "paused" && !task.stopRequested && task.mode === "opencode";
  const resumePlanForTask = resumePlan?.taskId === task.id ? resumePlan : undefined;
  const resumeDisabled = busy || savingLimits || savingSelection || resumeBusy || resumePlanLoading;
  const hasResumeSession = Boolean(task.sessionId && task.dispatch === "sent");
  const planAction = (action: ResumePlanActionName) => resumePlanForTask?.actions.find(item => item.action === action);
  const continueAction = planAction("continue");
  const divergence = resumePlanForTask && (resumePlanForTask.divergedDuring || resumePlanForTask.divergedAfter || resumePlanForTask.recurred) ? resumePlanForTask : undefined;
  const divergenceDetails = divergence ? [divergence.divergedDuring && divergence.deltaDuring, divergence.deltaAfter].filter((line): line is string => Boolean(line)).map(omitRuntimeFileNames) : [];
  const lastResumeReason = resumePlanForTask?.reasons.at(-1) ?? "";
  async function refreshResumePlan(signal?: AbortSignal) {
    if (!canResumeByPhase) return undefined;
    setResumePlanLoading(true);
    if (!signal?.aborted) setResumePlanError("");
    try {
      const plan = await get<ResumePlan>(`/api/tasks/${encodeURIComponent(task.id)}/resume-plan`, signal);
      if (!signal?.aborted) { setResumePlan(plan); setResumePlanError(""); }
      return plan;
    } catch (e) {
      if (!signal?.aborted && (e as Error).name !== "AbortError") setResumePlanError((e as Error).message);
      return undefined;
    } finally {
      if (!signal?.aborted) setResumePlanLoading(false);
    }
  }
  useEffect(() => {
    setDivergenceExpanded(false);
    if (!canResumeByPhase) {
      setResumePlan(undefined); setResumePlanError(""); setResumePlanLoading(false);
      setValidationDialogOpen(false); setRuntimeDialogOpen(false); setRuntimePreview(undefined); setNewSessionDialogOpen(false);
      return;
    }
    const controller = new AbortController();
    void refreshResumePlan(controller.signal);
    return () => controller.abort();
    // Carrega ao abrir o detalhe (e quando a tarefa entra em pausa); trocar de aba não recarrega.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, task.generation, canResumeByPhase]);
  function openValidationDialog() {
    if (resumeBusy) return;
    setValidationCommand(task.validationCommand ?? "");
    setResumeDialogError("");
    setValidationDialogOpen(true);
  }
  function openNewSessionDialog() {
    if (resumeBusy) return;
    setResumeDialogError("");
    setNewSessionDialogOpen(true);
  }
  async function runResumePhase(action: ResumePhasePostAction, fromNewSessionDialog = false) {
    const plan = resumePlanForTask;
    if (!plan || resumeInFlight.current || resumeBusy || busy || savingLimits || savingSelection) return;
    const availability = plan.actions.find(item => item.action === action);
    if (availability && !availability.available) {
      const message = availability.reason || "Esta ação não está disponível na prévia atual.";
      if (fromNewSessionDialog) setResumeDialogError(message); else setError(message);
      await refreshResumePlan();
      return;
    }
    resumeInFlight.current = true;
    setResumeBusy(true); setError(""); setNotice(""); setResumeDialogError("");
    try {
      const result = await post<{ ok: true; replayed?: true }>(`/api/tasks/${encodeURIComponent(task.id)}/resume-phase`, {
        action, requestId: crypto.randomUUID(), expectedAttempt: plan.attempt, expectedGeneration: plan.generation,
      });
      if (action === "new_session") setNewSessionDialogOpen(false);
      setNotice(result?.replayed ? "operação já aplicada." : {
        continue: "Retomada solicitada: a tarefa continua de onde parou.",
        verify_only: "Verificação solicitada novamente, sem repetir a execução.",
        validate_only: "Validação solicitada novamente, sem repetir a execução.",
        new_session: "Nova sessão solicitada: uma nova tentativa começa do zero.",
        check_state: "Estado conferido: nenhuma validação foi executada e a sessão não foi tocada.",
      }[action]);
      refresh();
      await refreshResumePlan();
    } catch (e) {
      const message = (e as Error).message;
      if (fromNewSessionDialog) setResumeDialogError(message); else setError(message);
      await refreshResumePlan();
    } finally {
      resumeInFlight.current = false;
      setResumeBusy(false);
    }
  }
  async function saveValidation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const command = validationCommand.trim();
    if (!command || resumeInFlight.current || resumeBusy || busy) return;
    resumeInFlight.current = true;
    setResumeBusy(true); setResumeDialogError(""); setError(""); setNotice("");
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/validation`, { command });
      setValidationDialogOpen(false);
      setNotice("Comando de validação salvo. A prévia de retomada foi recalculada.");
      await refreshResumePlan();
    } catch (e) {
      setResumeDialogError((e as Error).message);
      await refreshResumePlan();
    } finally {
      resumeInFlight.current = false;
      setResumeBusy(false);
    }
  }
  function openRuntimeDialog() {
    if (resumeBusy || !resumePlanForTask) return;
    setRuntimeScope("task");
    setRuntimePaths(runtimeFilesOnly(task.runtimePolicy?.paths));
    setRuntimeCritical(runtimeFilesOnly(task.runtimePolicy?.critical));
    setRuntimePreview(undefined);
    setResumeDialogError("");
    setRuntimeDialogOpen(true);
  }
  async function previewRuntime(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const plan = resumePlanForTask;
    if (!plan || resumeInFlight.current || resumeBusy || busy) return;
    const paths = [...runtimePaths];
    const critical = [...runtimeCritical];
    if (!paths.length && critical.length) {
      setResumeDialogError("Selecione ao menos um arquivo volátil ou deixe as duas listas vazias para desativar o perfil.");
      return;
    }
    resumeInFlight.current = true;
    setResumeBusy(true); setResumeDialogError(""); setError(""); setNotice("");
    try {
      const result = await post<RuntimeResult>(
        `/api/tasks/${encodeURIComponent(task.id)}/runtime-policy`,
        { attempt: plan.attempt, generation: plan.generation, paths, critical, scope: runtimeScope, confirm: false });
      setRuntimePreview({ ...result, scope: runtimeScope, attempt: plan.attempt, generation: plan.generation, paths, critical });
    } catch (e) {
      setRuntimePreview(undefined);
      setResumeDialogError((e as Error).message);
      await refreshResumePlan();
    } finally {
      resumeInFlight.current = false;
      setResumeBusy(false);
    }
  }
  async function applyRuntime() {
    const preview = runtimePreview;
    if (!preview || !(preview.changed || preview.updateDefault) || resumeInFlight.current || resumeBusy || busy) return;
    resumeInFlight.current = true;
    setResumeBusy(true); setResumeDialogError(""); setError(""); setNotice("");
    try {
      const result = await post<RuntimeResult>(
        `/api/tasks/${encodeURIComponent(task.id)}/runtime-policy`,
        { attempt: preview.attempt, generation: preview.generation, paths: preview.paths, critical: preview.critical, scope: preview.scope, previewId: preview.previewId, confirm: true });
      setRuntimeDialogOpen(false);
      setRuntimePreview(undefined);
      setNotice(!result.changed ? "Padrão de novas tarefas atualizado. As provas atuais foram mantidas." : result.policy
        ? "Arquivos de execução aplicados. A prova de validação anterior foi invalidada: valide novamente antes da revisão."
        : "Perfil de arquivos de execução desativado. A prova de validação anterior foi invalidada: valide novamente antes da revisão.");
      refresh();
      await refreshResumePlan();
    } catch (e) {
      setRuntimePreview(undefined);
      setResumeDialogError((e as Error).message);
      await refreshResumePlan();
    } finally {
      resumeInFlight.current = false;
      setResumeBusy(false);
    }
  }
  function renderPlanAction(action: ResumePlanActionName, actionLabel: string, primary = false) {
    const availability = planAction(action);
    const unavailable = !resumePlanForTask || !availability?.available;
    const title = availability?.reason ?? (!resumePlanForTask
      ? resumePlanLoading ? "Carregando a prévia de retomada…" : resumePlanError || "Prévia de retomada ainda não carregada."
      : !availability ? "Ação indisponível nesta prévia." : undefined);
    const onClick = action === "configure_validation" ? openValidationDialog
      : action === "new_session" ? openNewSessionDialog
      : () => void runResumePhase(action);
    return <button type="button" className={`button ${primary ? "primary" : "secondary"}`} disabled={resumeDisabled || unavailable} title={title} onClick={onClick}>{primary && <Play size={14} />}{actionLabel}</button>;
  }
  async function run(path: string) {
    setError("");
    const message = await onAction(path);
    setError(message);
    refresh();
    if (canResumeByPhase) {
      if (!message && (path.endsWith("/cancel") || path.endsWith("/retry"))) setResumePlan(undefined);
      else await refreshResumePlan();
    }
  }
  async function saveSelection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || savingSelection) return;
    const data = new FormData(event.currentTarget);
    const { model, agent, verifierModel, subagents, subagentModels } = readSelection(data);
    setSavingSelection(true); setError(""); setNotice("");
    try {
      await post(`/api/tasks/${task.id}/selection`, {
        ...(model || task.model ? { model: model || null } : {}),
        ...(agent || task.agent ? { agent: agent || null } : {}),
        verifierModel: verifierModel || null, subagents, subagentModels,
        ...(data.has("maxParallelSubagents") ? { maxParallelSubagents: Number(data.get("maxParallelSubagents")) } : {}),
      });
      setEditingSelection(false);
      if (canResumeByPhase) await refreshResumePlan();
      setNotice("Seleção salva. Modelo/agente aplicados à sessão atual quando possível; subagentes e verificador valem a partir do próximo ciclo/etapa. Sessão e consumo preservados.");
    } catch (e) { setError((e as Error).message); } finally { setSavingSelection(false); }
  }
  async function saveLimits(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || savingLimits) return;
    const data = new FormData(event.currentTarget);
    const limits = Object.fromEntries(limitInputs.map(({ key }) => [key, Number(data.get(key))]));
    setSavingLimits(true); setError("");
    try {
      await post(`/api/tasks/${task.id}/limits`, limits);
      setEditingLimits(false);
      if (canResumeByPhase) await refreshResumePlan();
      setNotice("Limites salvos. Sessão e consumo preservados. Se a tarefa já estiver pausada, use a retomada por fase abaixo.");
    } catch (e) { setError((e as Error).message); } finally { setSavingLimits(false); }
  }
  async function loadInstructionFile(file?: File) {
    if (!file) return;
    setInstructionError("");
    if (!/\.(md|markdown)$/i.test(file.name)) {
      setInstructionError("Selecione um arquivo .md ou .markdown."); return;
    }
    setInstructionBusy(true);
    try {
      const text = await file.text();
      if (text.trim().length < 10) throw new Error("As instruções precisam ter pelo menos 10 caracteres.");
      setInstructionText(text); setInstructionFile(file.name);
    } catch (e) { setInstructionError((e as Error).message); } finally { setInstructionBusy(false); }
  }
  async function addInstructions(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || instructionBusy) return;
    setInstructionBusy(true); setInstructionError("");
    try {
      await post(`/api/tasks/${task.id}/instructions`, { text: instructionText, fileName: instructionFile });
      setAddingInstructions(false); setInstructionText(""); setInstructionFile("");
      if (canResumeByPhase) await refreshResumePlan();
      setNotice("Instruções adicionadas à tarefa atual. Serão executadas na mesma sessão quando a etapa atual terminar.");
    } catch (e) { setInstructionError((e as Error).message); } finally { setInstructionBusy(false); }
  }
  async function reply(request: PermissionView, answer: "once" | "reject") {
    setReplying(request.id); setReplyError(undefined); setNotice("");
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/permissions/${encodeURIComponent(request.id)}`, { reply: answer });
      setHandled(current => ({ ...current, [request.id]: answer }));
      setNotice(answer === "once" ? "Permissão aprovada uma vez. A sessão segue assim que o OpenCode registrar a resposta." : "Solicitação rejeitada.");
      refresh(); // relê a sessão agora; o pedido some da lista e a atualização automática continua se houver outros
      if (canResumeByPhase) await refreshResumePlan();
    } catch (e) {
      setReplyError({ id: request.id, message: (e as Error).message });
    } finally { setReplying(undefined); }
  }
  function tabKeys(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setTab(tabs[next].id);
    tabButtons.current[tabs[next].id]?.focus();
  }
  const empty = task.mode === "demo"
    ? { chat: "No modo demo não há conversa: a tarefa é simulada e nenhuma IA é chamada.", changes: "No modo demo nenhum arquivo é alterado." }
    : { chat: task.status === "pending" ? "A conversa aparece quando a sessão começar." : "O OpenCode ainda não registrou mensagens nesta sessão.", changes: task.status === "pending" ? "As alterações aparecem quando o agente editar arquivos." : "O OpenCode ainda não registrou alterações de arquivos nesta sessão." };
  return <Dialog onClose={onClose} busy={busy || savingLimits || savingSelection || instructionBusy || !!replying || resumeBusy || validationDialogOpen || runtimeDialogOpen || newSessionDialogOpen} label={label} className="detail-modal"><div className="modal-heading"><div><div className="heading-meta"><Badge status={task.status} /><span className={`session-tag ${task.mode}`}>{task.mode === "demo" ? "Simulação" : "Sessão real"}</span></div><h2 id={label}>{task.title}</h2><p className="break">{task.workspace}</p></div><button className="icon-button" aria-label="Fechar" disabled={busy || savingLimits || savingSelection || instructionBusy || !!replying || resumeBusy || validationDialogOpen || runtimeDialogOpen || newSessionDialogOpen} onClick={onClose}><X size={20} /></button></div>
    {pending.length > 0 && tab !== "permissions" && <div className="detail-alert" role="alert"><ShieldAlert size={18} /><div><strong>A sessão aguarda {pending.length === 1 ? "uma autorização" : `${pending.length} autorizações`}.</strong><span>{task.autonomy === "supervised" ? "Decida cada pedido para o agente continuar." : "Autonomia total: será aprovado automaticamente no próximo ciclo."}</span></div><button className="button secondary" onClick={() => setTab("permissions")}>Revisar</button></div>}
    <div className="tabs" role="tablist" aria-label="Detalhes da tarefa">{tabs.map((item, index) => <button key={item.id} ref={element => { tabButtons.current[item.id] = element; }} role="tab" type="button" id={`${ids}-tab-${item.id}`} className="tab" aria-selected={tab === item.id} aria-controls={`${ids}-panel-${item.id}`} tabIndex={tab === item.id ? 0 : -1} onClick={() => setTab(item.id)} onKeyDown={event => tabKeys(event, index)}>
      <item.icon size={14} />{item.label}{counts[item.id] > 0 && <b className={`tab-count ${item.id === "permissions" ? "alert" : ""}`}>{counts[item.id]}</b>}</button>)}
      <div className="tab-tools">{automatic && <span><span className="live-dot" />Atualização automática</span>}{updatedAt && <span>Atualizado {time(updatedAt)}</span>}<button className="icon-button" aria-label="Atualizar detalhes da sessão" title="Atualizar" onClick={refresh}><RefreshCw size={14} /></button></div>
    </div>
    {sessionError && session && <div className="notice error" role="alert"><span>A última atualização falhou: {sessionError} Mostrando a leitura anterior.</span><button className="link-button" onClick={refresh}><RefreshCw size={14} />Tentar novamente</button></div>}
    {notice && <div className="notice" role="status">{notice}<button aria-label="Fechar aviso" onClick={() => setNotice("")}><X size={16} /></button></div>}
    <div role="tabpanel" id={`${ids}-panel-result`} aria-labelledby={`${ids}-tab-result`} tabIndex={0} className="detail-body tab-panel" hidden={tab !== "result"}>
      {tab === "result" && <>
      <div className="detail-stats"><span><Clock3 size={16} />{task.maxRuntimeMinutes === 0 ? "Tempo ilimitado" : `${task.maxRuntimeMinutes} min máx.`}</span><span><Gauge size={16} />{number((task.spentTokens ?? 0) + task.tokens)} / {task.maxTokens === 0 ? "sem teto de tokens" : number(task.maxTokens)}</span><span><Wallet size={16} />{money((task.spentCostUsd ?? 0) + task.costUsd)} / {task.maxCostUsd === 0 ? "custo ilimitado" : money(task.maxCostUsd)}</span></div>
      {task.reason && <div className="notice">{task.reason}</div>}
      {canEditLimits && <button className="button secondary" disabled={busy || savingLimits} onClick={() => setEditingLimits(value => !value)}><Settings2 size={15} />Editar limites</button>}
      {canEditLimits && task.mode === "opencode" && <button className="button secondary" disabled={busy || savingSelection} onClick={() => setEditingSelection(value => !value)}><Cpu size={15} />Modelos e agentes</button>}
      {editingSelection && canEditLimits && task.mode === "opencode" && <form onSubmit={saveSelection} aria-label="Editar modelos e agentes">
        <SelectionFields task={task} />
        <button type="submit" className="button primary" disabled={busy || savingSelection}>{savingSelection ? "Salvando…" : "Salvar seleção"}</button>
      </form>}
      {editingLimits && canEditLimits && <form onSubmit={saveLimits} aria-label="Editar limites da tarefa">
        <p className="form-hint">0 = ilimitado. Alterações valem na execução atual; o consumo registrado não é zerado. Tempo é contado desde o início desta janela.</p>
        <div className="form-grid">{limitInputs.map(({ key, label: fieldLabel, max, step }) => <label key={key}>{fieldLabel} (0 = ilimitado)<input name={key} type="number" min={0} max={max} step={step ?? 1} required defaultValue={task[key] ?? task.maxAttempts} disabled={savingLimits} /></label>)}</div>
        <button type="button" className="button secondary" disabled={savingLimits} onClick={e => { const form = e.currentTarget.form!; for (const { key } of limitInputs) (form.elements.namedItem(key) as HTMLInputElement).value = "0"; }}>Zerar todos — ilimitado</button>
        <button type="submit" className="button primary" disabled={busy || savingLimits}>{savingLimits ? "Salvando…" : "Salvar limites"}</button>
      </form>}
      {task.dependsOnTaskId && <p className="form-hint">Etapa encadeada: aguarda conclusão bem-sucedida de <code>{task.dependsOnTaskId}</code>. Cada etapa tem seus próprios limites.</p>}
      {task.status !== "cancelled" && task.mode === "opencode" && <button className="button secondary" disabled={busy || instructionBusy} onClick={() => setAddingInstructions(value => !value)}><Plus size={15} />Adicionar instruções nesta tarefa (.md ou texto)</button>}
      {addingInstructions && task.status !== "cancelled" && <form onSubmit={addInstructions} aria-label="Adicionar instruções à tarefa atual">
        <h3>Novas instruções para “{task.title}”</h3>
        <p className="form-hint">Entram na fila desta tarefa e usam a mesma sessão. Começam após a etapa atual concluir com sucesso. Limites e consumo continuam compartilhados.</p>
        <label>Arquivo de instruções (.md)<input type="file" accept=".md,.markdown,text/markdown" disabled={instructionBusy} onChange={e => { void loadInstructionFile(e.target.files?.[0]); e.target.value = ""; }} /></label>
        {instructionFile && <p className="form-hint">Arquivo: {instructionFile}</p>}
        <label>Próximas instruções<textarea value={instructionText} onChange={e => { setInstructionText(e.target.value); setInstructionError(""); }} required minLength={10} rows={8} disabled={instructionBusy} placeholder="Escreva as próximas instruções ou carregue um .md…" /></label>
        {instructionError && <p role="alert">{instructionError}</p>}
        <button type="submit" className="button primary" disabled={busy || instructionBusy || instructionText.trim().length < 10}>{instructionBusy ? "Salvando…" : "Adicionar à tarefa atual"}</button>
        <button type="button" className="button secondary" disabled={instructionBusy} onClick={() => setAddingInstructions(false)}>Fechar instruções</button>
      </form>}
      {!!task.instructionsQueue?.length && <section aria-label="Fila de instruções desta tarefa"><h3>Instruções adicionais nesta tarefa</h3><ol>{task.instructionsQueue.map((item, index) => <li key={item.id}>
        <details><summary>{index + 1}. {item.fileName || "Instruções em texto"} — {{ pending: "Aguardando", running: "Em execução", completed: "Concluídas", cancelled: "Removidas" }[item.status]}</summary><pre>{item.text}</pre>{item.result && <pre>{item.result}</pre>}</details>
        {item.status === "pending" && <button type="button" className="link-button" disabled={busy} onClick={() => void run(`/api/tasks/${task.id}/instructions/${item.id}/cancel`)}>Remover da fila</button>}
      </li>)}</ol></section>}
      {session?.awaitingForms && <div className="notice" role="status">{task.autonomy === "supervised" ? "O agente aguarda o preenchimento de um formulário no próprio OpenCode." : "Autonomia total: o formulário será respondido automaticamente no próximo ciclo."}</div>}
      <h3>Objetivo autorizado</h3><p className="pre-wrap">{task.objective}</p>
      {!!task.instructionsMarkdown?.trim() && <><h3>Instruções (.md{task.instructionsFileName ? `: ${task.instructionsFileName}` : ""})</h3><pre>{task.instructionsMarkdown}</pre></>}
      {!!task.sessionContext?.trim() && <><h3>Sessão anterior exportada{task.sessionExportTitle ? `: ${task.sessionExportTitle}` : ""}{task.sessionExportFileName ? ` (${task.sessionExportFileName})` : ""}</h3><pre>{task.sessionContext}</pre></>}
      <h3>Checkpoint</h3><div className="checkpoint"><code>{task.sessionId ?? "Aguardando início"}</code><span>Tentativa {task.attempt}/{task.maxAttempts || "∞"} · {task.mode === "demo" ? "Simulação" : "OpenCode"} · {task.autonomy === "supervised" ? "Supervisionada" : "Autonomia total"} · Ciclos {task.cycles ?? 0}/{(task.maxCycles ?? task.maxAttempts) || "∞"}{task.nextAttemptAt && task.nextAttemptAt > Date.now() ? ` · retry automático às ${time(task.nextAttemptAt)}` : ""}</span>{!!(task.model || task.agent) && <span>Orquestrador: {task.model && <>modelo <code>{task.model}</code></>}{task.model && task.agent && " · "}{task.agent && <>agente <code>{task.agent}</code></>}</span>}{!!task.subagents?.length && <span>Subagentes: {task.subagents.map(id => <code key={id}>{id}</code>).reduce<ReactNode[]>((acc, item, index) => index ? [...acc, " · ", item] : [item], [])} · até {task.maxParallelSubagents ?? 3} simultâneos</span>}
        {!!task.subagentModels?.length && <span>Modelos dos subagentes: {task.subagentModels.map(item => `${item.agent}: ${item.model}`).join(" · ")}</span>}
        <span>Verificador: {verifierSummary(task, true)}</span>
      </div>
      <h3>Resultado</h3><pre>{task.result || "O resultado será salvo quando a sessão terminar."}</pre>
      {task.initialResult && <details><summary>Resultado da etapa inicial</summary><pre>{task.initialResult}</pre></details>}
      <h3>Validação</h3><pre>{task.validationCommand ? `$ ${task.validationCommand}\n\n${task.validationOutput || "Ainda não executada."}` : task.autonomy === "supervised" ? "Nenhum comando determinístico configurado." : "Nenhum comando configurado: na autonomia total o teste do projeto é descoberto ao concluir."}</pre>
      </>}
    </div>
    <div role="tabpanel" id={`${ids}-panel-mission`} aria-labelledby={`${ids}-tab-mission`} tabIndex={0} className="tab-panel" hidden={tab !== "mission"}>
      {tab === "mission" && <MissionPanel key={task.id} task={task} load={get} save={async (rules,expectedGeneration)=>{
        await post("/api/tasks/"+encodeURIComponent(task.id)+"/mission",{rules,expectedGeneration,confirm:true});
        await refreshResumePlan();
      }} />}
    </div>
    <div role="tabpanel" id={`${ids}-panel-chat`} aria-labelledby={`${ids}-tab-chat`} tabIndex={0} className="tab-panel" hidden={tab !== "chat"}>{tab === "chat" && <TaskActivity task={task} events={events} session={session} />}{tab === "chat" && (session ? <>
      {session.messagesTruncated && <div className="notice" role="status">Conversa longa: mostrando apenas as mensagens públicas mais recentes.</div>}
      {messages.length
        ? <ol className="conversation">{messages.map(message => <li key={message.id} className={`message ${message.role}`}><div className="message-meta">{message.role === "user" ? <User size={13} /> : <Bot size={13} />}<strong>{message.role === "user" ? "Você" : "Agente"}</strong><time>{time(message.createdAt)}</time></div><p>{message.text || "(mensagem sem texto)"}</p></li>)}</ol>
        : <PanelState icon={<MessageSquare size={26} />} title="Nenhuma mensagem até agora." text={empty.chat} />}
      </> : <SessionState error={sessionError} retry={refresh} />)}</div>
    <div role="tabpanel" id={`${ids}-panel-changes`} aria-labelledby={`${ids}-tab-changes`} tabIndex={0} className="tab-panel" hidden={tab !== "changes"}>{tab === "changes" && (session ? <>
      {session.diffsTruncated && <div className="notice" role="status">Alterações grandes: parte dos diffs foi truncada na exibição para não travar o painel.</div>}
      {session.diffs.length
        ? session.diffs.map((diff, index) => <Diff key={`${diff.file}-${index}`} diff={diff} />)
        : <PanelState icon={<FileDiff size={26} />} title="Nenhuma alteração de arquivo até agora." text={empty.changes} />}
      </> : <SessionState error={sessionError} retry={refresh} />)}</div>
    <div role="tabpanel" id={`${ids}-panel-permissions`} aria-labelledby={`${ids}-tab-permissions`} tabIndex={0} className="tab-panel" hidden={tab !== "permissions"}>{tab === "permissions" && (session ? <>
      {session.awaitingForms && <div className="notice" role="status">{task.autonomy === "supervised" ? "O agente aguarda o preenchimento de um formulário no próprio OpenCode." : "Autonomia total: o formulário será respondido automaticamente no próximo ciclo."}</div>}
      {pending.length ? <><p className="permissions-hint">{task.autonomy === "supervised" ? "Cada pedido é decidido individualmente. Aprovar uma vez libera somente esta solicitação; não há aprovação permanente neste painel." : "Autonomia total: estes pedidos serão aprovados automaticamente (uma vez cada) no próximo ciclo, com registro em eventos. Você ainda pode decidir manualmente agora."}</p>
        <ul className="permissions">{pending.map(request => <li key={request.id} className="permission"><div className="permission-head"><ShieldAlert size={16} /><span>O agente solicita</span><code>{request.action}</code></div>
          {request.resources.length > 0 && <ul className="permission-resources">{request.resources.map((resource, index) => <li key={index}><code>{resource}</code></li>)}</ul>}
          {replyError?.id === request.id && <div className="notice error" role="alert">{replyError.message}</div>}
          <div className="permission-actions"><button className="button primary" disabled={!!replying} onClick={() => void reply(request, "once")}>{replying === request.id ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}{replying === request.id ? "Enviando…" : "Aprovar uma vez"}</button><button className="button danger" disabled={!!replying} onClick={() => void reply(request, "reject")}><X size={14} />Rejeitar</button></div></li>)}</ul></>
        : <PanelState icon={<ShieldCheck size={26} />} title="Nenhuma autorização pendente." text={task.mode === "demo" ? "No modo demo nenhuma permissão é solicitada: a tarefa é simulada." : "Quando o agente pedir permissão para executar uma ação, o pedido aparece aqui e no próprio OpenCode."} />}
    </> : <SessionState error={sessionError} retry={refresh} />)}</div>
    {task.providerWait && <ProviderWait task={task} disabled={busy} suspend={() => void run(`/api/tasks/${task.id}/suspend-wait`)} />}
    {canResumeByPhase && <section className={`notice ${resumePlanForTask?.checkpointStale || resumePlanForTask?.workspaceChanged || resumePlanForTask?.workspaceError || divergence ? "error" : ""}`} aria-label="Retomada por fase" aria-busy={resumePlanLoading || resumeBusy || undefined} style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
      <div style={{ flex: "1 1 280px", minWidth: 0 }}>
        <strong>Retomada por fase</strong>
        {resumePlanForTask ? <>
          <div>{lastResumeReason || "Confira a prévia antes de retomar esta tarefa pausada."}</div>
          <div>Fase salva: {resumePlanForTask.savedPhase ? resumePhaseLabels[resumePlanForTask.savedPhase] : "nenhuma"} · Tentativa {resumePlanForTask.attempt} · Geração {resumePlanForTask.generation}{resumePlanLoading ? " · Atualizando prévia…" : ""}</div>
          {resumePlanForTask.checkpointStale && <div><strong>Atenção:</strong> o checkpoint está desatualizado. Confira a recomendação da prévia antes de continuar.</div>}
          {resumePlanForTask.workspaceChanged && <div><strong>Atenção:</strong> o projeto mudou desde as provas registradas: as provas de revisão estão obsoletas e a recomendação é revalidar/reconciliar antes de concluir.</div>}
          {resumePlanForTask.workspaceError && <div>Não foi possível conferir o projeto agora: {resumePlanForTask.workspaceError}</div>}
          <RuntimePolicySummary policy={task.runtimePolicy} />
          <ComparisonsView comparisons={resumePlanForTask.comparisons} />
          {divergence && <div>
            {divergence.divergedDuring && <div>O projeto mudou durante a validação.</div>}
            {divergence.divergedAfter && <div>O projeto mudou após a validação.</div>}
            {divergence.recurred && <div>Duas coletas bem-sucedidas com a mesma divergência; a repetição deixou de ser a ação principal.</div>}
            {!divergence.historyAvailable && <div>Histórico de arquivos indisponível nesta versão.</div>}
            <button type="button" className="button secondary" aria-expanded={divergenceExpanded} onClick={() => setDivergenceExpanded(expanded => !expanded)}>Ver arquivos alterados</button>
            {divergenceExpanded && <pre style={{ fontFamily: "monospace", whiteSpace: "pre-wrap", wordBreak: "break-word", margin: "8px 0 0" }}>{divergenceDetails.length ? divergenceDetails.map((line, index) => <span key={index}>{line}{"\n"}</span>) : "Sem detalhes de arquivos disponíveis."}</pre>}
          </div>}
        </> : <div>{resumePlanLoading ? "Carregando a prévia de retomada…" : resumePlanError ? `Não foi possível carregar a prévia de retomada: ${resumePlanError}` : "A prévia de retomada ainda não foi carregada."}</div>}
        {hasResumeSession && <div>Retome a mesma sessão com os limites salvos, ou aplique o perfil de mais 8h e 100 ciclos. O consumo é preservado.</div>}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
        {resumePlanForTask ? <>
          {(resumePlanForTask.recommendation === "continue" || resumePlanForTask.recommendation === "repair") && renderPlanAction("continue", "Continuar de onde parou", true)}
          {fullResume && ["verify_only", "validate_only"].includes(resumePlanForTask.recommendation) && renderPlanAction("continue", "Continuar em piloto automático", true)}
          {resumePlanForTask.recommendation === "verify_only" && <ReviewButton primary={!fullResume} action={planAction("verify_only")} busy={resumeDisabled} onClick={() => void runResumePhase("verify_only")} />}
          {resumePlanForTask.recommendation === "validate_only" && renderPlanAction("validate_only", "Repetir somente a validação", !fullResume)}
          {resumePlanForTask.recommendation === "configure_validation" && renderPlanAction("configure_validation", "Configurar validação", true)}
          {resumePlanForTask.recommendation === "new_session" && renderPlanAction("new_session", "Iniciar nova sessão", true)}
          {(resumePlanForTask.recommendation === "reconcile" || resumePlanForTask.recommendation === "none") && <button type="button" className="button secondary" disabled title={continueAction?.reason || lastResumeReason || "Continuar não está disponível nesta prévia."}>Continuar de onde parou</button>}
        </> : <button type="button" className="button primary" disabled title={resumePlanLoading ? "Carregando a prévia de retomada…" : resumePlanError || "Prévia de retomada ainda não carregada."}><Play size={14} />Continuar de onde parou</button>}
        {renderPlanAction("check_state", "Conferir estado")}
        {resumePlanForTask?.recommendation !== "verify_only" && <ReviewButton primary={false} action={planAction("verify_only")} busy={resumeDisabled} onClick={() => void runResumePhase("verify_only")} />}
        {resumePlanForTask?.recommendation !== "validate_only" && renderPlanAction("validate_only", "Repetir somente a validação")}
        {resumePlanForTask?.recommendation !== "configure_validation" && renderPlanAction("configure_validation", "Configurar validação")}
        <button type="button" className="button secondary" disabled={resumeDisabled || !resumePlanForTask} title={!resumePlanForTask ? "Carregue a prévia de retomada para configurar os arquivos de execução." : "Seleciona somente os arquivos de execução permitidos nesta tarefa pausada."} onClick={openRuntimeDialog}>Arquivos de execução</button>
        {resumePlanForTask?.recommendation !== "new_session" && renderPlanAction("new_session", "Iniciar nova sessão")}
        {hasResumeSession && <button type="button" className="button secondary" disabled={resumeDisabled || Boolean(resumePlanForTask && !continueAction?.available)} title={resumePlanForTask && !continueAction?.available ? continueAction?.reason || lastResumeReason || "Retomar sessão indisponível nesta prévia." : "Retoma a mesma sessão pelo fluxo anterior, com os limites salvos."} onClick={() => void run(`/api/tasks/${task.id}/resume`)}><Play size={14} />Retomar sessão</button>}
        <button type="button" className="button secondary" disabled={resumeDisabled || !hasResumeSession} title={!hasResumeSession ? "Sem sessão enviada para retomar por 8h." : "Aplica o perfil de mais 8h e 100 ciclos, preservando o consumo."} onClick={() => void run(`/api/tasks/${task.id}/resume-long`)}>Retomar por 8h</button>
        <button type="button" className="button secondary" disabled={resumeDisabled} onClick={() => void refreshResumePlan()}><RefreshCw size={14} />Atualizar prévia</button>
      </div>
    </section>}
    {error && <div className="notice error" role="alert">{error}<button aria-label="Fechar aviso" onClick={() => setError("")}><X size={16} /></button></div>}
    <div className="modal-footer detail-actions"><a className="button secondary" href={`/api/tasks/${task.id}/report`} download><ArrowDownToLine size={15} />Relatório</a><DebugExport taskId={task.id} /><div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
      {!task.providerWait && ["paused", "failed"].includes(task.status) && <button type="button" className={`button ${canResumeByPhase ? "secondary" : "primary"}`} disabled={busy || savingLimits || resumeBusy || resumePlanLoading || !!task.stopRequested || (task.maxAttempts > 0 && task.attempt >= task.maxAttempts)} title={task.maxAttempts > 0 && task.attempt >= task.maxAttempts ? "Limite de tentativas atingido." : undefined} onClick={() => void run(`/api/tasks/${task.id}/retry`)}><Play size={14} />Nova tentativa</button>}{(isActive(task) || ["pending", "paused"].includes(task.status)) && <button type="button" className="button danger" disabled={busy || savingLimits || resumeBusy || !!task.stopRequested} onClick={() => void run(`/api/tasks/${task.id}/cancel`)}><Square size={13} />{task.stopRequested ? "Interrompendo…" : "Cancelar"}</button>}</div></div>
    {validationDialogOpen && <Dialog onClose={() => { if (!resumeBusy) setValidationDialogOpen(false); }} busy={resumeBusy} label={validationLabel}>
      <div className="modal-heading"><div><span className="eyebrow">RETOMADA POR FASE</span><h2 id={validationLabel}>Configurar validação</h2><p>Defina o comando determinístico usado para provar a conclusão desta tarefa pausada.</p></div><button type="button" className="icon-button" aria-label="Fechar" disabled={resumeBusy} onClick={() => setValidationDialogOpen(false)}><X size={20} /></button></div>
      <form onSubmit={saveValidation}>
        <label>Comando de validação<textarea rows={7} data-autofocus value={validationCommand} onChange={event => { setValidationCommand(event.target.value); setResumeDialogError(""); }} placeholder="Ex.: npm test" maxLength={2000} disabled={resumeBusy} /><small>Para vários comandos, escreva @checks-v1 na primeira linha e um comando autorizado por linha, até 10. A sequência para no primeiro erro.</small></label>
        <p className="form-hint">Alterar o comando invalida as provas de validação antigas: elas não serão reaproveitadas para concluir a tarefa. Esta mudança exige autorização explícita do operador — ao salvar, você autoriza o novo comando e a prévia de retomada será recalculada.</p>
        {resumeDialogError && <div className="notice error" role="alert">{resumeDialogError}</div>}
        <div className="modal-footer"><button type="button" className="button secondary" disabled={resumeBusy} onClick={() => setValidationDialogOpen(false)}>Voltar</button><button className="button primary" disabled={resumeBusy || !validationCommand.trim()}>{resumeBusy ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}{resumeBusy ? "Salvando…" : "Salvar validação"}</button></div>
      </form>
    </Dialog>}
    {runtimeDialogOpen && <Dialog onClose={() => { if (!resumeBusy) setRuntimeDialogOpen(false); }} busy={resumeBusy} label={runtimeLabel}>
      <div className="modal-heading"><div><span className="eyebrow">SOMENTE MODO CLÁSSICO</span><h2 id={runtimeLabel}>Arquivos de execução</h2><p className="break">Projeto: {task.workspace}</p><RuntimePolicySummary policy={task.runtimePolicy} /></div><button type="button" className="icon-button" aria-label="Fechar" disabled={resumeBusy} onClick={() => setRuntimeDialogOpen(false)}><X size={20} /></button></div>
      <form onSubmit={previewRuntime}>
        <ProjectRuntimeFields paths={runtimePaths} scope={runtimeScope} disabled={resumeBusy}
          onScope={value => { setRuntimeScope(value); setRuntimePreview(undefined); }}
          onAdd={name => { setRuntimePaths([...runtimePaths, name]); setRuntimePreview(undefined); setResumeDialogError(""); }} />
        <RuntimePolicyFields paths={runtimePaths} critical={runtimeCritical} disabled={resumeBusy} onChange={(paths, critical) => { setRuntimePaths(paths); setRuntimeCritical(critical); setRuntimePreview(undefined); setResumeDialogError(""); }} />
        {runtimePreview?.updateDefault && <div className="notice" style={{display: "grid"}}>
          <div>Padrão anterior para novas tarefas</div><RuntimePolicySummary policy={runtimePreview.previousDefault} />
          <strong>{runtimePreview.scope === "remember" && runtimePreview.policy
            ? "A seleção substituirá o padrão para novas tarefas neste projeto." : "O padrão para novas tarefas será removido."}</strong>
        </div>}
        {runtimePreview && <RuntimePreviewSummary policy={runtimePreview.policy} changed={runtimePreview.changed} />}
        {resumeDialogError && <div className="notice error" role="alert">{resumeDialogError}</div>}
        <div className="modal-footer" style={{flexWrap: "wrap"}}><button type="button" className="button secondary" disabled={resumeBusy} onClick={() => setRuntimeDialogOpen(false)}>Voltar</button><button className="button secondary" disabled={resumeBusy || !resumePlanForTask}>{resumeBusy ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}{resumeBusy ? "Conferindo…" : "Conferir prévia"}</button><button type="button" className="button primary" disabled={resumeBusy || !(runtimePreview?.changed || runtimePreview?.updateDefault)} onClick={() => void applyRuntime()}>{resumeBusy ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}{resumeBusy ? "Aplicando…" : "Aplicar arquivos de execução"}</button></div>
      </form>
    </Dialog>}
    {newSessionDialogOpen && <Dialog onClose={() => { if (!resumeBusy) setNewSessionDialogOpen(false); }} busy={resumeBusy} label={newSessionLabel}>
      <div className="modal-heading"><div><span className="eyebrow">RETOMADA POR FASE</span><h2 id={newSessionLabel}>Iniciar nova sessão?</h2><p>Confirme o impacto antes de abandonar a continuação da sessão atual.</p></div><button type="button" className="icon-button" aria-label="Fechar" disabled={resumeBusy} onClick={() => setNewSessionDialogOpen(false)}><X size={20} /></button></div>
      <form onSubmit={event => { event.preventDefault(); void runResumePhase("new_session", true); }}>
        <p className="form-hint">A sessão atual será arquivada e uma nova tentativa começará do zero, com o objetivo original da tarefa.</p>
        <p className="form-hint">O consumo anterior permanece no histórico. A tarefa atual não continua de onde parou: o trabalho da sessão arquivada não será retomado automaticamente.</p>
        {resumeDialogError && <div className="notice error" role="alert">{resumeDialogError}</div>}
        <div className="modal-footer"><button type="button" data-autofocus className="button secondary" disabled={resumeBusy} onClick={() => setNewSessionDialogOpen(false)}>Voltar</button><button className="button danger" disabled={resumeBusy || !resumePlanForTask}>{resumeBusy ? <LoaderCircle size={16} className="spin" /> : <Play size={16} />}{resumeBusy ? "Iniciando…" : "Iniciar nova sessão"}</button></div>
      </form>
    </Dialog>}
  </Dialog>;
}
