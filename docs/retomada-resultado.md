# Retomada por fase — resultado (2026-12-24)

Missão: `Autopilot-Retomada-por-Fase.md` (referência `62cfb47`, marcador `FIM-RETOMADA-62CFB47-R1`).
Base: HEAD `62cfb4702c7d479292ba146e1dacf94c67ac168a` (branch `codex/dupla-revisao`), alterações não commitadas, sem push/deploy/reinício.

## Resumo

- Checkpoint versionado por fase (`Task.resume` + `Task.generation`) em `shared/types.ts` e `server/store.ts`, com migração segura para bancos antigos (`resume: null`, `generation: 0`) e incremento monotônico de `generation` a cada escrita persistida.
- Seletor determinístico compartilhado em `server/resume-plan.ts` (`planResume`, `buildCheckpoint`, `hashText`): mesma decisão para prévia HTTP, ações do operador e recuperação automática no boot/tick.
- Rotas `GET /api/tasks/:id/resume-plan`, `POST /api/tasks/:id/resume-phase` (`continue`/`verify_only`/`validate_only`/`new_session`, `requestId` idempotente, `expectedAttempt`/`expectedGeneration`, 409 para prévia vencida) e `POST /api/tasks/:id/validation` (configuração de comando com autorização explícita).
- Pausas clássicas gravam checkpoint com `pauseCode` estável (`limit`, `user_pause`, `delivery_unconfirmed`, `verifier_invalid_reviews`, `verifier_transport`, `workspace_changed`, `workspace_read_error`, `verifier_rejected_manual`, `validation_ok`, `validation_failed`, `validation_configured`, `service_restart`, `confirmation_pending`, …).
- `start()` não apaga mais o verificador: reinício em `verifying` preserva resultado, provas e contadores; recuperação automática por fase repete somente o comando autorizado ou somente a revisão, nunca `prepareRetry` em fase final e nunca nova sessão de implementação por incerteza.
- Divergência no projeto: `workspace_changed` (delta sanitizado, até 10 caminhos por classe) distinto de `workspace_read_error`; nenhuma aprovação com prova de revisão obsoleta.
- Veto em "somente verificação" pausa com `verifier_rejected_manual` e deixa o reparo como ação explícita; "somente validação" roda o comando autorizado uma vez e devolve o controle, sem reparo automático.
- UI (Fase E, apenas `src/App.tsx`): bloco "Retomada por fase" visível nas quatro abas, ação primária por recomendação, secundárias com motivo, diálogos de configuração de validação e nova sessão, `requestId` por clique com trava síncrona, prévia recarregável.
- Telegram: causas `review` ("Revisão retomada · executor preservado") e `validation` ("Validação retomada"), uma vez por transição confirmada pelo banco, sem objetivo/código/caminhos privados.

## Verificação executada

| Verificação | Resultado |
|---|---|
| `npm.cmd run check` (tsc --noEmit) | OK (exit 0) após cada fase |
| `npm.cmd test` (suíte completa) | **269/269**, 0 falhas/cancelados/ignorados/pendentes (baseline 252 + 17 novos) |
| Subconjunto R01–R28 (`--test-name-pattern R[0-9]`) | 17/17, 0 falhas, ~4 s |
| `git diff --check` | OK |
| Build Vite (outDir temporário) | OK (ver seção "Verificação final" abaixo) |

## Matriz R01–R28

| ID | Situação | Cobertura | Evidência |
|---|---|---|---|
| R01 | Tentativa com entrega terminal, validação válida, três pareceres inválidos; retomada manual | Automatizada | `tests/autonomy.test.ts` "R01/R8: pausa do revisor mantém executor e reutiliza validação válida" — 1 revisor novo (somente leitura), 0 continuações do executor, tentativa/ciclos/resultado/validação inalterados |
| R02 | Tarefa antiga sem comando de validação, teste exigido | Automatizada | "R02/R03" — plano expõe `configure_validation`, mantém `verify_only` indisponível e não aprova pelo texto do executor |
| R03 | Configuração de validação adicionada após a pausa | Automatizada | "R02/R03" — um teste autorizado, 0 prompts ao executor, 0 sessões novas; revisão usa a prova nova e conclui |
| R04 | Trabalho incompleto com sessão disponível | Automatizada | "R04" — uma continuação na sessão original, tentativa inalterada, nenhuma sessão nova |
| R05 | Sessão ausente / envio não confirmado | Automatizada | "R05" — 409 com diagnóstico, opção `new_session` disponível, nenhuma sessão silenciosa |
| R06 | Nova sessão escolhida e confirmada | Automatizada | "R06" — tentativa incrementada uma vez, ID novo, tentativa anterior arquivada em `attempts`, prévia vencida recusada |
| R07 | Reinício no meio da verificação (SQLite em disco) | Automatizada | "restart verifying preserva verificador e provas e repete somente a revisão" — executor preserva ID e sessão, 0 continuações, revisor novo com ID diferente, orçamento de revisão preservado |
| R08 | Reinício com validação em curso | Automatizada | "R08: reinício com validação em curso executa no máximo um comando autorizado" — 0 comandos no boot, 1 após recuperação, nunca dois concorrentes |
| R09 | Queda entre preparar, enviar e confirmar prompt | Parcial | Idempotência por `requestId` automatizada ("R09/R10"); queda ambígua coberta por "R05" e "cancelamento durante retomada impede envio e ticks não abrem outra sessão"; reconciliação de `dispatch` incerto continua parcial (limitação declarada) |
| R10 | Clique duplo, duas abas, tick concorrente, prévia vencida | Automatizada | "R09/R10" (replay idempotente, corrida → uma única revisão) e "R10: prévia vencida é recusada sem alterar o estado"; reserva síncrona de validação no código |
| R11 | Cancelamento durante revisão / resposta atrasada | Parcial | Cancelamento durante retomada automatizado (autonomy.test.ts, linha ~312) e cancelamento concorrente (~100); resposta tardia de revisor após cancelamento não tem teste dedicado no clássico (descarte de votos tardios existe no supervisionado, E06) |
| R12 | Somente validação, comando falha | Automatizada | "R12" — saída preservada, tarefa continua pausada (`validation_failed`), 0 reparos/verificadores/executores novos, revisão com prova falha bloqueada |
| R13 | Somente revisão, parecer válido rejeita | Automatizada | "R13" — veto e lacunas salvos (`verifier_rejected_manual`), 0 edições automáticas; reparo só via "Continuar" explícito, direcionado à mesma sessão |
| R14 | Arquivo de código muda durante a revisão | Automatizada | "R14" — voto descartado, `workspace_changed` com diagnóstico, `verify_only` indisponível, 409 na tentativa |
| R15 | Alteração exclusivamente operacional | Não automatizada | Limitação declarada: sem classe específica de mudança operacional; qualquer divergência de hash vira `workspace_changed` (conservador, fail-closed) |
| R16 | Arquivo some / permissão falha no inventário | Automatizada | "R16" — `workspace_read_error` distinto de `workspace_changed`, `workspaceChanged: null`, 409, nenhuma sessão criada |
| R17 | Saída vazia, JSON inválido, campo ausente, citação errada, página ausente | Parcial | Verificador mantém motivos específicos e limite de tentativas ("verificador ignora resultado cumulativo, tenta três sessões e pausa sem veredito válido"); motivos finos por campo/citação ainda genéricos (limitação declarada) |
| R18 | Erro explícito de limite do provedor | Não automatizada | Limitação declarada: sem classe específica "limite explícito do provedor"; cai em `verifier_transport` com contagem separada de transporte |
| R19 | Sem ciclos de executor, revisão com orçamento próprio | Automatizada | "R19" — revisão conclui com ciclos esgotados; retomada de execução continua bloqueada por ciclo |
| R20 | Custo/tokens insuficientes, fila pausada | Automatizada | "R20" (fila pausada → 409 sem chamadas) + teste existente "retomada recusa custo esgotado, fila pausada e sessão ausente" |
| R21 | Instrução futura em fila e dependência entre tarefas | Automatizada (existente) | "instruções adicionais executam em ordem", "fila de instruções e prompt preparado sobrevivem a restart", "novas instruções aguardam validação bem-sucedida", "etapa aguarda falha, pausa, cancelamento ou validação da anterior" |
| R22 | Troca de verificador após a pausa | Automatizada | "R22" — modelo novo na sessão de revisão, prova atual, executor intacto, 0 continuações |
| R23 | Reabrir banco antigo sem campos novos | Automatizada | "R23" — migração sem inventar prova (`resume: null`), revisor/resultado preservados, boot reconstrói checkpoint com orçamento |
| R24 | Painel em quatro abas, recarga, celular, Telegram indisponível | Parcial (manual) | Fase E verificada por `check` + build temporário; sem E2E de interface automatizado. Telegram é best-effort (falha não trava a tarefa) sem teste dedicado novo |
| R25 | Regressão entre clássico, demo, supervisionado e Por etapas | Automatizada | Suíte completa 269/269 (autonomy, supervised, etapas-e01…e07, scheduler, store-app, api, regressions) |
| R26 | Uso acumulado consultado várias vezes | Parcial | Preservação de consumo em retomada/restart automatizada ("retomar por 8h preserva sessão, consumo", "fila de instruções … sobrevivem a restart"); contagem única por incremento depende do adaptador OpenCode real (limitação declarada) |
| R27 | Marcador citado no Markdown ou resposta antiga | Parcial | "E01: autonomia total não conclui só com relato em prosa sem validação" + `completionSignal` testado (marcador só vale na última linha do resultado do turno); citação alheia ao turno não tem teste dedicado (fail-closed pela exigência estrita do sinal) |
| R28 | Pausa manual seguida de reinício | Automatizada | "R28" — pausa manual não vira recuperação automática; após restart nada é reativado (0 sessões novas, 0 continuações), sessão preservada para decisão |

## Limitações declaradas

1. **Idempotência de `resume-phase` só em memória:** o mapa `resumeOps` (requestId + hash do corpo, expiração de 1 h) não sobrevive a reinício do serviço. O replay após restart não é reconhecido como repetição (a prévia vencida e os guards de fase continuam protegendo contra efeito duplo).
2. **R15 (mudança operacional):** sem classificação dedicada; divergência de hash sempre vira `workspace_changed` com reconciliação obrigatória — conservador por desenho.
3. **R18 (limite do provedor):** sem classe específica; erro de provedor é contabilizado como transporte, com o mesmo limite e fail-closed.
4. **R17 (motivos finos):** classificação por caso (vazio, JSON, campo, citação, página) existe no verificador, mas o `reason` exposto não discrimina campo a campo.
5. **R24:** interface verificada por compilação e build, não por teste E2E automatizado; cenários de celular/recarga exigem ensaio manual.
6. **R09 (dispatch incerto):** reconciliação parcial via `dispatch`/`reconcile`; queda entre preparar e enviar sem confirmação continua exigindo decisão do operador quando a sessão não pode ser confirmada.
7. **R26:** dedução de uso acumulado depende do comportamento do OpenCode real; testes usam adaptador falso.
8. **Troca ao vivo com IA real:** seleção de modelo/agente/verificador em sessão viva testada apenas com adaptadores falsos.

## Cenário-guia: tarefa antiga pausada na revisão final

Para uma tarefa clássica que pausou durante a verificação (ex.: três pareceres inválidos ou reinício do serviço) e ficou sem checkpoint:

1. Abra o detalhe da tarefa — o painel busca `GET /api/tasks/:id/resume-plan`. Registro sem os campos novos reabre com `resume: null` e o boot reconstrói o checkpoint a partir do estado real (`verification/service_restart`), sem inventar prova.
2. A prévia mostra a fase salva, o motivo legível e as ações: **Continuar de onde parou** (ação primária), **Repetir somente a verificação**, **Repetir somente a validação**, **Configurar validação**, **Retomar por 8h**, **Iniciar nova sessão** e **Cancelar**.
3. Com prova de validação válida (mesma saída + mesmo comando + resumo ok), a recomendação é `verify_only`: repetir a revisão cria somente o revisor, sem tocar no executor — tentativa, ciclos, resultado e consumo permanecem.
4. Sem comando de validação ou com comando alterado, a recomendação é `validate_only`/`configure_validation`: configure e autorize explicitamente o comando; a validação roda uma vez e devolve o controle.
5. Ação tomada com a prévia vencida responde 409 ("desatualizada") — clique em **Atualizar prévia** e reenvie; o mesmo `requestId` reenviado devolve "operação já aplicada".
6. Após aprovação do revisor, a tarefa conclui normalmente (marcador `AUTOPILOT_DONE` sozinho na última linha). Telegram anuncia "Revisão retomada · executor preservado" / "Validação retomada" sem conteúdo privado.

## Como atualizar este documento

Ao corrigir uma limitação, mova a linha correspondente de "Parcial"/"Não automatizada" para "Automatizada" com o nome do teste novo em `Evidência`, mantendo a tabela ordenada por ID. Registre contagens novas da suíte em "Verificação executada" com data. Limitações removidas só saem da lista quando cobertas por teste ou decisão documentada.

## Voltar

- Progresso passo a passo: `docs/retomada-progresso.md`.
- Especificação: `C:\Users\andrey\Downloads\Autopilot-Retomada-por-Fase.md`.
- Rotas e ações no README: seção "Retomada por fase (tarefa clássica pausada)".
