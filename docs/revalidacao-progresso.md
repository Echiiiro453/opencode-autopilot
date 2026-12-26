# V234 — Interromper o ciclo de revalidação sem perder a tentativa (progresso)

Worktree: `v234-revalidacao` sobre `5849a13`. Sem commit, push, deploy ou
contato com o servidor real (4310) / banco de produção. Somente harness de
teste (adaptador falso + SQLite temporário/memória).

## Baseline (antes de qualquer mudança de comportamento)

Bloco V234-1..5 acrescentado ao fim de `tests/autonomy.test.ts` e executado
com `npx.cmd tsx --test --test-name-pattern "V234-" tests\autonomy.test.ts`:

- V234-1 **falhou**: a razão era "Validação concluída (só validação). Próxima
  ação sugerida: repetir somente a revisão…", sem nomear `gateway.log`.
- V234-2 passou (validação estável libera a revisão).
- V234-3 **falhou**: após duas divergências idênticas a recomendação seguia
  `validate_only` (ciclo infinito sem diagnóstico).
- V234-4 passou (falha não promove prova nem dispara reparo).
- V234-5 passou (configurar + validar limpo + revisar preserva tentativa/sessão).

Resultado do baseline: **3 pass / 2 fail**, exatamente o esperado.

## Etapas

- [x] Contrato de tipos (`shared/types.ts`): `ValidationDeltaSummary`,
  `ValidationExecution`, `RevalidationRecurrence`, campos opcionais em `Task`;
  schema em `server/store.ts` (registros antigos reabrem sem os campos).
- [x] Índice B privado (`validation_baselines`, retenção das 2 execuções mais
  recentes por tarefa, leitura corrompida = ausente).
- [x] Etapa A — medir (`server/scheduler.ts` `beginValidation`): inventário A
  antes e B depois do comando, delta estruturado (máx. 10 nomes/categoria,
  `redact()`, caminhos sensíveis nunca nomeados), `lastValidation` + índice B
  na mesma transação da saída/status/checkpoint; divergência nunca substitui
  a prova por B; recorrência por chave tentativa+entrega+comando+caminhos,
  decidida na 2ª coleta idêntica; validação estável encerra a recorrência;
  manual divergente pausa em `reconciliation`/`validation_diverged` com a
  razão nomeando os arquivos; autonomia total divergente pausa sem
  verificador nem executor; evento inicial "Validação solicitada: …".
- [x] Etapa B — decisão única (`server/resume-plan.ts`): `historyAvailable`,
  `divergedDuring`, `divergedAfter`, `deltaDuring`, `deltaAfter`, `recurred`,
  `comparisons` (A→B, B→C, A→C, com o motivo quando indisponíveis); ordem de
  decisão falha → histórico ilegível/legado → divergência durante →
  divergência depois → prova atual; `check_state` somente leitura;
  `validate_only` após recorrência só com conferência e uma única vez;
  `verify_only` bloqueado em qualquer divergência; motivos de ações
  desabilitadas sempre preenchidos.
- [x] Etapa C — repetições e recuperação: guard de `reconcile` permite
  `check_state`; `checkState` compara C×A e C×B sem rodar teste nem tocar na
  sessão e libera uma revalidação; `beginValidation` consome a liberação na
  largada; retomada clássica/8h não contorna divergência/recorrência;
  `configureValidation` com comando idêntico preserva prova, checkpoint e
  recorrência (comando diferente invalida a prova).
- [x] Etapa D — visível: relatório com seção "Estado atual para retomada"
  separada da razão histórica (consulta ISO, fase, tentativa, geração, código
  de pausa, trecho da saída, comparações, diferenças, recomendação, aviso de
  prévia vencida se a geração mudar durante a leitura); `caseSummary` com o
  texto "O comando não forneceu casos individuais em formato reconhecido"
  (nenhum teste dependia do texto antigo); parecer inválido distingue formato
  fora do esperado de referência/página inválida, só com resumo `redact()`;
  Telegram sem conteúdo novo (transição paused→validating com checkpoint
  `validation` já mapeia para "validação retomada" e o evento inicial diz
  "Validação solicitada").
- [x] Testes novos em `tests/autonomy.test.ts` (ver `revalidacao-resultado.md`).
- [x] Verificação final: `npm.cmd run check` OK; suíte completa
  `npm.cmd test` **291/291** (269 do baseline + 22 V234; uma primeira rodada
  deu 290/291 por despejar a saída bruta no relatório, corrigido para resumo
  sanitizado e reexecutado); `npm.cmd run build` OK; `git diff --check` OK.
  Sem commit.

## Decisões

- O bloco V234 original não veio no texto da missão; os 5 casos foram
  reconstruídos a partir do contrato descrito, mantendo o baseline esperado
  (V234-1 e V234-3 falham; V234-2, V234-4 e V234-5 passam) sem enfraquecer
  asserções depois.
- Caminhos sensíveis (`sensitive()`, ex. `.env`) nunca são nomeados no delta,
  na recorrência ou no relatório; contam como omitidos.
- Tarefa legada sem `lastValidation` e com mudança confirmada (ou saída antiga
  sem checkpoint) recebe "Histórico de arquivos indisponível nesta versão." e
  recomendação `reconcile`, com `validate_only` disponível no plano; a saída
  é Conferir estado ou configurar a validação, depois validar limpo na mesma
  tentativa.
- Após Conferir estado com recorrência decidida, a recomendação passa a
  `validate_only` (uma única vez); sem conferência, segue `reconcile` e o
  guard recusa `validate_only`/`verify_only`/`continue`.
- Leitura incompleta (ex. link não inventariado criado pelo comando) marca
  `readError`, suspende a aprovação e explica qual comparação não foi possível,
  sem inferir inofensividade.
- `src/App.tsx` já trazia a parte de painel (ação Conferir estado e bloco de
  divergência) modificada neste worktree antes desta missão de backend; foi
  preservada e os campos do plano seguem exatamente os nomes que ela consome.
