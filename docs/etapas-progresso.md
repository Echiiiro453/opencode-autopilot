# Progresso por etapas

## E01 — diagnóstico antes das alterações

- `git rev-parse HEAD`: `8222f48fccf8de5813e1e3a206a66f253c10c3fd` em `codex/dupla-revisao`.
- `git status --short`: sem saída.
- Node `v26.13.1`, npm `11.20.0`. `package.json` exige Node `>=22.13.0`; `server/store.ts` usa `DatabaseSync` de `node:sqlite`.
- `npm.cmd run check`: passou. `npm.cmd test`: 164 de 164 passaram, sem falhas, cancelamentos, ignorados ou pendentes.

| Etapa | Teste que falhou | Ação | Resultado | Pendência imediata |
| --- | --- | --- | --- | --- |
| E01-a | Último requisito do Markdown persistido | Reler a missão inteira no SQLite em memória e comparar com `buildVerifierPrompt` | Vermelho: os primeiros 80.000 caracteres aparecem, mas E4 e `FIM_ETAPAS_96494` ficam de fora | Tornar o requisito final acessível ao verificador |
| E01-b | Citação literal do 51º arquivo | Criar 51 arquivos e comparar a citação com os patches completos e com `sessionDetail` do adaptador falso | Vermelho: só 50/51 projetados. A citação de `entrega-51.txt` passa com os dados completos; `validateReferences` lança “Referência ausente nas evidências do verificador.” após o corte | Preservar a evidência do último arquivo |
| E01-c | Conclusão só com relato em prosa | Executar dois ciclos do agendador em autonomia total, sem comando descoberto nem `AUTOPILOT_DONE` | Vermelho: estado `completed`, `validationOutput` vazio e motivo “Sessão concluída; sem validação determinística configurada.” | Exigir evidência antes da conclusão |
| E01-d | Captura do último módulo | Conferir a amostra e chamar `auditSources` com a revisão dos 28 arquivos | Vermelho: “Código para auditoria excede 1.000.000 de caracteres.” A captura termina antes do último módulo | Viabilizar a auditoria completa |

## Verificação da E01

- `tests/fixtures/etapas.ts`: `AMOSTRA_ETAPAS_OK 96494 / 2800000`. Medição por `String.length`, 28 arquivos temporários de 100.000 caracteres, marcadores finais da missão e de `modulo-27.txt` conferidos.
- `.\node_modules\.bin\tsx.cmd --test tests/etapas-e01.test.ts`: 4 testes, 4 falhas esperadas (saída 1).
- `npm.cmd run check`: passou. `npm.cmd test`: 168 testes, **164 originais passaram e somente os 4 novos falharam** (saída 1 intencional nesta etapa). Nenhum cancelado, ignorado ou pendente.
- `git diff --stat`: sem saída. `git status --short`: três arquivos novos (`??`): `docs/etapas-progresso.md`, `tests/etapas-e01.test.ts` e `tests/fixtures/etapas.ts`.

## E02 — leitura e contrato puro

| Etapa | Teste | Ação | Resultado | Pendência |
| --- | --- | --- | --- | --- |
| E02-a | T01 e T02 | Indexar a missão E01 e conferir posições UTF-16, BOM, CRLF, emoji, tabela, cercas e anexo | Origem final recuperada até o limite exclusivo 96.493; E99 e `AUTOPILOT_DONE` são dados do exemplo | Usar o texto e a versão juntos na E03 |
| E02-b | T03 e elegibilidade | Validar plano v1 com os registros completos de requisitos e restrições no contexto | Entradas inválidas rejeitadas sem mutação; E1 libera E2 e E3; ambas necessárias para E4 | Persistência e liberação na E03 |
| E02-c | T04 e cobertura | Reconciliar releituras e classificar partes por ID | Identidade preservada, critérios diferentes separados, conflitos rejeitados; parte omitida descontada em UTF-16 | E03 deve reavaliar IDs novos e alterados |
| E02-d | Verificação | `npm.cmd run check`, `npx.cmd tsx --test tests/etapas-e02.test.ts`, `npx.cmd tsx --test tests/etapas-e01.test.ts`, `npm.cmd test` | Tipos OK; E02 7/7 verdes; E01 4/4 vermelhos esperados; suíte 175, 171 verdes (164 originais + 7), só as 4 falhas E01, nenhuma omissão | Resolver lacunas E01 nas etapas previstas |

## E03 — persistência e liberação pelo backend

| Etapa | Verificação | Resultado |
| --- | --- | --- |
| E03-a | Cadastro HTTP com `staged: true`, repetição de `requestId` e tentativa de acrescentar arquivo | Um único objetivo, rigoroso e com dupla revisão. A projeção pública omite texto do plano, origens e votos detalhados. |
| E03-b | Releitura do SQLite, troca de unidade e adulteração do documento | `content`, versão do documento, grafo, requisitos com posições, restrições e comandos registrados ficam na mesma linha. `readMarkdown` reconstrói as unidades e `validatePlan` confere as origens. Hash divergente bloqueia com `Documento alterado`. |
| E03-c | Duas leituras, plano proposto na cobertura, execução, TAP sintético e dupla | E1 aprovada libera E2 e E3 na mesma transação; E4 espera ambas. Voto antigo fica obsoleto. Sessão repetida, troca de revisão e perda de evidência impedem liberação. |
| E03-d | T16: fechar e reabrir SQLite e chamar `Scheduler.start()` em quatro fronteiras | Mantidos IDs de sessão e prompt antes do envio; entrega incerta é consultada e fica pausada sem reenvio. Entre votos, a revisão é reconferida; após aprovação, E1 não executa de novo. Consumo, contadores e histórico de pausas preservados. |
| E03-e | T17: ticks sobrepostos e disputa por outro supervisor; pausa global e cancelamento durante consulta | Uma reserva e uma promoção. Cancelamento impede liberação tardia. Interrupção confirmada da executora permite continuar na mesma sessão com novo prompt. |

`Supervisor.prepare/follow` continua sendo o único caminho de execução. A reserva grava o identificador derivado de `[objetivo, etapa, contador]` antes da chamada externa. A decisão usa `Store.transaction` (`BEGIN IMMEDIATE`), relê dono, estado, versão e despacho, reconfere pareceres e evidências da mesma revisão e persiste aprovação, dependentes elegíveis e eventos antes de publicar. O processamento é sequencial. Ao aprovar a última etapa, a fila pausa para a futura auditoria final (E08); o objetivo não é declarado concluído.

**Verificação:** `npm.cmd run check` e `git diff --check` passaram. `npx.cmd tsx --test tests/etapas-e03.test.ts`: 10/10. `npx.cmd tsx --test tests/etapas-e02.test.ts tests/supervised.test.ts`: 39/39 (7 + 32). `npm.cmd test`: 185 testes, **181 verdes e apenas os 4 vermelhos esperados da E01** (linhas 61, 72, 89 e 105; saída 1), zero cancelados, ignorados ou pendentes. Testes locais com adaptador falso e `runner` TAP sintético na E03.

**Passagem para E04:** usar os IDs e versões persistidos para paginar e entregar evidências. Permanecem os limites do verificador, da projeção dos arquivos e de `auditSources` (E01-a/b/d). A conclusão clássica em prosa (E01-c) fica para E05.

## E04 — entrega de contexto e evidências

| Frente | Resultado verificado |
| --- | --- |
| E01-a / Markdown | A missão de 96.494 caracteres conserva os primeiros 80 mil e o bloco E4. Em outro documento de mais de 660 mil, a seção interna e o final são citáveis com prompt clássico de até 300 mil. |
| E01-b / patches | A projeção pública mantém seus cortes. A associação privada com os patches originais dura enquanto a projeção existir. O 51º arquivo e o final de um patch de mais de 48 mil em 60 arquivos (>200 mil no total) são citáveis. Clonar só a projeção não recupera a evidência. |
| E01-d / projeto grande | A auditoria supervisionada de 2.800.000 caracteres conferiu `FIM_DO_ULTIMO_ARQUIVO` em `modulo-27.txt` e concluiu após leitura complementar. Prompts: **361.950 e 361.943** caracteres UTF-16. Na revisão de etapa: **263.936, 263.940 e 263.940**, com pausa sem progresso, sem voto nem correção. |
| Captura | `server/etapas-evidence.ts` compara inventários, reconhece renomeações por hash idêntico, usa o backup para fontes anteriores e localiza origens no documento congelado. Os IDs incluem caminho, intervalo UTF-16 e revisão. A conferência usa as páginas entregues com dados sensíveis ocultados. |
| Protocolo v2 | `needsPages` solicita outra sessão somente leitura na mesma revisão, por IDs conhecidos. Dois pedidos sem ganho ou mais de seis complementos pausam. Trechos obrigatórios pendentes impedem aprovação. Cada revisor tem seu próprio conjunto entregue. O reparo clássico envia pendências numeradas, resumo das mudanças e referências sem reenviar a missão. |
| Testes do backend | Resumo incremental por linha, limite de 4.000 casos/128 mil caracteres de nomes, cauda visual de 64 mil. Falha inicial antes de 70 mil caracteres preservada, saída 7 respeitada; parser incompatível sem casos. Evidência supervisionada inclui comando, revisão, duração, código de saída, casos e referência ao registro. |
| Retenção | `review_artifacts` fica fora de `publicState` e do SSE. A limpeza ao salvar novas entregas expira artefatos com mais de sete dias de objetivos concluídos, pulados ou cancelados. Objetivos ativos e pausados conservam os registros. |

**Compatibilidade e limites:** o teste E01-d chama diretamente `auditSources`. Essa função legada devolve uma amostra limitada a 1.000.000 de caracteres, a partir do fim do inventário, e lista os caminhos pulados em `skipped`. As revisões usam o seletor paginado, não essa amostra. O índice complementar é limitado; `unindexedFiles` informa arquivos fora dele. O plano v1 não cadastra caminhos de contrato: a seleção usa dependências, menções a arquivos e convenções de nomes no inventário. Em `tests/verifier.test.ts`, o marcador omitido passou para o interior do patch; o fim agora é intencionalmente entregue e citado.

**Verificação:** `npm.cmd run check` e `git diff --check` passaram. `npx.cmd tsx --test tests/etapas-e04.test.ts tests/etapas-e01.test.ts`: E04 8/8, E01 3/4, apenas E01-c vermelho. `npx.cmd tsx --test tests/supervised.test.ts tests/etapas-e03.test.ts tests/verifier.test.ts`: 45/45.

**Suíte completa:** `npm.cmd test`: 193 testes, **192 passaram e só E01-c falhou** (saída 1 esperada), nenhum cancelado, ignorado ou pendente.

**Passagem para E05:** `tests/etapas-e01.test.ts:89` ainda reproduz a conclusão clássica por relato em prosa sem validação determinística. A decisão de conclusão pertence à E05.

## E04 — rodada 2 após revisão independente

| Bloqueio | Correção e comprovação |
| --- | --- |
| R2-1 · Diffs indisponíveis | Ausência de `sessionDetail` ou detalhe vazio registra `@diffs` pendente. O agendador não aceita aprovação, mesmo com trecho e ID válidos. O teste percorre três respostas e termina pausado com uma pendência. |
| R2-2 · Alterações omitidas | O inventário inclui alterações sensíveis sem enviar o conteúdo. Fonte ausente, binária, vazia, inválida ou ilegível e remoção sem original bloqueiam a aprovação. `evidenceExclusions` na criação da tarefa ou fila dispensa somente caminhos relativos exatos; `source: "config"` e `counts.waived` distinguem dispensa de falha de captura. Configuração documentada em `README.md`. |
| R2-3 · Índice | A janela contém ID, caminho e intervalo. O revisor pede `nextIndex` por `needsPages`; o servidor controla a posição. Índice truncado, arquivos não indexados ou trechos pendentes impedem aprovação. Os testes percorrem o índice até o fim, conferem a quantidade de IDs distintos e solicitam a última página. |
| R2-4 · Citações | Aprovações clássicas e supervisionadas exigem `pageId`, caminho e trecho literal da página entregue e ocultada na revisão atual. Reprovações ainda aceitam caminho e trecho sem ID. Adaptadores de teste agora citam IDs da entrega; E01-b continua comparando o 51º patch bruto com a projeção. |
| R2-5 · Memória | Hash de inventário em blocos de 64 KiB. Captura supervisionada limita a leitura por arquivo a 1 MiB; fontes alteradas maiores ficam pendentes. Gerador de páginas com ocultação entre intervalos, reserva incremental de caracteres e interrupção antes de abrir fontes opcionais fora da janela. Teste com oito arquivos de 900 mil caracteres verifica a interrupção e retomada. |
| R2-6 · Higiene | `auditSources` obsoleto, com binários e sensíveis em `skipped`. Linha acima de 16.384 caracteres preserva o prefixo do caso TAP, marca `casesTruncated` e mantém os casos seguintes. Removido `outputRef` do registro supervisionado; continuam comando, revisão, duração, código, casos e saída limitada. Reparo usa a mesma resolução de citação e não imprime `#undefined`. |

**Medição atual da amostra de 2,8 milhões:** auditoria supervisionada **346.119 / 346.108** caracteres; revisão de etapa **248.105 / 248.105 / 248.105**. `FIM_DO_ULTIMO_ARQUIVO` presente, índice completo e sem arquivos não indexados. A segunda repetição sem ganho pausa sem voto nem correção.

**Verificação da rodada 2:** `npm.cmd run check` e `git diff --check` passaram. `npx.cmd tsx --test tests/etapas-e04.test.ts tests/etapas-e01.test.ts tests/verifier.test.ts`: 21/22 (E04 12/12, verificador 6/6, E01 3/4). `npx.cmd tsx --test tests/supervised.test.ts tests/etapas-e03.test.ts tests/opencode-public.test.ts tests/validator.test.ts`: 51/51. `npm.cmd test`: **199/200**, sem cancelados, ignorados ou pendentes. Única falha esperada: **E01-c**, `tests/etapas-e01.test.ts:89`, para E05.

## E05 — decisões, conclusão e revalidação seletiva

**E01-c verde.** Em tarefa clássica real, inclusive supervisionada e com validação aprovada, a última linha não vazia deve ser exatamente `AUTOPILOT_DONE`. Sem ela, o agendador pede resumo das provas e confirmação na mesma sessão. Ao esgotar `maxCycles`, pausa recuperável com orientação para ajustar os ciclos e retomar; a recuperação automática não cria outra tentativa para contornar a pausa. O verificador configurado só entra depois do marcador. O teste E01-c agora verifica o ciclo e a conclusão posterior com marcador. `AUTOPILOT_CONTINUE` mantém precedência; a simulação não exige sinal.

| Proposta ou situação observada | Decisão do backend | Contador e próximo passo |
| --- | --- | --- |
| Aprovada | Reconfere duas sessões independentes, revisão integral, referências literais com `pageId`, entregas completas da E04 e provas dos comandos/casos obrigatórios | Sem correção; registra voto do backend e libera só dependentes elegíveis |
| Correção necessária | Reúne pendências numeradas na etapa responsável, inclusive se a dupla ignorou falha real | Correção da etapa e objetivo; volta à executora dessa etapa ou pausa por limite |
| Evidência incompleta | `needsPages` por ID da entrega ou saída de comando ausente | Nova coleta / revisão limpa ou repetição só da prova afetada, sem chamar a executora |
| Configuração ausente | Preserva a exigência de teste, origem e ID; informa `commands[]`, `command`, `parser`, `testCommandId` e `caseNames` | Pausa para o operador, sem converter em revisão textual |
| Parecer inválido / erro de transporte | Repete a revisão ou reconcilia o despacho existente; entrega incerta não permite reenvio cego | Contadores separados; pausa ao atingir o respectivo limite |
| Revisão obsoleta | Compara inventários completos, preserva votos históricos e exige novas provas | Sem correção; revalida a parte afetada e seus dependentes |

`decisionTable` e `applyDecision` ficam em `server/etapas-engine.ts`. O JSON estrito mantém formatos válidos sem versão ou v1; v2 admite `decision` coerente com os vereditos (`approved`, `correction`, `evidence` com `needsPages`). O backend determina configuração, obsolescência e falhas de protocolo/transporte. `maxEvidenceCollections` = **2** sem ganho, `maxInvalidReviews` = **3**, `maxTransportErrors` = **3**; **0 seleciona o padrão** nesses três casos. Valem na tarefa clássica e nos limites de fila/objetivo (vale o menor limite explícito). Continua o teto E04 de seis complementos. `maxCorrections`, `maxNoProgress` e `maxCycles` mantêm a semântica anterior de zero. Os limites novos aparecem junto dos campos existentes.

`progressKey` usa etapa, critérios pendentes, hashes relevantes, comandos e casos/saídas normalizados, sem IDs de execução, relógio, justificativas, logs ou relatórios. `reportedUsage` contabiliza planner, executor, reviewer, auditor e verifier por deltas de snapshots cumulativos. Eventos distinguem nova tentativa, ciclo, retomada, reparo, repetição de validação e nova coleta; a renovação conserva o motivo anterior.

**Invalidação:** a pegada registra leituras demonstradas por citações, arquivos alterados segundo o inventário, contratos exportados pela adjacência do plano v1, comandos, casos e versões. Não há telemetria de todas as leituras internas do modelo. Mudança sem atribuição segura ou de configuração geral amplia a revalidação. Dependentes transitivos e integração voltam a esperar; sem uso concreto do arquivo, revalidam sem nova implementação. Não há reutilização entre etapas. Para repetir uma prova isolada, os demais resultados devem pertencer à mesma etapa e revisão integral. A chave de progresso nunca substitui a identidade do workspace.

**Ajustes em `tests/scheduler.test.ts`:** `completeActive` acrescenta o marcador apenas no modo real. Os quatro testes que antes encerravam com prosa e falharam na primeira execução foram:

1. `execucao unica: ticks concorrentes criam/enviam uma vez e so uma tarefa roda por vez` — também confere o resultado persistido com marcador.
2. `prioridade: maior primeiro; empate desempata pela mais antiga` — cada conclusão libera a próxima tarefa.
3. `validacao aprovada conclui; validacao reprovada falha com a saida salva` — o marcador não supera uma validação reprovada.
4. `inspect falhando preserva a sessao e nao conclui nem reenvia` — a resposta após recuperar a conexão confirma a conclusão.

`cancelamento durante a validacao aborta o comando e confirma cancelled` usa a mesma resposta simulada; o cancelamento continua prevalecendo. `modo demo nao executa comando de validacao` continua recebendo prosa.

**Verificação E05:** `npm.cmd run check` e `git diff --check` passaram. `npx.cmd tsx --test tests/etapas-e05.test.ts tests/etapas-e01.test.ts`: **26/26** (22 novos + 4 da E01). `npx.cmd tsx --test tests/supervised.test.ts tests/etapas-e03.test.ts tests/etapas-e04.test.ts tests/verifier.test.ts`: **60/60**. `npm.cmd test`: **222/222**, zero falhas, cancelamentos, ignorados ou pendentes.

**Passagem para E06:** o despacho permanece sequencial. Ao evoluir para paralelismo, preservar dono/reserva, isolamento por etapa e revisão, consumo cumulativo, votos e invalidação transitiva. Após todas as aprovações, o objetivo continua pausado para auditoria final futura.

## E06 — reservas e dupla de leitura

**Escopo medido:** `tests/etapas-e06.test.ts` conta chamadas dentro de `Fake.sendText`, com barreira liberada pelo teste quando ambas entraram. Pico **2 leituras** em sessões distintas (`peer` e `lead` da mesma etapa), **1 executora** por workspace. Pico de leitura **1** com limite 1, fila legada ou recusa 409. O teste de E1/E3 prontas verifica as reservas de leitura compatíveis no coordenador; o supervisor mantém uma etapa ativa e só sobrepõe as duas revisões dessa etapa. E2 aguarda a aprovação de E1. Não há isolamento descartável de worktrees/cópias, declaração de escopos de escrita nem integração serial de alterações isoladas: executoras e comandos continuam sequenciais, mesmo entre etapas independentes.

| Fronteira | Regra e prova |
| --- | --- |
| Cadastro | `readConcurrency` inteiro de 1 a 4, exclusivo de `staged`. A rota grava **2** quando omitido no cadastro novo. Ausência no SQLite significa **1**, sem preencher filas antigas. O teto 3 ou 4 não cria revisores extras. |
| Reserva | `SupervisedStore.beginReservation/finishReservation` usam `Store.transaction` (`BEGIN IMMEDIATE`). Conferem dono do projeto, objetivo, estado, dependências, revisão e compatibilidade. Escrita exclui qualquer outra reserva; leituras simultâneas exigem o mesmo hash. Não há expiração por relógio. |
| Orçamentos | Para fila e objetivo separadamente: consumo reportado + soma das estimativas ativas + nova estimativa ≤ limite positivo. Tempo usa milissegundos decorridos desde o início + soma dos tempos reservados. Por despacho novo: `ceil((caracteres do prompt + entrega)/4) + 1024` tokens, US$ 0,01 e 30 s. São estimativas de admissão, não preços ou garantias do provedor. Legadas reservam exclusão com estimativa zero e preservam os limites de consumo anteriores. Se só uma leitura couber, tenta a via serial; se nem ela couber, pausa antes de criar a sessão. |
| Despacho e decisão | Uma captura de revisão, páginas e provas, hash SHA-256 e dois IDs derivados dos contadores E03. Cada sessão sem ferramentas persiste seu próprio progresso. O backend aguarda ambas, reconfere a captura e aplica as decisões E03/E05 em uma transação. Complemento do `peer` descarta o resultado antecipado do `lead`; consumo das duas sessões permanece contabilizado. |
| Interrupções | Pausa global, cancelamento, mudança de arquivos ou provas na barreira tornam ambos os votos obsoletos. Recusa explícita 409 ao criar/enviar aguarda o outro revisor e reconcilia os mesmos IDs em série. Outros erros de criação/envio da dupla pausam após reconciliação. Ao reiniciar, o dono sucessor inspeciona as sessões persistidas; atividade inclui jobs descendentes. Uma sessão ativa conserva a reserva. |

**Verificação E06:** `npm.cmd run check` e `git diff --check` passaram. `npx.cmd tsx --test tests/etapas-e06.test.ts tests/etapas-e05.test.ts`: **39/39** (17 novos + 22). `npx.cmd tsx --test tests/etapas-e03.test.ts tests/etapas-e04.test.ts tests/supervised.test.ts`: **54/54**. `npm.cmd test`: **239/239**, zero falhas, cancelamentos, ignorados ou pendentes.

**Passagem para E07:** apresentar o limite configurado e distinguir a dupla em andamento (`reviewPair`) da etapa ativa. A aprovação final das etapas continua pausando para a futura auditoria E08.

## E07 — painel, Telegram e relatório

Implementados: criação staged como uma única fila idempotente; opção de pausar para conferir o plano; resumo e detalhe sanitizado por etapa; revalidação e correção de comandos com fechamento de dependências; recuperação de evidência sem repetir executor; alertas Telegram após commit; relatório com votos, pausas, consumo e provas. O painel distingue etapa ativa e dupla em andamento, oferece links para etapas bloqueadas e mantém cartões responsivos.

**Verificação:** `npm.cmd run check` passou. Os sete testes E07 passaram antes da adição das provas E08. A revisão independente inicial apontou um bloqueio alto: revalidação durante auditoria final podia manter `finalAudit` e ignorar a dupla. A recuperação agora invalida os pareceres e volta à fase de execução; o Muse confirmou que esse bloqueio específico foi resolvido e não apontou novo bloqueio E07.

## E08 — auditoria final e compatibilidade (parcial)

Foi identificado que as etapas aprovadas pausavam, mas não havia caminho para solicitar auditoria global. A ação `audit` agora inicia a suíte global e as auditorias técnica/às cegas existentes, sem marcar o objetivo concluído nem liberar o próximo arquivo antes do parecer do backend. A auditoria final usa o plano persistido e, se pausada para corrigir comando ou revalidar, invalida os pareceres finais antes de retornar ao modo por etapas.

**Verificação parcial:** os testes E08 cobrem auditorias técnica/às cegas com suíte válida, reprovação global direcionada (T20), alteração ao solicitar auditoria, alteração durante auditoria e alteração antes/entre comandos da suíte. E08 direcionado: 5/5. E05 + E07: 30/30.

**Pendências para não declarar missão completa:** a suíte integral e o build temporário passaram; falta a revisão final do Muse após a última alteração da fila. T20 passou. O teste global agora mantém um próximo objetivo real `pending` e só o inicia após auditorias e suíte; ainda falta executar E1–E4 inteiras e combinar a promoção com restart/falha numa única missão staged. Matriz T01–T26 com cobertura parcial explícita em `docs/etapas-resultado.md`.

**E08 — nova rodada:** adicionados testes do ciclo de auditoria técnica + às cegas com suíte global aprovada, reprovação que reabre E2 e bloqueia E4, e mudança de revisão ao retomar auditoria que invalida os pareceres e volta ao DAG. A reconciliação após alteração de workspace agora encerra o estado `finalAudit`; o backend também não aceita conclusão se as etapas tiverem sido reabertas. Cinco testes E08 direcionados passaram; o caso de mudança entre comandos usa dois comandos globais.

**Limitações ainda abertas:** auditoria final que encontra nova omissão não cria etapa/versiona o DAG; T26 ainda não simula a execução integral E1–E4 e recuperação/restart numa única sequência; não há comparação integral de eficiência/30 seeds da missão. O Muse confirmou resolvido o bloqueio alto de mudança de revisão durante a suíte global e aprovou a guarda fail-closed mais recente.

**Revisão de consistência adicional:** mudança de revisão ao pedir auditoria, durante `testing`, `auditing` ou `blind`, ou ao retomar chama reconciliação, invalida os pareceres finais e retorna a `executing` quando reabre alguma etapa. O backend confere novamente que todas as etapas continuam aprovadas antes de concluir. Os pareceres anteriores são preservados com estado `invalid`. Re-revisão do Muse pendente.

**Validação consolidada final desta rodada:** `npm.cmd run check` passou; `npm.cmd test` **252/252** (0 falhas, cancelados, ignorados ou pendentes); `git diff --check` passou; `npx.cmd vite build --outDir C:\Users\andrey\AppData\Local\Temp\opencode\etapas-build-final3` passou sem tocar o `dist/` ativo. Build e testes são locais/determinísticos. Smoke real e serviço em uso não foram executados.

Após permitir anexar o próximo Markdown individualmente à fila staged, a revisão independente do Muse não encontrou bloqueio novo: um objetivo pendente não toma a posse do workspace; a aprovação final libera somente depois da auditoria. A interface agora oculta edição global dos comandos quando já há plano congelado, evitando ação que a API recusaria.

Validação após esse delta: check passou, `npm.cmd test` 252/252, diff check passou, build Vite em `C:\Users\andrey\AppData\Local\Temp\opencode\etapas-build-final4` passou. A missão segue com T26 parcial e omissão final sem etapa versionada.
