import { MUSE_RUNTIME_FILES, type RuntimePolicy } from "../shared/types";
import { useState } from "react";
import { MAX_RUNTIME_NAMES, runtimeName, type ProfileScope } from "../shared/runtime-names";
import { Play } from "lucide-react";

export function ReviewButton({ action, primary, busy, onClick }: {
  action?: { available: boolean; reason?: string }; primary: boolean; busy: boolean; onClick: () => void;
}) {
  return <button type="button" className={`button ${primary ? "primary" : "secondary"}`}
    disabled={busy || !action?.available} title={action?.reason} onClick={onClick}>
    {primary && <Play size={14} />}Repetir somente a verificação
  </button>;
}

/** Defaults shown before adding explicit project entries. */
export const RUNTIME_FILES = MUSE_RUNTIME_FILES;
export type RuntimeFile = string;

export const runtimeFilesOnly = (values: readonly string[] | undefined): RuntimeFile[] =>
  (values ?? []).filter(runtimeName);

export function omitRuntimeFileNames(text: string): string {
  let result = text;
  for (const name of RUNTIME_FILES) {
    result = result.replace(new RegExp(name.replace(/[.]/g, "\\."), "gi"), "[arquivo sensível omitido]");
  }
  return result;
}

export function RuntimePolicySummary({ policy }: { policy?: RuntimePolicy | null }) {
  if (!policy) return <div>Arquivos de execução: nenhum perfil ativo.</div>;
  const tolerated = runtimeFilesOnly(policy.paths).filter(path => !policy.critical.includes(path));
  return <div>
    Arquivos de execução: {policy.profile === "project" ? "Projeto" : "Muse Gateway"} v{policy.version}. Tolerados: {tolerated.join(", ") || "nenhum"}.{" "}
    Críticos: {runtimeFilesOnly(policy.critical).join(", ") || "nenhum"}.
  </div>;
}

/** Comparisons aparecem sempre que existirem, mesmo sem divergência. */
export function ComparisonsView({ comparisons }: { comparisons?: readonly string[] }) {
  if (!comparisons?.length) return null;
  return <div aria-label="Comparações de validação">
    <strong>Comparações</strong>
    <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
      {comparisons.map((line, index) => <li key={index}>{omitRuntimeFileNames(line)}</li>)}
    </ul>
  </div>;
}

export function RuntimePolicyFields({ paths, critical, disabled, onChange }: {
  paths: readonly RuntimeFile[];
  critical: readonly RuntimeFile[];
  disabled?: boolean;
  onChange: (paths: RuntimeFile[], critical: RuntimeFile[]) => void;
}) {
  const files = [...new Set<string>([...RUNTIME_FILES, ...paths, ...critical])];
  const toggle = (group: "paths" | "critical", file: RuntimeFile, checked: boolean) => {
    const next = (values: readonly RuntimeFile[]) => files.filter(item =>
      item === file ? checked : values.includes(item));
    onChange(group === "paths" ? next(paths) : [...paths], group === "critical" ? next(critical) : [...critical]);
  };
  const group = (name: "paths" | "critical", label: string, hint: string, values: readonly RuntimeFile[]) =>
    <fieldset disabled={disabled} style={{ border: 0, margin: "0 0 14px", padding: 0 }}>
      <legend style={{ fontWeight: 600, marginBottom: 4 }}>{label}</legend>
      <p className="form-hint">{hint}</p>
      {files.map(file => <label key={file} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
        <input type="checkbox" style={{ width: "auto", margin: 0 }} checked={values.includes(file)}
          onChange={event => toggle(name, file, event.target.checked)} />
        <code style={{ overflowWrap: "anywhere" }}>{file}</code>
      </label>)}
    </fieldset>;
  return <>
    {group("paths", "Arquivos voláteis", "Tolere apenas mudanças de conteúdo em arquivos locais não rastreados na raiz. Criação, remoção ou mudança de tipo bloqueiam a revisão.", paths)}
    {group("critical", "Arquivos críticos", "Crítico prevalece sobre volátil: o arquivo volta a ser inventariado normalmente e nunca é tolerado.", critical)}
    <p className="form-hint">Deixe as duas listas vazias para desativar o perfil. Mudar a regra desta tarefa exige uma nova validação.</p>
  </>;
}

export function RuntimePreviewSummary({ policy, changed }: { policy: RuntimePolicy | null; changed: boolean }) {
  if (!changed) return <div className="notice" role="status">Prévia conferida: nenhuma alteração em relação ao perfil atual.</div>;
  return <div className="notice" role="status">
    <div>{policy ? <RuntimePolicySummary policy={policy} /> : "O perfil será desativado. "}
      Ao confirmar, a prova atual será invalidada. Valide uma vez antes de revisar.</div>
  </div>;
}

export function ProjectRuntimeFields({ paths, scope, disabled, onAdd, onScope }: {
  paths: string[]; scope: ProfileScope; disabled: boolean;
  onAdd: (name: string) => void; onScope: (value: ProfileScope) => void;
}) {
  const [name, setName] = useState("");
  const allowed = runtimeName(name) && !paths.includes(name) && paths.length < MAX_RUNTIME_NAMES;
  const add = () => { if (allowed && !disabled) { onAdd(name); setName(""); } };
  return <fieldset disabled={disabled} style={{ border: 0, padding: 0, marginBottom: 16 }}>
    <legend style={{ fontWeight: 600 }}>Adicionar arquivo da raiz</legend>
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      <input aria-label="Nome exato do arquivo" placeholder="turns_journal.jsonl" value={name}
        style={{ flex: "1 1 220px", minWidth: 0 }} maxLength={96} autoCapitalize="none" spellCheck={false}
        onChange={e => setName(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
      <button type="button" className="button secondary" disabled={!allowed} onClick={add}>Adicionar</button>
    </div>
    <p className="form-hint" role="status">{paths.length >= MAX_RUNTIME_NAMES ? "Limite de 32 arquivos atingido."
      : paths.includes(name) ? "Este arquivo já está na lista."
      : "Use letras minúsculas sem acentos, números, hífen ou sublinhado e extensão .log, .jsonl ou .ndjson. Aceita final .old. Adicione e confira a prévia."}</p>
    <label>Salvar regras para
      <select value={scope} onChange={e => onScope(e.target.value as ProfileScope)}>
        <option value="task">Somente esta tarefa</option>
        <option value="remember">Esta tarefa e novas tarefas do projeto</option>
        <option value="forget">Esta tarefa e apagar o padrão do projeto</option>
      </select>
    </label>
    <p className="form-hint">As outras tarefas já criadas mantêm as regras atuais.
      Para remover um nome da seleção, desmarque-o nas duas listas.</p>
  </fieldset>;
}
