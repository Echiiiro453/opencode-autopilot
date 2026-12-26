# Revisor e exportação de debug

## Conferir uma pausa

Abra a tarefa e confira estado, motivo da pausa e fase. Em Relatórios ou no detalhe, use **Exportar debug completo (.zip)**. O botão só consulta os dados locais; não chama o OpenCode, não executa validação e não altera geração, sessão ou consumo.

O painel oferece **Tarefa inteira** ou **Último incidente** e a opção de incluir um resumo local do serviço. Esse resumo não consulta o provedor. O relatório Markdown continua disponível separadamente.

## Leitura do pacote

- `LEIA-ME.md`: estado e limites de cobertura.
- `manifest.json`: formato, geração, faixa de sequência e tamanho/SHA-256 de cada arquivo sanitizado.
- `timeline.jsonl`: eventos estruturados em ordem; IDs `T1`/`OPn` são aliases locais ao pacote.
- `review/transport.jsonl`: operações instrumentadas de sessão, envio e consulta; `dispatch=confirmed` significa envio observado, não resultado lido.
- `review/rounds.jsonl`, `validation/runs.jsonl`, `resume/checkpoints.jsonl` e `usage.json`: projeções disponíveis sem conteúdo livre.
- `privacy.json`: campos omitidos e lacunas históricas.

O histórico detalhado começa quando a instrumentação foi instalada. Falhas antigas sem evento estruturado aparecem como indisponíveis; o exportador não deduz causa, HTTP ou operação. O arquivo omite intencionalmente prompts, respostas, conteúdo, caminhos, diffs, comandos, saídas, títulos, identificadores reais e mensagens livres. Revise o pacote antes de compartilhar.

## Fixture sintética

`npm.cmd exec tsx -- scripts/generate-debug-fixture.ts` grava um ZIP inteiramente fictício fora do repositório, em uma pasta temporária do sistema. O teste `tests/debug-export.test.ts` abre outro ZIP com leitor independente e confere entradas, hashes e ausência de marcadores privados.

## Escopo e limitações desta implementação

- No verificador clássico, a fila de contexto recupera pedidos JSON validados de até 120 IDs (inclusive em cerca JSON) e despacha lotes de no máximo 12, mantendo a mesma sessão e só aceitando aprovação após comprovar a entrega completa. O protocolo compartilhado de revisões supervisionadas continua limitado ao pedido estrito de até 12 IDs; não usa a fila de recovery.
- A telemetria nova cobre operações principais do verificador (captura, montagem de evidência/prompt, criação, envio, consulta, parse e comparação). Não cobre todas as operações do Autopilot nem instrumenta log de outro aplicativo.
- Ainda não existe modo temporário de debug detalhado com prazo, limite configurável e botão de desligar; exportação segmentada por volumes, cancelamento do download e telemetria completa de páginas/comparações também não estão implementados.
- A exportação usa limite em memória de 20 MiB. Acima dele retorna erro, sem oferecer volumes segmentados. Os ensaios de disco cheio, cancelamento, 1.000+ eventos e carga real do OpenCode não foram feitos.
- A integração é somente local. Nenhum ZIP é enviado a IA, Telegram ou serviço externo.
