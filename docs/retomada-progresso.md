# Retomada por fase — quadro de progresso

Missão: `Autopilot-Retomada-por-Fase.md` (referência `62cfb47`, marcador `FIM-RETOMADA-62CFB47-R1`).

## Baseline registrado (2026-12-24)

- `git rev-parse HEAD` → `62cfb4702c7d479292ba146e1dacf94c67ac168a`
- `git status --short` → limpo
- Node v26.13.1, npm 11.20.0
- `npm.cmd run check` → OK (tsc --noEmit, exit 0)
- `npm.cmd test` → 252/252, 0 falhas

## Etapas

| Etapa | Estado | Último teste executado | Próxima ação | Impedimentos |
|---|---|---|---|---|
| Baseline | concluída | `npm.cmd test` 252/252 | Mapear scheduler/store/UI | — |
| Mapeamento | concluída | Leitura integral de scheduler/store/types + greps em verifier/supervised-files/telegram/UI | Implementar Fase A | — |
| Fase A (checkpoint persistente) | concluída | `npm.cmd run check` OK | — | — |
| Fase B (planResume) | concluída | `server/resume-plan.ts` criado; check OK | — | — |
| Fase C (rotas resume-plan/resume-phase) | concluída | Rotas em `server/app.ts`; check OK; suíte 252/252 | — | — |
| Fase D (causas de pausa) | concluída | pauseCode em todos os caminhos de pausa; diagnóstico `workspace_changed` vs `workspace_read_error`; `configureValidation` | — | — |
| Fase E (interface/Telegram) | concluída (Muse) | `npm.cmd run check` OK; build Vite em outDir temporário OK | — | Sem teste E2E de UI |
| Fase F (regressões R01–R28) | concluída | Suíte completa **269/269** (252 baseline + 17 novos); subconjunto R* 17/17 | — | Limitações declaradas em `docs/retomada-resultado.md` |
| Verificação final | concluída | `git diff --check` OK; check OK; suíte 269/269; build Vite em outDir temporário OK | — | — |

## Decisões registradas (implementação)

- Checkpoint versionado `ResumeCheckpoint` em `shared/types.ts` + `taskRecordSchema` em `server/store.ts` (defaults seguros: `generation: 0`, `resume: null`).
- `generation` monotônico em toda escrita persistida (`Store.update`) para prévias com 409.
- Seletor determinístico em `server/resume-plan.ts` (`planResume`, `buildCheckpoint`, `hashText`), compartilhado por prévia HTTP, ações e recuperação automática.
- Rotas `GET /api/tasks/:id/resume-plan`, `POST /api/tasks/:id/resume-phase` (idempotência por `requestId`, 409 para prévia vencida), `POST /api/tasks/:id/validation` (D3).
- `start()` em `verifying` preserva o verificador, escreve checkpoint e mantém `recoverable` na autonomia total; recuperação automática por fase repete só validação/revisão, nunca `prepareRetry` nessas fases.
- Veto em revisão retomada explicitamente ("somente verificação") pausa com `verifier_rejected_manual` e não edita automaticamente; reparo vira ação explícita.
- Prova de validação válida exige hash da saída + comando igual + resumo `ok` quando presente.
- Reserva síncrona (`validations`) no início de `resumeVerification` contra clique duplo/duas abas (R10).
- Telegram: causas novas `review` ("revisão retomada · executor preservado") e `validation`.

## Regras da missão em vigor

- Sem push, deploy, reset, limpeza geral ou reinício do processo que conduz a missão.
- Build somente com outDir temporário (não escrever sobre o painel em uso).
- Não executar smokes reais; adaptador OpenCode falso, SQLite temporário, Telegram simulado.
- Não editar `muse-gateway/`.
- Resultado em `docs/retomada-resultado.md` com tabela R01–R28.
