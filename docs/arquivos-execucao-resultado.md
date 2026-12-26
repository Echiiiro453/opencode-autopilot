# P0 — Arquivos de execução (resultado e evidências)

## Verificação executada na cópia de desenvolvimento

| Comando | Resultado |
|---|---|
| `node --import tsx --test --test-name-pattern RUNTIME-P0- tests/autonomy.test.ts` | 24/24, 0 falhas |
| `npm.cmd run check` | exit 0 |
| `npm.cmd test` | 348 testes: 347 aprovados, 0 falhas, 1 skip explícito |
| `npm.cmd run build` | exit 0 |
| `git diff --check` | OK |

Baseline observado: o worktree foi criado preservando alterações P0 locais que já existiam na cópia principal. Portanto, os testes `RUNTIME-P0-` passaram no baseline desta cópia (23/23 antes desta rodada; 24/24 com o `RUNTIME-P0-22` dos achados da auditoria); não foi refeito nem alegado o baseline histórico do commit cru `5849a13` (que, segundo a especificação, teve 4 falhas e 4 aprovações).

## Evidências por área

- Perfil Muse Gateway fechado aos literais da raiz `cookies-muse.txt` e `metrics_history.jsonl`, associado à raiz canônica e à tarefa; críticos prevalecem sobre tolerados; aplicação apenas por operador em tarefa clássica pausada, com prévia/confirm e validação de tentativa/geração.
- `runtimeRevision` separa inventário estrito da entrega de observações operacionais; tolera somente mudanças de conteúdo em arquivos regulares presentes. Ausência, criação, remoção, tipo, hard link, reparse/link, caixa ambígua ou erro de Git/inventário continuam bloqueantes.
- A prova vincula entrega, comando/saída, tarefa/tentativa/instrução e política. Capturas A/B/C/D usam o inventário de runtime; uma atividade tolerada não aprova por si só.
- Proteção de patches classifica caminhos sensíveis independentemente do perfil e retém material misto, rename inseguro, binário e caminho inválido; marcador fictício de cookie não aparece no prompt/reparo/rotas/notificações nos testes.
- Cobertura nominal em `tests/autonomy.test.ts`: matriz RUNTIME-P0 (inclui 01–08, 09–16 e cenários de duas páginas/privacidade) e cenários de política com o harness falso.
- Cobertura complementar: `tests/runtime-policy.test.ts` (normalização, Git, arquivos grandes, links/hard links, alterações de tipo e subpasta), `tests/runtime-policy-section6.test.ts` (UI/API e privacidade pública), `tests/diff-privacy.test.ts` (classificação de patch).

## Recuperação operacional (somente após instalação autorizada)

1. Abra a tarefa clássica pausada e confira a prévia atual; não force geração antiga.
2. Em **Arquivos de execução**, veja o projeto, selecione apenas os caminhos elegíveis e marque como críticos os arquivos que precisam continuar contando para a entrega.
3. Leia a prévia. Aplicar mudança de política invalida a prova anterior e exige uma validação autorizada nova.
4. Depois de uma validação estável, confirme que a recomendação libera **Repetir somente a verificação**. Atividade somente operacional pode ser observada sem dispensar evidência de código.
5. Se código, teste, arquivo desconhecido, tipo, política ou inventário mudar, a revisão permanece bloqueada; não use nova sessão para contornar.

## Limitações e escopo

- Interface verificada por TypeScript, testes de renderização/API e build; não houve ensaio E2E no navegador nem com provedor real.
- As verificações de reparse/Git foram executadas no ambiente Windows disponível; os cenários Linux mencionados pela especificação não foram reproduzidos nesta rodada.
- O baseline histórico Linux/Node 24 do commit cru não foi repetido: a cópia contém trabalho local mais novo e os testes selecionados passaram.
- O único skip da suíte completa é um teste deliberadamente marcado como skip para o comando obrigatório em objetivo de revisão manual; não é falha.
- Não houve execução de comando do Gateway, consulta do Apêndice B, contato com serviços externos, alteração do servidor/banco ativos, commit, push ou deploy.
- Auditoria independente Muse incorporada nesta rodada (três achados abaixo); nenhuma declaração além do que os testes executados provam.

## Achados da auditoria Muse corrigidos

1. **Nomes alternativos de credencial (ALTA).** `sensitive()` reconhece `api-key.txt`, `private-key.txt`, `.envrc` e variantes (`private_key.json`, `access-key`, `client-secret.txt`, diretórios `api-keys/`/`private-keys/`), em qualquer diretório e caixa; variantes codificadas continuam tratadas pela diff-privacy. Código legítimo (`server.py`, `src/api-key.ts`) continua visível, com o conteúdo passando por `redact()` (que também cobre bloco PEM, `--api-key <valor>` e `private_key=`/`client_secret=`). Teste em `tests/diff-privacy.test.ts` confere ausência do marcador em diff público e prompt do revisor, com `server.py` visível.
2. **ADS NTFS (ALTA).** A conferência Windows usa `dir /a:-l-d /r <literal>` fixo na raiz confiável (nome como argv separado, sem interpolação): qualquer fluxo alternativo além do `:$DATA` principal, entrada principal ausente ou falha de inspeção recusa a captura (fail-closed), antes da configuração e entre capturas — o hash de presença não fica estável com ADS novo e o conteúdo do fluxo nunca é lido. PowerShell `Get-Item -Stream` foi medido em vários segundos por captura neste ambiente e descartado por custo; `dir /r` responde em milissegundos. Teste Windows-only em `tests/runtime-policy.test.ts` cria ADS só em fixture temporária nos dois literais; fora do Windows ou sem suporte a ADS no FS temporário, o teste faz skip explícito.
3. **Saída bruta de validação (MÉDIA/ALTA).** Reparo após validação, `retryContext()`, contexto de etapa anterior, prompt inicial (comando de validação) e qualquer ciclo de continuação entregam texto redigido ao modelo; `publicTask()`/`/api/state`/eventos e o relatório expõem só a vista redigida, preservando diagnóstico útil (status, código de saída, linhas sem padrão de segredo). O armazenamento privado original não é mutado, então hashes de prova seguem calculados sobre ele. Teste `RUNTIME-P0-22` confere marcador fictício ausente em reparo, prompt/retry, `/api/state`, eventos, relatório e Telegram, com diagnóstico e código de saída preservados e original intacto.
