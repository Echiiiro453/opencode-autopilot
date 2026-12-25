# OpenCode Autopilot

Central local para executar objetivos em sessões do OpenCode, com fila persistente, limites, checkpoints e painel web. Por padrão cada tarefa roda em **autonomia total**: o agente decide sem aguardar o usuário, permissões e formulários são resolvidos automaticamente, validação reprovada vira reparo na mesma sessão e falhas recuperáveis tentam de novo com backoff — tudo dentro dos limites de tentativas, tempo, tokens e custo da tarefa. O modo **supervisionado** continua disponível por tarefa.

**Uso local real:** uma sessão por vez, usando os modelos e as credenciais já configurados no OpenCode. O simulador continua disponível para testes.

## Usar neste computador

A instalação local está configurada em `.env`:

- **Modo:** OpenCode real.
- **Raiz dos projetos:** `E:\projetinho`.
- **Modelo padrão:** `zcode-proxy/glm-5.4`.
- **Banco real:** `data/autopilot-real.sqlite`, separado das demonstrações.

1. Mantenha o OpenCode aberto e o computador ligado.
2. Dê dois cliques em **`Iniciar Autopilot.cmd`**.
3. O painel abre em **http://127.0.0.1:4310**.
4. Clique em **Nova tarefa**, informe objetivo e projeto — ou anexe um arquivo **.md** com as instruções (com ele, o objetivo vira opcional e o conteúdo pode ser editado antes de enviar) —, escolha o modelo/agente do orquestrador (ou mantenha o padrão) e, se quiser delegação, marque os subagentes e o paralelismo máximo.
5. Mantenha **Autonomia total** (padrão) para o agente concluir sozinho, ou escolha **Supervisionada** para decidir cada permissão. Configure os limites; o comando de validação é opcional — vazio, o Autopilot descobre o teste do projeto (`npm test`, `cargo test`, `pytest` etc.).
6. Abra a tarefa para acompanhar resultado, conversa, alterações, ciclos autônomos e autorizações registradas.
7. Use **Pausar tudo** para interromper a execução. Para fechar o servidor, use **Ctrl+C** na janela do iniciador.

O iniciador instala dependências se necessário, compila o painel e reaproveita uma instância já ativa da mesma configuração. Mantenha a janela aberta durante a execução.

Para verificar o ambiente, abra **`Diagnosticar Autopilot.cmd`** ou execute `npm run doctor`. Esse diagnóstico não chama modelos e não exibe credenciais.

## Começar

Requisito: **Node.js 22.13+** com `node:sqlite` disponível. Desenvolvimento verificado em Windows, Node 26.

```powershell
npm install
npm run dev
```

Abra **http://127.0.0.1:5173**. O desenvolvimento usa o modo definido em `.env`. Em uma instalação sem `.env`, o padrão é `demo`: as tarefas terminam em aproximadamente 12 segundos, sem editar arquivos, executar comandos ou chamar modelos.

1. Clique em **Nova tarefa**.
2. Informe objetivo, pasta do projeto e limites.
3. Acompanhe os eventos e abra a tarefa para ver seu checkpoint.
4. Ao terminar, baixe o relatório em Markdown.

Para servir a versão compilada:

```powershell
npm run build
npm start
```

Painel e API em **http://127.0.0.1:4310**. `npm run open` também inicia o servidor e abre o navegador.

## Conectar ao OpenCode real

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Se `.env` já existir, edite-o diretamente para preservar sua configuração.

Edite `.env`:

```dotenv
AUTOPILOT_MODE=opencode
WORKSPACE_ROOT=E:/meus-projetos
AUTOPILOT_DB=./data/autopilot-real.sqlite
```

Mantenha o OpenCode aberto e reinicie **o Autopilot**. Sem `OPENCODE_URL`, o cliente oficial descobre o serviço local e sua autenticação com `Service.discover()`. O Autopilot não inicia nem encerra o serviço compartilhado.

Para um servidor explícito, configure `OPENCODE_URL` e, se necessário, `OPENCODE_TOKEN` (Bearer). `OPENCODE_MODEL=provider/model` é opcional; vazio usa o padrão do OpenCode. Provedores e credenciais continuam no OpenCode.

```powershell
npm run opencode:check
```

O diagnóstico cria uma sessão **vazia**, consulta os endpoints, solicita interrupção e remove apenas essa sessão. Não envia prompt nem consome IA. O contrato utilizado foi conferido com OpenCode **2.5.1** e cliente **`@opencode/client` 2.6.3**.

Por padrão, as tarefas só aceitam pastas existentes dentro de `WORKSPACE_ROOT`, verificando também o destino real de links/junctions. Com `AUTOPILOT_ANY_WORKSPACE=1` no `.env`, qualquer pasta do PC é aceita (basta digitar o caminho completo no formulário). Use primeiro um repositório descartável para experimentar a execução real.

## O que está implementado

- React responsivo: visão geral, fila, pesquisa, eventos, limites e relatórios.
- **Instruções via .md:** em **Nova tarefa**, anexe um arquivo `.md`/`.markdown` sem limite fixo de caracteres no Autopilot; o conteúdo é salvo com a tarefa, pode ser editado no formulário, entra no prompt do agente como instruções detalhadas (subordinado às fronteiras do Autopilot), aparece no detalhe e no relatório. Arquivos grandes dependem da memória disponível e da janela de contexto do modelo. Com o .md anexado, o campo Objetivo é opcional — vazio, ele é derivado do primeiro título `#` do arquivo.
- **Continuar sessão exportada do OpenCode:** em **Nova tarefa**, selecione a exportação JSON (até 64 MiB), inclusive arquivos **sem extensão** como `sessao`; não precisa renomear. O formato é validado pelo conteúdo. Aceita UTF-8 e UTF-16 com BOM do Windows. A leitura e análise rodam em um worker, com indicador de carregamento e envio bloqueado até terminar. O painel mostra título, contagem de mensagens e prévia da transcrição; o servidor extrai mensagens de usuário/assistente e resumo das ferramentas, omite raciocínio interno e saídas das ferramentas e redige padrões comuns de credenciais. A transcrição fica limitada a 100.000 caracteres e o JSON bruto não é persistido. O agente recebe o histórico para conferir o workspace e continuar o trabalho; com a exportação anexada, o Objetivo é opcional. A transcrição aparece no detalhe e no relatório.
- **Orquestração por tarefa:** escolha do modelo e do agente orquestrador entre os disponíveis no OpenCode, seleção dos subagentes para delegação (ex.: `explore`, `general`) e limite de subagentes simultâneos (1–8, padrão 3). O prompt manda o orquestrador delegar só as partes independentes, integrar e verificar o resultado; subagente desconhecido é erro de configuração, sem retry automático.
- **Trocar modelos durante a tarefa:** no detalhe da tarefa, o botão **Modelos e agentes** altera orquestrador, agente, subagentes, paralelismo e modelo verificador a qualquer momento. Modelo e agente são aplicados à sessão viva quando o OpenCode aceita a troca; subagentes e verificador valem a partir do próximo ciclo/etapa. Sessão e consumo são sempre preservados; não é possível remover modelo/agente de uma sessão ativa, apenas substituir.
- **Verificador independente (opcional):** ao escolher um **modelo verificador**, todo encerramento clássico passa por um terceiro olho: uma sessão limpa somente leitura com esse modelo recebe objetivo, instruções, resultado do executor, validação executada e diffs, e responde um veredito JSON validado pelo backend (citações literais nos arquivos, workspace inalterado). Aprovado conclui; reprovado vira ciclo de reparo na mesma sessão; veredito inválido ou falha de transporte é *fail-closed* — nova tentativa (até 3 rodadas) e, persistindo, pausa sem concluir. O consumo do verificador entra nos limites da tarefa.
- Conversa pública da sessão, alterações em diff e autorizações no painel.
- **Autonomia total por tarefa (padrão):** prompt de conclusão sem perguntas, aprovação automática de permissões (uma vez cada, auditada), resposta automática a formulários/perguntas, empurrão por inatividade, continuação quando o agente sinaliza incompleto, reparo na mesma sessão após validação reprovada e retry automático com backoff e contexto da tentativa anterior.
- API Express local e atualização do painel por SSE.
- SQLite em WAL para tarefas, checkpoints, eventos e histórico de tentativas.
- Prioridade e ordem de chegada; concorrência limitada a **uma tarefa**.
- Trava de processo por banco para impedir dois supervisores sobre a mesma fila.
- IDs de sessão e mensagem persistidos **antes** das chamadas ao OpenCode.
- Recuperação de sessões em andamento, sem reenviar objetivos.
- Interrupção individual, parada global persistente e cancelamento de jobs registrados no OpenCode.
- Limites por tarefa: duração por tentativa, inatividade, tokens e custo **acumulados entre tentativas** (retry não multiplica o orçamento).
- Tentativas automáticas limitadas com backoff (5s→60s) e contexto da falha anterior; retry manual continua disponível e zera ciclos/orçamento.
- **Longa duração:** em Nova tarefa, **Aplicar longa duração — 8 horas** configura autonomia total, `maxTokens=0` (sem teto de tokens), 100 ciclos e até 10 tentativas. Tempo pode ser ajustado até 24h por janela de execução; custo continua limitado ao valor escolhido. Tokens reportados incluem entrada e cache repetidos a cada interação e podem atingir milhões antes de completar horas de trabalho.
- **0 = ilimitado:** vale para custo, tokens, tempo, inatividade, tentativas e ciclos. O botão **Sem limites — zerar todos** configura esses seis campos em zero. O consumo continua sendo contabilizado; concluir o objetivo ou cancelar manualmente encerra normalmente. Inatividade zero desativa o temporizador de inatividade.
- **Editar limites de tarefas existentes:** no detalhe, clique em **Editar limites**, altere os valores (ou **Zerar todos — ilimitado**) e salve. Funciona na fila, em execução, validação, pausa e falha. Preserva sessão, consumo e horário inicial; o novo limite de tempo é contado desde o início da janela atual, inclusive durante a validação. Se a tarefa já parou, **Retomar sessão** continua o histórico com os limites salvos e um novo prazo de execução. Uma interrupção já solicitada precisa terminar antes de retomar.
- **Retomar por 8h:** no detalhe de uma tarefa pausada, continua na mesma sessão, com mais 8h e até 100 novos ciclos, sem teto de tokens. Preserva histórico, tentativa e consumo acumulado; não aumenta nem zera o limite de custo. Exige fila livre e interrupção confirmada. O trabalho termina quando o objetivo for concluído, mesmo antes das 8h.
- `maxCycles` controla continuações/reparos separadamente de `maxAttempts` (novas sessões). Registros antigos sem `maxCycles` conservam o limite anterior. Esgotar ciclos com `AUTOPILOT_CONTINUE` pausa com motivo explícito, em vez de declarar conclusão.
- **Etapas em sequência:** abra uma tarefa e clique em **Adicionar próxima etapa (.md ou texto)**. Anexe o segundo arquivo ou descreva o próximo objetivo. A etapa é salva na fila com `dependsOnTaskId` e só inicia após a anterior concluir com sucesso, inclusive sua validação. É possível cadastrar enquanto a primeira trabalha ou depois de concluída; repita na segunda para encadear a terceira. Falha/pausa/cancelamento da anterior mantém a seguinte aguardando, sem bloquear tarefas independentes. Cada etapa usa uma nova sessão com o resultado público da anterior como contexto, no projeto preselecionado, e possui orçamento próprio.
- **Por etapas (fila supervisionada):** selecione essa opção para cadastrar um único Markdown como objetivo e iniciar planejamento rigoroso com dupla revisão independente por entrega. O backend valida o DAG, executa comandos cadastrados e só libera dependentes depois de provas e votos válidos na mesma revisão. A pausa para conferir o plano é opcional. Depois das etapas, use **Executar auditoria final**; o próximo arquivo só pode avançar depois da suíte global e das auditorias independentes.
- Validação via comando configurado ou **descoberto no workspace**, com código de saída, saída limitada a 64 KB e interrupção da árvore de processos.
- Exportação de resultado e evidências em Markdown.
- No modo supervisionado, pedidos de permissão são autorizados uma vez ou rejeitados pelo painel e formulários são respondidos no OpenCode.

### Estados e recuperação

```text
pendente → executando → validando (opcional) → verificando (opcional) → concluída
                     ↘ pausada / falha / cancelada
pausada → decisão por fase: continuar · repetir somente a validação · repetir somente a revisão · configurar validação · nova sessão
```

Se a conexão cair, a fila aguarda reconciliação da mesma sessão. Um envio de resultado incerto não é repetido na mesma sessão: na autonomia total, depois da interrupção confirmada, a tarefa volta para a fila como nova tentativa com backoff e contexto, sem reenviar o objetivo à sessão antiga. **Liberar fila** inicia pendências; **Nova tentativa** inicia outra sessão manualmente, dentro do máximo autorizado.

### Retomada por fase (tarefa clássica pausada)

Toda pausa de tarefa clássica grava um **checkpoint versionado** (`resume`) com a fase em que parou (execução, validação, verificação, reparo, confirmação, próximas instruções), o código da causa, a identidade do executor e as provas vigentes (revisão do projeto, hash da saída de validação, resumo do comando e contadores do revisor). O checkpoint entra na mesma transação das transições e sobrevive a reinícios; registros anteriores à migração reabrem com `resume: null` e sem prova inventada.

A prévia `GET /api/tasks/:id/resume-plan` devolve a fase salva, a recomendação, os motivos legíveis e as ações disponíveis — sem criar sessão, sem rodar teste e sem alterar o projeto. A ação `POST /api/tasks/:id/resume-phase` executa a escolha com `requestId` idempotente e `expectedAttempt`/`expectedGeneration` da prévia; prévia vencida responde **409** com orientação para atualizar. `verify_only` nunca vira retry, execução de comando ou reparo silenciosamente.

- **Continuar de onde parou** executa a decisão segura da fase: entrega incompleta continua o executor na mesma sessão; entrega concluída com prova de validação válida repete somente a revisão; parecer válido reprovando vira reparo direcionado na mesma sessão, sempre com autorização explícita.
- **Repetir somente a validação** roda o comando autorizado uma vez, grava o resultado e devolve o controle ao operador; falha registra a saída sem disparar reparo por conta própria. Mudar o comando em **Configurar validação** invalida a prova antiga e exige autorização explícita do operador — comando extraído de Markdown, parecer ou arquivo do executor nunca é autorização.
- **Repetir somente a verificação** abre o revisor isolado e somente leitura com a prova atual, sem chamar o executor nem repetir validação; veto registrado pausa com o reparo disponível como ação explícita.
- **Iniciar nova sessão** é sempre escolha explícita com confirmação de impacto (a sessão atual é arquivada, a tentativa incrementa uma vez, o histórico e o consumo permanecem).
- **Retomar por 8h** continua funcionando como extensão de janela seguida da mesma decisão por fase.

Na autonomia total, pausas recuperáveis voltam sozinhas pela mesma decisão de fase: validação interrompida repete somente o comando autorizado; verificação interrompida repete somente a revisão; nunca abrem outra sessão de implementação por conta própria. Uma pausa manual nunca vira retomada automática, mesmo após reinício do serviço.

O revisor conserva os contadores (`rounds`, respostas inválidas, erros de transporte, coletas de evidência) no checkpoint: a retomada não zera o limite que pausou a tarefa. Divergência no projeto é registrada como `workspace_changed` com diagnóstico limitado e sanitizado (arquivos modificados/adicionados/removidos), distinta de `workspace_read_error`; nenhuma aprovação acontece com prova de revisão obsoleta.

A revisão retomada consome tokens próprios (exibidos separadamente) e não exige ciclos de executor restantes. O Telegram anuncia as transições confirmadas pelo banco uma vez por operação ("Revisão retomada · executor preservado", "Validação retomada"), sem conteúdo do objetivo, código ou caminhos privados.

### Estados e recuperação (detalhes)

Se a conexão cair, a fila aguarda reconciliação da mesma sessão. Um envio de resultado incerto não é repetido na mesma sessão: na autonomia total, depois da interrupção confirmada, a tarefa volta para a fila como nova tentativa com backoff e contexto, sem reenviar o objetivo à sessão antiga. **Liberar fila** inicia pendências; **Nova tentativa** inicia outra sessão manualmente, dentro do máximo autorizado.

Uma reinicialização durante validação não dispara dois comandos: a pausa grava o checkpoint por fase e a recuperação automática (autonomia total) repete somente o comando autorizado uma vez; na supervisionada, pausa a tarefa e a fila para revisão. Uma reinicialização durante a verificação preserva a referência do revisor, o resultado e as provas; a retomada repete somente a revisão, sem reutilizar a sessão antiga do revisor. Em encerramento normal, os validadores recebem cancelamento e apenas a tarefa ativa é pausada — a fila não fica pausada globalmente após o restart e, na autonomia total, a tarefa ativa é retomada automaticamente. Em encerramento forçado do processo/máquina, confira processos externos antes de liberar a fila.

Modelo ou agente desconhecido é rejeitado na criação quando o catálogo do OpenCode pode ser lido (e revalidado na execução), com o motivo específico na tarefa — esse erro de configuração não entra no retry automático. Aguardar autorização ou resposta não conta como inatividade; na autonomia total, permissão/formulário é resolvido no ciclo seguinte e inatividade vira um empurrão de continuação antes de qualquer pausa.

Os limites de tokens/custo são **observacionais**, consultados a cada ciclo (~2 s, além da latência de rede): o passo corrente do modelo pode ultrapassá-los antes da interrupção. O custo depende dos valores reportados pelo provedor, não de uma verificação de faturamento. Tokens e custo acumulam entre tentativas da mesma tarefa; a tentativa anterior permanece arquivada em SQLite.

Na autonomia total, uma sessão que termina sem comando configurado passa pela validação descoberta no workspace; se nada for descoberto, vale o protocolo do prompt (`AUTOPILOT_DONE`/`AUTOPILOT_CONTINUE`). No modo demo, inclusive os comandos de validação são simulados e não executados.

A autonomia total não autoriza push, deploy, publicação, compras nem alterações de permissões/contas: o prompt mantém essas fronteiras e os limites da tarefa continuam valendo.

### Escopo desta versão

O painel aceita apenas acesso local (`127.0.0.1`), com verificação de Host e Origin. Permissões do agente são herdadas do OpenCode. A restrição de pasta impede cadastrar projetos fora da raiz, mas **não é um sandbox para ferramentas do agente**; isolamento de execução demanda ambiente restrito.

O backend acompanha estado e consumo por consultas à API; o SSE é entre o Autopilot e o painel. O histórico registra transições do supervisor, não uma cópia integral das ferramentas/eventos internos do OpenCode.

Os diffs dependem dos snapshots disponibilizados pelo OpenCode. Em pastas sem controle de versão, a lista pode ficar vazia mesmo quando houve criação de arquivos; o resultado e a validação continuam disponíveis.

Próximas etapas do roadmap original:

- [ ] Worktrees, isolamento e sessões paralelas.
- [ ] Dependências entre tarefas e janelas de horário.
- [ ] Telegram e acesso remoto autenticado.
- [ ] Supervisor para decomposição e replanejamento limitado de objetivos.
- [ ] Orçamentos agregados entre subtarefas e provedores (entre tentativas da mesma tarefa já acumula).

## Desenvolvimento

```powershell
npm run check          # TypeScript
npm test               # testes determinísticos, sem IA
npm run build          # verificação de tipos + build do painel
npm run opencode:check # diagnóstico do serviço real, sem prompt
npm run permissions:check # verifica permissões reais, sem chamar modelo
npm run doctor         # verifica configuração, modelo e disponibilidade
```

### Verificar uma execução real

```powershell
npm run smoke:real -- --run
```

**Esse comando chama o modelo configurado.** Exige fila vazia e liberada, cria uma pasta descartável dentro de `data/smoke-real`, pede um único arquivo e verifica seu conteúdo por um comando determinístico. A tarefa e o relatório ficam no painel. Há limite de 3 minutos, uma tentativa e US$ 1 de custo reportado. O teste não altera os arquivos do aplicativo.

### Verificar o modo supervisionado com IA real

```powershell
npm run smoke:supervised -- --run [--compare]
```

Cria um projeto descartável em `data/supervised-smoke/` com banco próprio, enfileira dois objetivos (corrigir código + documentar) e acompanha o ciclo completo de planejamento, segunda leitura, execução, testes reais do backend e auditoria, com sessões distintas por etapa. `--compare` roda o mesmo objetivo no modo clássico para comparação. O relatório fica em `smoke-result.json` dentro da pasta da execução.

```text
server/
  adapter.ts      # cliente oficial V2 e simulador
  scheduler.ts    # execução, limites, checkpoints e recuperação
  supervisor.ts   # máquina de estados do modo supervisionado
  supervised-store.ts   # tabelas aditivas, fila e reserva do projeto
  supervised-protocol.ts # requisitos, parsers de teste e auditoria
  supervised-files.ts    # backup, revisões e restauração
  store.ts        # SQLite e auditoria
  validator.ts    # execução e interrupção da validação
  validation-discovery.ts # descobre o comando de teste do workspace
  opencode-public.ts    # projeções públicas, sanitização e respostas autônomas
  config.ts       # raiz do projeto, porta e versão do Node
  workspace.ts    # verificação da raiz autorizada
  app.ts          # rotas HTTP e SSE
  index.ts        # inicialização e encerramento
shared/types.ts   # contratos compartilhados
src/             # painel React
tests/           # testes do ciclo de execução
scripts/         # diagnóstico da integração
```

### API local

Ao criar uma tarefa (`POST /api/tasks`) ou uma fila (`POST /api/supervised/queues`), o operador pode informar `evidenceExclusions?: string[]`, por exemplo `"evidenceExclusions": [".env", "assets/logo.bin"]`. São até 100 caminhos relativos exatos, sem expansão de padrões. Cada dispensa de arquivo alterado fica registrada com `source: "config"` e entra na contagem `waived`. Sem dispensa, uma alteração sensível, binária, vazia ou sem fonte legível deixa evidência pendente e impede a aprovação. A dispensa não libera a leitura de segredos. O revisor só pode solicitar IDs do índice entregue.

| Método | Rota | Finalidade |
|---|---|---|
| GET | `/api/state` | Estado atual |
| GET | `/api/events` | Stream SSE de snapshots |
| POST | `/api/tasks` | Cadastrar tarefa |
| POST | `/api/tasks/:id/cancel` | Cancelar |
| POST | `/api/tasks/:id/retry` | Autorizar nova tentativa |
| POST | `/api/control/pause` | Parada global |
| POST | `/api/control/resume` | Liberar pendências |
| GET | `/api/tasks/:id/report` | Relatório Markdown |
| GET | `/api/opencode/options` | Modelos e agentes disponíveis |
| GET | `/api/tasks/:id/session` | Conversa pública, diffs e permissões |
| POST | `/api/tasks/:id/permissions/:requestID` | Autorizar uma vez ou rejeitar |

POSTs usam `Content-Type: application/json`. Configuração e segredos ficam fora dos prompts e não são enviados ao navegador.

Referências: [API V2](https://opencode.ai/docs/build/api), [cliente oficial](https://opencode.ai/docs/build/client).

Decisões e fluxo de recuperação: [docs/architecture.md](docs/architecture.md).

### Planejamento, memória e comparação de filas supervisionadas

**Diferença entre modos:** autonomia supervisionada numa tarefa clássica trata permissões/intervenções da sessão clássica. Uma fila supervisionada usa o motor de objetivos, checklist, testes e auditores. **Por etapas** é uma configuração dessa fila: um arquivo por objetivo e um DAG persistido dentro dele. Para parar de usar o modo novo, pause a fila; os registros permanecem no SQLite.

Em Por etapas, cadastre comandos no formato `ID | parser | comando` (por exemplo, `regressao | tap | node --test --test-reporter=tap tests/*.test.js`). O parser precisa reconhecer casos nomeados; saída zero sem caso aprovado, casos ignorados ou casos esperados ausentes não aprovam. Corrija configuração pendente pela tela da etapa; use **Recoletar evidências** para repetir prova sem executar o escritor ou **Revalidar etapa** para repetir validação/revisão. Após queda, confira a causa e retome; auditoria final pausada deve ser repetida ou explicitamente reaberta para correção. Modelos são configurados por papel na fila. Troca ao vivo entre votos com provedor real não foi validada nesta missão.

Exemplo importável: [examples/por-etapas-demo.md](examples/por-etapas-demo.md). Matriz T01–T26 e limitações: [docs/etapas-resultado.md](docs/etapas-resultado.md). Histórico: [docs/etapas-progresso.md](docs/etapas-progresso.md).

Ao cadastrar uma fila, escolha os modelos de planejamento, execução e auditoria. Sem seleção explícita, o planejamento usa o auditor, que por sua vez herda o executor. A conferência de cobertura usa o auditor. As filas já cadastradas mantêm a seleção anterior.

Cada novo objetivo recebe trechos dos relatórios e das notas dos três últimos objetivos concluídos na mesma fila. O limite por objetivo é de 2.400 caracteres do relatório e 1.200 das notas. Esse histórico é enviado aos modelos das etapas como contexto. As evidências continuam exclusivas da tarefa e da revisão atual.

Em **Comparar estratégias por fila**, os tokens de todas as etapas dos objetivos concluídos são divididos pelo total de requisitos obrigatórios validados, incluindo restrições. Sessões retomadas contam uma única vez. Se faltar consumo, a média fica indisponível. Compare tarefas equivalentes e confira também os objetivos pausados ou falhos, que ficam fora da média.

Todo comando obrigatório precisa de pelo menos um caso aprovado, nenhum caso falho e código de saída zero. Casos obrigatórios individuais continuam exigindo aprovação pelo nome. Uma suíte inteira ignorada bloqueia a conclusão.

### Alertas opcionais pelo Telegram

No arquivo local `.env`, defina `AUTOPILOT_TELEGRAM_TOKEN` com o token do seu bot e `AUTOPILOT_TELEGRAM_CHAT_ID` com o ID da conversa autorizada. Inicie a conversa com o bot antes de reiniciar o Autopilot. Mantenha o arquivo fora do Git. Para desativar, remova as variáveis e reinicie.

No modo OpenCode, o supervisor envia a posição na fila e o estado ao concluir, pausar ou bloquear um objetivo ou registrar falha. O texto omite nomes, código e logs. A entrega é assíncrona, sem reenvio automático. Se o Telegram falhar, a fila continua e o servidor registra um aviso.

Tarefas clássicas também geram alertas ao serem marcadas como concluídas, pausadas, canceladas ou falharem. O aviso contém apenas os primeiros oito caracteres do ID e o estado registrado; não prova que o objetivo foi cumprido. Os alertas não são comandos remotos e eventos anteriores à inicialização não são reenviados.

Também são enviados avisos de entrada em execução e validação nas tarefas clássicas, e de mudança de fase nos objetivos supervisionados (planejamento, execução, testes e revisões). Essas fases indicam o estado do processo, não uma porcentagem de trabalho concluído. Não são enviados textos do objetivo, código ou logs; a entrega continua sujeita à disponibilidade do Telegram.

### Revisão rigorosa para objetivos longos

Em **Supervisionado → Nova fila supervisionada**, confira a opção **Revisão rigorosa**. Ela vem marcada nas novas filas do painel. Filas anteriores mantêm o fluxo original. Na API, inclua `"rigorous": true` ao criar a fila para ativá-la.

1. O planejador e o modelo auditor extraem requisitos em sessões separadas. O segundo recebe o objetivo sem o plano anterior. O backend une os requisitos e remove duplicatas exatas. A conferência de cobertura procura pedidos esquecidos.
2. Cada requisito obrigatório ou restrição vira uma microtarefa, com sessão própria no mesmo projeto. A entrega da executora não valida o item. O painel mostra o ID atual e quantos itens restam na rodada.
3. Os comandos cadastrados rodam após a rodada. A auditoria técnica procura contraexemplos, testes fracos e implementações parciais.
4. Após parecer técnico favorável, uma sessão limpa recebe o original, critérios sem vereditos, código e evidências da revisão. O supervisor omite a memória, o relatório da executora e os pareceres anteriores.
5. Um veto devolve as pendências para correção e repete os testes e as auditorias. Mudanças de código entre pareceres invalidam a aprovação anterior. Só as duas aprovações na mesma revisão liberam o próximo arquivo automaticamente.

As sessões podem usar o mesmo modelo. Interpretações equivalentes com redações diferentes podem gerar trabalho repetido. Ajuste os limites da fila e do objetivo antes de iniciar. Para exigir testes sintéticos, detalhe os cenários no Markdown e cadastre o comando e o formato de saída na fila. A revisão por IA ainda pode deixar passar omissões.

### Dupla revisão por microtarefa

Em **Supervisionado → Nova fila supervisionada**, mantenha **Revisão rigorosa** e **Dupla revisão por microtarefa** marcadas. Ambas vêm selecionadas nas novas filas do painel. Filas existentes preservam sua configuração. Para criar uma fila pela API, envie `rigorous: true`, `dualReview: true` e, se desejar, `leadModel` no formato `provedor/modelo`.

A cada entrega, o backend executa o comando vinculado ao requisito de teste. O revisor técnico usa o modelo auditor. Em outra sessão, o orquestrador usa o modelo escolhido para ele ou, por padrão, o do planejador. Ambos recebem o requisito, o objetivo e os arquivos capturados pelo backend, sem acesso de escrita. O orquestrador recebe até 4.000 caracteres de suas próprias notas anteriores na fila. A justificativa do revisor e o relato da executora ficam fora do pedido ao orquestrador.

Os dois pareceres precisam aprovar a mesma versão do código e apresentar referências verificáveis. Um teste obrigatório ignorado continua bloqueando o avanço. Um veto devolve os dois pareceres à executora e consome uma rodada de correção. Se o código mudar entre pareceres, o supervisor repete a validação. Confira **Revisões por microtarefa** nos detalhes do objetivo ou no relatório exportado.

As aprovações intermediárias permitem avançar para o próximo requisito. A suíte completa e as duas auditorias globais continuam obrigatórias no fim da rodada. Cada entrega acrescenta duas sessões de leitura e pode repetir testes. Ajuste os limites de tokens, tempo e correções antes de iniciar filas extensas.
