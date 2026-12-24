# Resultado da missão Por etapas

## Estado desta entrega

As etapas E01–E07 têm implementação e testes locais. E08 recebeu o fluxo inicial de auditoria global e a correção de recuperação, mas **a missão completa ainda não está aprovada**: não foi comprovado um ciclo integral staged com duas auditorias finais aprovadas, reabertura direcionada após reprovação de integração e liberação do próximo arquivo. A matriz abaixo não converte cobertura parcial em aprovação.

Verificações executadas no workspace local: TypeScript (`npm.cmd run check`), testes com adaptadores falsos e build Vite para saída temporária. Não houve IA real, Telegram real, smoke, commit, push, deploy ou reinício do Autopilot.

## Matriz T01–T26

| ID | Prova implementada / teste real | Resultado |
|---|---|---|
| T01 | `E02 T01: missão completa, E99 e AUTOPILOT_DONE inertes` | Passou; origem final e marcadores como dados. |
| T02 | `E02 T02: BOM, CRLF, tabela, nota, cercas longas e anexo preservam origens` | Passou. |
| T03 | `E02 T03: erros específicos, sem mutação dos dados` | Passou; inclui plano inválido e sem despacho. |
| T04 | `E02 T04: identidade estável, critérios distintos e conflito de condições` | Passou. |
| T05 | `E05: vídeo aceito como imagem gera reparo numerado somente na executora E2` | Passou; E1 preservada, reparo local. |
| T06 | `E03: dupla leitura, evidências e liberação atômica E1 → E2/E3 → E4` | Passou com respostas falsas; votos e dependências conferidos. |
| T07 | `E03: a mesma sessão não pode fornecer os dois votos`; `E03: votos de versão/revisão antiga são obsoletos...` | Passaram. |
| T08 | `E05: dois pareceres favoráveis não anulam teste falho (exit 0)` e `(exit 1)` | Passaram; saída zero sem caso não basta. |
| T09 | `E05: sem comando cadastrado pausa o planejamento com instrução concreta` | Passou. Arquivo `validacao.txt` não substitui captura do backend. |
| T10 | `E04: caso inicial preservado, cauda visual limitada, saída não zero prevalece`; `E04 R2: linha TAP longa preserva falha e marca truncamento` | Passaram. |
| T11 | `E04: projeção privada acima de 200k, última página obrigatória e citação` | Passou; inclui mais de 50 arquivos. |
| T12 | `E04: 2,8M em sessões limpas, conclusão com página complementar` | Passou com fixture de 2,8 milhões de caracteres. |
| T13 | `E04 R2: aprovação exige pageId entregue, rejeição aceita caminho e trecho`; `E03: votos de versão/revisão antiga são obsoletos...` | Passaram. |
| T14 | `E05: needsPages recupera página capturada sem repetir implementação nem testes` | Passou. |
| T15 | `E05: limite de coletas idênticas 0 é finito` e `... 1 é finito` | Passaram. |
| T16 | `E03 T16: restart antes/depois do envio, entre votos e depois de aprovar` | Passou nas quatro fronteiras simuladas. |
| T17 | `E03 T17: ticks sobrepostos, um único dono, reserva e promoção`; `E06 T17: duas chamadas reais na mesma captura...` | Passaram com adaptador falso e barreiras. |
| T18 | `E06: leitura serial...`, `E06: reserva transacional...`, `E06: E1/E3 prontas, uma escritora...` | Parcial: duas revisões de leitura se sobrepõem e escritores são seriais. Não há worktrees descartáveis nem duas gravações conflitantes reais para integrar. |
| T19 | `E05: alteração entre votos preserva aprovações independentes; contrato reabre dependentes e integração` | Passou para contrato/fechamento de dependências; arquivos não atribuídos ampliam a revalidação. |
| T20 | `E08 T20: reprovação global reabre requisito e fechamento de dependências` | Passou com adaptador falso: E2 reabre e E4 aguarda; E1/E3 permanecem aprovadas. |
| T21 | `E03: fila HTTP idempotente...`; `E07: Nova tarefa abre uma única fila idempotente; legado conserva início manual` | Passaram para persistência aditiva e fila legada sem modo staged. |
| T22 | `E07: Telegram após commit, sem repetição por voto/transição...`; `E07: pausa do plano é opcional...` | Passaram com remetente falso e renderização SSR. Sem Telegram real. |
| T23 | `E04: inventário reconhece renomeação, remoção, adição e modificação sem expor segredos`; `E07: Telegram após commit...` | Passaram para os cenários cobertos de redação/escopo. |
| T24 | Testes de seleção/autonomia anteriores e `E06: orçamento do objetivo inclui consumo...` | Cobertura parcial: consumo/reservas e seleções clássicas testados; troca real de modelo entre votos não foi executada com IA. |
| T25 | `E05: marcador exato somente na última linha não vazia`; `E02 T01...` | Passaram; exemplo no Markdown não encerra execução. |
| T26 | `E03 T16...`, `E03 T17...`, `E08: auditorias globais técnica e às cegas concluem só após suíte válida` | Parcial: reinício, dupla global, suíte e reprovação direcionada passaram; o teste final mantém um próximo objetivo real `pending` e inicia-o após aprovação. Falta executar E1–E4 de ponta a ponta numa única missão e combinar restart/recuperação com essa fila. |

## Limites e decisões ainda abertas

- A auditoria final staged reaproveita auditoria técnica e às cegas, executa os comandos globais e mantém o objetivo aberto até o backend concluir. Se falhar, o teste T20 confirma reabertura de requisitos e fechamento de dependências.
- Se a auditoria final for pausada e o operador optar por corrigir comando ou revalidar etapa, o checkpoint da auditoria é descartado e o fluxo volta à execução staged; não se preserva um voto cego para uma revisão alterada.
- A inclusão de uma omissão nova encontrada na auditoria final ainda precisa de evolução versionada do DAG; não deve ser tratada como aprovada por simples reauditoria.
- O próximo objetivo real fica `pending` até a auditoria final e muda a `running` após ela; falta integrar isso à execução completa de E1–E4 e a restart/falha numa única simulação T26.
- Concorrência de escrita continua serial por workspace; não são prometidos isolamento ou integração automática de worktrees.
- Os testes usam adaptadores e processos locais falsos. Troca ao vivo de modelo, custos reais, execução longa, rede real e entrega Telegram de ponta a ponta continuam sem comprovação.
