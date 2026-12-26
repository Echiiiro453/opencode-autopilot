import { MUSE_RUNTIME_FILES, type RuntimePolicy } from "../shared/types";
import { Play } from "lucide-react";

export function ReviewButton({ action, primary, busy, onClick }: {
  action?: { available: boolean; reason?: string }; primary: boolean; busy: boolean; onClick: () => void;
}) {
  return <button type="button" className={`button ${primary ? "primary" : "secondary"}`}
    disabled={busy || !action?.available} title={action?.reason} onClick={onClick}>
    {primary && <Play size={14} />}Repetir somente a verificação
  </button>;
}

/** Únicos arquivos configuráveis: literais na raiz, sem campo livre nem diretórios. */
export const RUNTIME_FILES = MUSE_RUNTIME_FILES;
export type RuntimeFile = typeof RUNTIME_FILES[number];

export const runtimeFilesOnly = (values: readonly string[] | undefined): RuntimeFile[] =>
  RUNTIME_FILES.filter(file => values?.includes(file));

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
    Arquivos de execução: Muse Gateway v{policy.version}. Tolerados: {tolerated.join(", ") || "nenhum"}.{" "}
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
  const toggle = (group: "paths" | "critical", file: RuntimeFile, checked: boolean) => {
    const next = (values: readonly RuntimeFile[]) => RUNTIME_FILES.filter(item =>
      item === file ? checked : values.includes(item));
    onChange(group === "paths" ? next(paths) : [...paths], group === "critical" ? next(critical) : [...critical]);
  };
  const group = (name: "paths" | "critical", label: string, hint: string, values: readonly RuntimeFile[]) =>
    <fieldset disabled={disabled} style={{ border: 0, margin: "0 0 14px", padding: 0 }}>
      <legend style={{ fontWeight: 600, marginBottom: 4 }}>{label}</legend>
      <p className="form-hint">{hint}</p>
      {RUNTIME_FILES.map(file => <label key={file} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
        <input type="checkbox" checked={values.includes(file)}
          onChange={event => toggle(name, file, event.target.checked)} />
        <code>{file}</code>
      </label>)}
    </fieldset>;
  return <>
    {group("paths", "Muse Gateway · arquivos de execução", "Tolere apenas mudanças de conteúdo em arquivos locais não rastreados na raiz. Criação, remoção ou mudança de tipo bloqueiam a revisão.", paths)}
    {group("critical", "Arquivos críticos", "Crítico prevalece sobre volátil: o arquivo volta a ser inventariado normalmente e nunca é tolerado.", critical)}
    <p className="form-hint">Deixe as duas listas vazias para desativar o perfil. Aplicar uma mudança invalida a prova de validação anterior.</p>
  </>;
}

export function RuntimePreviewSummary({ policy, changed }: { policy: RuntimePolicy | null; changed: boolean }) {
  if (!changed) return <div className="notice" role="status">Prévia conferida: nenhuma alteração em relação ao perfil atual.</div>;
  return <div className="notice" role="status">
    <div>{policy ? <RuntimePolicySummary policy={policy} /> : "O perfil será desativado. "}
      Ao confirmar, a prova atual será invalidada. Valide uma vez antes de revisar.</div>
  </div>;
}
