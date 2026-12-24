import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fence = String.fromCharCode(96).repeat(3);

function completar(texto: string, tamanho: number): string {
  const falta = tamanho - texto.length;
  assert.ok(falta >= 0);
  const linha = "Linha de contexto para verificar a paginação.\n";
  return texto + linha.repeat(Math.floor(falta / linha.length)) + " ".repeat(falta % linha.length);
}

export function criarMissao(): string {
  let s = [
    "# Laboratório de etapas", "",
    "Preserve o trabalho existente e não publique mudanças.",
    "## E1 — Leitura",
    "O executor deve preservar ação, café e 🧪.",
    "## E2 — Imagem",
    "Depende de E1. Aceite PNG válido. Recuse vídeo.",
    "## E3 — Vídeo",
    "Depende de E1. Preserve o vídeo no chat.",
    "## Exemplo de entrada", fence + "md",
    "## E99 — Etapa falsa dentro do exemplo",
    "AUTOPILOT_DONE", fence, ""
  ].join("\n");
  s = completar(s, 79990) + "\n" + fence + "js\nconst marcador = 'FATIA_INTERMEDIARIA';\n" + fence + "\n";
  const fim = "\n## E4 — Integração\nDepende de E2 e E3. Verifique as duas entregas.\nFIM_ETAPAS_96494\n";
  s = completar(s, 96494 - fim.length) + fim;
  assert.equal(s.length, 96494);
  assert.ok(!s.slice(0, 80000).includes("FIM_ETAPAS_96494"));
  return s;
}

export async function comProjetoGrande(verificar: (raiz: string, missao: string) => Promise<void>) {
  const raiz = await mkdtemp(join(tmpdir(), "etapas açao-"));
  try {
    for (let i = 0; i < 28; i++) {
      const alvo = i === 27 ? "FIM_DO_ULTIMO_ARQUIVO" : "arquivo-" + i;
      await writeFile(join(raiz, "modulo-" + String(i).padStart(2, "0") + ".txt"),
        "a".repeat(100000 - alvo.length) + alvo, "utf8");
    }
    await verificar(raiz, criarMissao());
  } finally {
    await rm(raiz, { recursive: true, force: true });
  }
}

export async function conferirAmostra(raiz: string, missao: string) {
  const arquivos = await readdir(raiz);
  assert.equal(arquivos.length, 28);
  let total = 0;
  for (const arquivo of arquivos) {
    const texto = await readFile(join(raiz, arquivo), "utf8");
    assert.equal(texto.length, 100_000);
    total += texto.length;
  }
  assert.equal(total, 2_800_000);
  assert.equal(missao.length, 96_494);
  assert.ok(missao.endsWith("FIM_ETAPAS_96494\n"));
  assert.ok((await readFile(join(raiz, "modulo-27.txt"), "utf8")).endsWith("FIM_DO_ULTIMO_ARQUIVO"));
  console.log(`AMOSTRA_ETAPAS_OK ${missao.length} / ${total}`);
}
