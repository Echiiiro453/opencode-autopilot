# Demonstração local: E1–E4

Use este arquivo somente em um workspace descartável. O plano deve agrupar os quatro itens em etapas e manter E4 dependente de E2 e E3.

## E1 — Leitura

Preserve este arquivo e crie um resumo rastreável do objetivo.

## E2 — Imagem

Adicione um recurso PNG válido e documente sua dimensão. Não substitua a imagem por vídeo.

## E3 — Vídeo

Adicione um manifesto de vídeo de exemplo e mantenha a imagem de E2 sem alteração.

## E4 — Integração

Confira imagem, manifesto e resumo juntos. Esta etapa depende de E2 e E3.

## Comandos sugeridos

Cadastre os comandos no formulário; o Markdown não os autoriza por conta própria. Para TAP:

```text
integracao | tap | node --test --test-reporter=tap tests/integration.test.js
```

O parser TAP precisa imprimir casos nomeados, por exemplo `ok 1 - integra imagem e manifesto`. O backend exige exit code zero e ao menos um caso reconhecido e aprovado. Ajuste caminho e comando ao projeto descartável; não execute exemplos contra uma fila real sem revisão.
