# Arquitetura do MVP

```mermaid
flowchart LR
    U[Usuário] --> UI[Painel React]
    UI -->|HTTP JSON| API[API Express]
    API --> DB[(SQLite / WAL)]
    API --> S[Scheduler]
    S --> DB
    S --> G[Limites e watchdog]
    G --> A[Adapter]
    A --> DEMO[Simulador]
    A --> OC[OpenCode V2]
    OC --> P[Provedores configurados no OpenCode]
    S --> V[Validação determinística]
    DB --> SSE[Snapshots SSE]
    SSE --> UI
```

## Decisões

**Uma sessão por vez.** O primeiro marco concentra-se em persistência e recuperação antes de adicionar concorrência e isolamento.

**API oficial por meio de cliente tipado.** `@opencode/client` fornece os contratos; `Service.discover()` reaproveita a autenticação do serviço local. Não há um segundo framework de agentes.

**SQLite como fonte de estado.** A configuração de pausa global, os IDs da sessão e da mensagem, os limites e os resultados sobrevivem ao processo. O banco impede dois supervisores locais simultâneos por meio de uma trava de proprietário.

**Intenção antes do efeito externo.** O scheduler persiste IDs e estado de envio antes de chamar o OpenCode. Ao recuperar, consulta a mesma sessão. Um envio incerto solicita interrupção e não dispara outro prompt.

**Cancelamento em duas etapas.** O pedido é persistido imediatamente. Só após interromper a sessão, cancelar os jobs registrados e observar inatividade a tarefa recebe seu estado final.

**Testes fora do agente.** O comando cadastrado — ou descoberto no workspace na autonomia total — roda fora da sessão e o código de saída determina o resultado da validação. O texto do agente é evidência informativa, não prova de correção.

**Autonomia total por padrão.** Cada tarefa carrega `autonomy: "full" | "supervised"` (registros antigos migram para `full`). No modo total, o scheduler resolve permissões/formulários da própria sessão, envia ciclos de continuação/reparo/nudge para a mesma sessão (IDs de prompt determinísticos por ciclo), descobre a validação do workspace e recoloca falhas recuperáveis na fila com backoff e contexto. Ciclos usam `maxCycles` (fallback para `maxAttempts` em registros antigos); tokens/custo acumulam entre tentativas. Zero desativa o limite correspondente de tempo, inatividade, tokens, custo, tentativas ou ciclos. Erro de configuração e limites positivos atingidos não são ignorados. O prompt mantém as fronteiras de push/deploy/publicação/compras/permissões de conta.

**Edição e retomada.** `POST /api/tasks/:id/limits` altera somente limites, inclusive durante execução e validação, preservando contadores e sessão. O temporizador de validação é reprogramado conforme o prazo atualizado; zero remove o timeout. `POST /api/tasks/:id/resume` retoma uma sessão pausada confirmada com os limites salvos e novo prazo; `/resume-long` aplica 8h/100 novos ciclos/sem teto de tokens, preservando custo. Retomada ocupa o mesmo lock do tick, revalida o estado depois de operações assíncronas e respeita cancelamento concorrente.

**Etapas encadeadas.** Uma nova tarefa pode carregar `dependsOnTaskId` de uma tarefa existente do mesmo modo. A fila só libera a etapa quando a predecessora está `completed`; prioridade não supera dependência. O resultado público anterior é capturado em `previousTaskContext` no lançamento. Sessões e limites são próprios por etapa, a dependência persiste no SQLite e uma etapa bloqueada não impede tarefas independentes.

**Reconciliação por consulta.** O ciclo consulta o estado durável do OpenCode em vez de depender exclusivamente de eventos transitórios. O painel recebe snapshots por SSE e, ao reconectar, lê o estado atual completo.

## Garantias e fronteiras

| Situação | Comportamento |
|---|---|
| Reinício durante uma sessão | Recupera os IDs e acompanha a execução existente |
| Falha de rede após envio | Não reenvia à mesma sessão; reconcilia a interrupção e, na autonomia total, agenda nova tentativa com backoff |
| Cancelamento durante uma consulta | Preserva a intenção e impede conclusão/validação concorrente |
| Limite de orçamento/tempo | Solicita pausa; não inicia outra tarefa até confirmar inatividade |
| Inatividade (autonomia total) | Envia empurrão de continuação à mesma sessão; só pausa quando os ciclos acabam |
| Validação reprovada (autonomia total) | Envia a saída como reparo à mesma sessão e revalida; ciclos esgotados caem para retry/falha |
| Validação interrompida por reinício | Não repete o comando; autonomia total recoloca na fila, supervisionada pausa tarefa e fila |
| Nova tentativa | Arquiva o checkpoint anterior e cria nova sessão, dentro do máximo; automática com backoff ou manual |
| Modelo aguarda permissão | Autonomia total aprova uma vez (auditado); supervisionada espera decisão no painel |
| Modelo aguarda formulário/pergunta | Autonomia total responde com defaults/primeira opção ou cancela ação externa instruindo decidir; supervisionada espera o usuário |

A execução real herda o ambiente e as permissões do OpenCode. A restrição de cadastro de pastas e as instruções do prompt não substituem containers ou outro isolamento de ferramentas. A supervisão de processos cobre os validadores locais e os jobs registrados pelo OpenCode; processos independentes iniciados fora desses mecanismos não são um sandbox gerenciado.

Os limites de tokens/custo são observacionais e acumulados entre tentativas da mesma tarefa. Orçamentos entre subtarefas, concorrência, worktrees, Telegram e decomposição de objetivos são os próximos marcos descritos no README.

## Experiência de uso real

O painel consulta os modelos e agentes no escopo da raiz autorizada. Somente identificadores e nomes públicos são retornados ao navegador; configurações de provedores e credenciais permanecem no backend/OpenCode.

Cada tarefa pode selecionar o modelo e o agente orquestrador, os subagentes para delegação (`subagents`, validados contra o catálogo `subagent`/`all` do OpenCode) e o paralelismo máximo (`maxParallelSubagents`, 1–8). A delegação é nativa do OpenCode: o prompt inicial instrui o orquestrador a delegar somente partes independentes aos subagentes escolhidos, integrar e verificar o resultado; o scheduler continua acompanhando uma sessão principal por vez. O detalhe da sessão exibe mensagens públicas e diffs, sem incluir conteúdo de raciocínio interno. Respostas a permissões são verificadas contra o ID da sessão e do pedido antes do envio ao OpenCode.

O iniciador Windows compila o painel, detecta uma instância compatível e abre o navegador. O diagnóstico verifica o serviço, o modelo e a configuração sem enviar prompts. Há um teste de integração explícito (`smoke:real -- --run`) que chama o modelo, cria um arquivo em pasta descartável e verifica seu conteúdo.
