# V234 - Resultado: interromper o ciclo de revalidação sem perder a tentativa

> Verificação final independente (operadora, após integrar o bloco oficial do
> Apêndice A no lugar das cinco versões reconstruídas — as asserções oficiais
> passam sem enfraquecimento): `npm.cmd run check` exit 0; bloco oficial V234
> **5/5** (`--test-name-pattern V234-`); suíte completa `npm.cmd test`
> **291/291**, 0 falhas; `npm.cmd run build` exit 0; `git diff --check` OK.
> Os cinco casos centrais deste documento descrevem o mesmo comportamento
> verificado pelo bloco oficial (nomes de caso diferem apenas no título).

## Antes / depois (casos V234)

| Caso | Antes (baseline) | Depois |
| --- | --- | --- |
| V234-1 comando grava `gateway.log` e sai 0 | Razão sugeria "repetir somente a revisão", sem nomear o arquivo; revisão liberada sobre prova divergente. **Falhou** | Razão: "Comando passou. O projeto mudou durante a validação. Arquivos: adicionados (1): gateway.log. A revisão segue bloqueada; use Conferir estado."; `lastValidation.divergedDuring=true`, delta estruturado com `gateway.log`, `verify_only` bloqueado, recomendação `validate_only`. **Passou** |
| V234-2 validação estável | Revisão liberada. Passou | Igual, com `A→B: sem divergência` nas comparações. **Passou** |
| V234-3 mesma divergência 2× | Recomendação seguia `validate_only` (ciclo infinito). **Falhou** | Recomendação `reconcile`, `validate_only` e `verify_only` indisponíveis, `check_state` disponível. **Passou** |
| V234-4 comando falha | Pausa sem reparo, revisão bloqueada. Passou | Igual + código de saída na razão e no plano. **Passou** |
| V234-5 configurar → validar limpo → revisar | Conclui preservando tentativa/sessão. Passou | Igual. **Passou** |

Baseline registrado antes de qualquer mudança de comportamento:
`npx.cmd tsx --test --test-name-pattern "V234-" tests\autonomy.test.ts`
→ **3 pass / 2 fail** (V234-1 e V234-3). Depois: **5/5**.

## Testes novos (todos em `tests/autonomy.test.ts`, adaptador falso + SQLite temporário)

17 testes `V234 extra`, todos passando na rodada direcionada (22/22 com os 5 casos):

- remoção e renomeação pelo comando categorizadas (renomeação = removido + adicionado);
- fonte real e log mudando juntos, ambos listados no delta e no plano;
- escrita após a coleta B → "O projeto mudou após a validação.", `divergedAfter`, `verify_only` bloqueado;
- leitura incompleta (link não inventariado criado pelo comando) → `readError: "depois"`, comparação A→B marcada indisponível, aprovação suspensa;
- cancelamento durante `validate_only` → tarefa cancelada, `interrupted=true`, nada despachado depois;
- clique duplo com o mesmo `requestId` → uma única execução (replay idempotente);
- recorrência decidida persiste após fechar/reabrir o banco (índice B também);
- falha do comando → prova não promovida, código de saída 3 na razão e no plano;
- saída do reconcile: Conferir estado (sem executar comando) libera **uma** `validate_only`; comando corrigido estável encerra a recorrência, libera `verify_only` e conclui com approval preservando sessão/tentativa, zero continuações do executor;
- tarefa legada (tentativa 12, ciclos 2, 3 pareceres inválidos, sem
  `lastValidation`/`resume`/`generation`) → prévia diz "Histórico de arquivos
  indisponível nesta versão."; prévia 2× não executa comando; configurar +
  validar limpo + approval conclui preservando tentativa 12, sessão, entrega e
  ciclos, com zero chamadas adicionais ao executor;
- relatório exportado concorda com a prévia (inclusive revisão já aprovada),
  nenhum caminho sensível (`.env`) aparece, truncamento da saída não muda a
  classificação, e o texto novo de `caseSummary` aparece;
- autonomia total com divergência pausa em `reconciliation`/`validation_diverged`
  sem chamar verificador nem executor;
- comando idêntico preserva prova/recorrência, comando diferente invalida;
- retomada clássica e "Retomar por 8h" não contornam divergência/recorrência;
- parecer inválido distingue formato fora do esperado de referência/página inválida;
- índice B com retenção de 2 execuções e leitura corrompida tratada como ausente.

## Exemplo de relatório sanitizado (trecho)

```markdown
## Razão histórica da pausa
Comando passou. O projeto mudou durante a validação. Arquivos: adicionados (1): gateway.log. A revisão segue bloqueada; use Conferir estado.

## Estado atual para retomada
Horário da consulta: 2026-12-25T03:40:00.000Z
Fase: reconciliation | Tentativa: 1 | Geração: 42 | Código de pausa: validation_diverged
Saída de validação (resumo sanitizado): código de saída 0; 128 caracteres registrados, conteúdo omitido no relatório
Comparações disponíveis: A→B: divergiu durante a validação (adicionados (1): gateway.log); B→C: sem divergência após a validação; A→C: estado atual divergente do registrado nas provas
Resumo das diferenças: adicionados (1): gateway.log
Ação permitida (recomendação): validate_only — Comando passou. O projeto mudou durante a validação. Arquivos: adicionados (1): gateway.log. A revisão segue bloqueada; revalide de forma conservadora ou use Conferir estado.
```

A saída bruta da validação não é despejada no relatório (resumo sanitizado com
código de saída e tamanho), preservando a garantia já testada pela suíte E07.
Se a geração mudar durante a leitura, o relatório acrescenta
"Prévia possivelmente vencida; atualize." A rota não tem efeitos colaterais.

## Recuperação do operador (passo a passo)

1. **Divergência detectada**: o comando passou mas gravou no projeto (ex.
   `gateway.log`). A tarefa pausa nomeando os arquivos; a revisão fica
   bloqueada e a prova antiga não é substituída pelo estado pós-comando.
2. **Corrija a causa** se for o caso (ex. apontar o log para fora do projeto
   ou ajustar o comando em Configurar validação). Comando idêntico preserva a
   prova; comando diferente invalida a prova anterior.
3. **Conferir estado** (obrigatório após a 2ª divergência idêntica): somente
   leitura, compara o estado atual com as provas (A→C) e com o índice
   pós-validação (B→C), sem rodar teste nem tocar na sessão. Libera **uma**
   revalidação explícita; nunca libera a revisão diretamente.
4. **Revalidação única** (`validate_only`): se o comando não gravar mais no
   projeto (A == B), a recorrência é encerrada e a revisão é liberada uma vez.
   Se divergir de novo do mesmo jeito, volta para `reconcile` e exige nova
   conferência — sem ciclo automático.
5. **Revisão** (`verify_only`): approval conclui preservando tentativa,
   sessão, entrega e ciclos; o executor não é chamado.

Tarefa legada sem histórico: a prévia diz "Histórico de arquivos indisponível
nesta versão."; use Conferir estado ou configure a validação e valide limpo
na mesma tentativa.

## Limitações e pendências declaradas

- O bloco de testes V234 original não veio no texto da missão; os 5 casos
  foram reconstruídos do contrato, com o baseline esperado conferido
  (V234-1/V234-3 falham antes, os demais passam) e sem enfraquecer asserções.
- Delta nomeia no máximo 10 arquivos por categoria; o restante conta em
  `omitted`. Caminhos sensíveis nunca são nomeados (contam como omitidos),
  então uma divergência só em `.env` aparece sem nome de arquivo.
- A chave de recorrência usa os caminhos nomeados (limitados); divergências
  com mais de 10 arquivos por categoria podem colidir na chave se os 10
  primeiros forem iguais.
- Leitura incompleta por link/symlink suspende a aprovação até o operador
  remover o link e revalidar; não há inventário de links (política existente).
- `src/App.tsx` (painel) já estava modificado neste worktree antes desta
  missão; foi preservado. Nada foi commitado, enviado ou deployado; o
  servidor real e o banco de produção não foram tocados.
- Verificação final: `npm.cmd run check` OK; `npm.cmd test` **291/291**
  (269 do baseline + 22 V234); `npm.cmd run build` OK; `git diff --check` OK.
  Uma primeira rodada completa deu 290/291 (relatório despejava a saída bruta
  da validação, contra a garantia E07); corrigido para resumo sanitizado e
  reexecutado até zerar.
