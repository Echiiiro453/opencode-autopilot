import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../server/validator";

test("validação distingue sucesso, falha e interrupção de um comando real", { timeout: 15_000 }, async () => {
  const node = `"${process.execPath}"`;
  const success = await validate(`${node} -e "console.log('evidencia-ok')"`, process.cwd(), new AbortController().signal);
  assert.equal(success.ok, true);
  assert.match(success.output, /evidencia-ok/);

  const failure = await validate(`${node} -e "console.error('teste-falhou'); process.exit(2)"`, process.cwd(), new AbortController().signal);
  assert.equal(failure.ok, false);
  assert.match(failure.output, /teste-falhou/);
  assert.match(failure.output, /Código de saída: 2/);

  const cancelled = await validate(`${node} -e "setInterval(() => {}, 1000)"`, process.cwd(), AbortSignal.timeout(250));
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.output, /interrompido/);
});
