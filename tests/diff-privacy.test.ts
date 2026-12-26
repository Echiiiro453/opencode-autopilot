import assert from "node:assert/strict";
import { test } from "node:test";
import { filterPublicDiffs as adapterFilterPublicDiffs } from "../server/adapter";
import { filterPublicDiffs, projectDiffs } from "../server/opencode-public";
import {
  buildVerifierPrompt,
  validateReferences,
  verifierEvidence,
  type VerifierBundle,
} from "../server/verifier";

const SECRET = "SEGREDO_FICTICIO_774";
const CODE = "CODIGO_VISIVEL_774";

function bundle(patch: Partial<VerifierBundle> = {}): VerifierBundle {
  return {
    objective: "Conferir a mudança",
    instructions: "",
    result: "feito",
    validationCommand: "",
    validationOutput: "passou",
    revision: "rev-1",
    diffsTruncated: false,
    diffs: [{ file: "src/a.ts", patch: `@@ -1 +1 @@\n+${CODE}` }],
    ...patch,
  };
}

function approvalFor(data: VerifierBundle, path = "src/a.ts", quote = CODE) {
  const page = verifierEvidence(data).pages.find(p => p.path === path);
  assert.ok(page, `página de ${path} deveria ter sido entregue`);
  return {
    approved: true,
    justification: "Conferido",
    gaps: [],
    references: [{ path, quote, pageId: page.id }],
  };
}

test("diffs públicos: protegidos e operacionais de dados saem, código fica intacto", () => {
  const diffs = [
    { file: ".env", patch: `+TOKEN=${SECRET}`, additions: 1, deletions: 0, status: "modified" as const },
    { file: "cookies-muse.txt", patch: `+${SECRET}`, additions: 1, deletions: 0, status: "modified" as const },
    { file: "metrics_history.jsonl", patch: `+${SECRET}`, additions: 1, deletions: 0, status: "modified" as const },
    { file: "src/a.ts", patch: `@@ -1 +1 @@\n+${CODE}`, additions: 1, deletions: 0, status: "modified" as const },
    { file: "src/cookie-parser.ts", patch: "+export const parseCookie = () => true;", additions: 1, deletions: 0, status: "modified" as const },
  ];
  const result = filterPublicDiffs(diffs, ["metrics_history.jsonl", "src/a.ts"]);
  assert.equal(result.withheld, 3);
  assert.deepEqual(result.diffs.map(d => d.file), ["src/a.ts", "src/cookie-parser.ts"]);
  assert.equal(result.diffs[0].patch, diffs[3].patch, "código listado como operacional não é escondido");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${SECRET}|cookies-muse|metrics_history|\\.env`));
  assert.equal(diffs.length, 5, "entrada não é mutada");
  assert.equal(adapterFilterPublicDiffs, filterPublicDiffs);

  const views = projectDiffs(diffs, ["metrics_history.jsonl"]);
  assert.deepEqual(views.map(d => d.file), ["src/a.ts", "src/cookie-parser.ts"]);
  assert.doesNotMatch(JSON.stringify(views), new RegExp(SECRET));
});

test("api-key/private-key/.envrc: fora de diff público e do prompt do revisor; server.py fica", () => {
  const diffs = [
    { file: "api-key.txt", patch: `+api_key=${SECRET}` },
    { file: "config/PRIVATE-KEY.txt", patch: `+${SECRET}` },
    { file: "sub/.envrc", patch: `+export TOKEN=${SECRET}` },
    { file: "api%2Dkey.txt", patch: `+${SECRET}` },
    { file: "server.py", patch: `@@ -1 +1 @@\n+${CODE}  # api_key=valor_ficticio` },
  ];
  const publicResult = filterPublicDiffs(diffs);
  assert.deepEqual(publicResult.diffs.map(d => d.file), ["server.py"]);
  assert.doesNotMatch(JSON.stringify(publicResult), new RegExp(`${SECRET}|api-key|private-key|envrc`, "i"));
  assert.match(publicResult.diffs[0].patch, new RegExp(CODE), "código legítimo continua visível");
  assert.doesNotMatch(publicResult.diffs[0].patch, /valor_ficticio/, "conteúdo de código passa por redact");
  const prompt = buildVerifierPrompt(bundle({ diffs,
    result: `feito api_key=${SECRET}`, validationOutput: `falhou Bearer ${SECRET}` }));
  assert.doesNotMatch(prompt, new RegExp(SECRET));
  assert.match(prompt, new RegExp(CODE));
});

test("diffs públicos: material misto, rename inseguro, binário e caminho inválido são retidos", () => {
  const mixed = {
    file: "src/a.ts",
    patch: [
      "diff --git a/src/a.ts b/src/a.ts",
      "@@ -1 +1 @@",
      `+${CODE}`,
      "diff --git a/.env b/.env",
      "@@ -1 +1 @@",
      `+TOKEN=${SECRET}`,
    ].join("\n"),
  };
  const mixedCode = {
    file: "src/a.ts",
    patch: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n+um\ndiff --git a/src/b.ts b/src/b.ts\n@@ -1 +1 @@\n+dois",
  };
  const unsafeRename = {
    file: "src/config.ts",
    patch: [
      "diff --git a/.env b/src/config.ts",
      "similarity index 90%",
      "rename from .env",
      "rename to src/config.ts",
      "@@ -1 +1 @@",
      `+${SECRET}`,
    ].join("\n"),
  };
  const safeRename = {
    file: "src/new.ts",
    patch: [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 90%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "@@ -1 +1 @@",
      `+${CODE}`,
    ].join("\n"),
  };
  const binary = { file: "assets/logo.bin", patch: "GIT binary patch\nliteral 3\nabc" };
  const invalid = { file: "../fora.ts", patch: `+${SECRET}` };
  const headerAsContent = {
    file: "tests/fixture.ts",
    patch: "@@ -1,2 +1,2 @@\n--- comentário removido\n+diff --git a/.env b/.env",
  };
  const spaced = {
    file: "src/my file.ts",
    patch: `diff --git a/src/my file.ts b/src/my file.ts\n--- a/src/my file.ts\n+++ b/src/my file.ts\n@@ -1 +1 @@\n+${CODE}`,
  };

  const result = filterPublicDiffs([mixed, mixedCode, unsafeRename, safeRename, binary, invalid, headerAsContent, spaced]);
  assert.equal(result.withheld, 5);
  assert.deepEqual(result.diffs.map(d => d.file), ["src/new.ts", "tests/fixture.ts", "src/my file.ts"]);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET));
});

test("verificador: patch misto ou rename inseguro bloqueia sem vazar o material protegido", () => {
  for (const patch of [
    "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n+" + CODE
      + "\ndiff --git a/cookies-muse.txt b/cookies-muse.txt\n@@ -1 +1 @@\n+" + SECRET,
    "diff --git a/cookies-muse.txt b/src/a.ts\nrename from cookies-muse.txt\nrename to src/a.ts\n@@ -1 +1 @@\n+" + SECRET,
    "--- a/.env\n+++ b/src/a.ts\n@@ -1 +1 @@\n+" + SECRET,
  ]) {
    const data = bundle({ diffs: [{ file: "src/a.ts", patch }] });
    const delivery = verifierEvidence(data);
    const prompt = buildVerifierPrompt(data, delivery);
    assert.equal(delivery.counts.pending, 1);
    assert.equal(delivery.counts.waived, 0);
    assert.doesNotMatch(prompt, new RegExp(`${SECRET}|cookies-muse|\\.env`));
    assert.throws(() => validateReferences(approvalFor(bundle()), data, delivery), /pendentes/);
  }
});

test("verificador: rename seguro de código é preservado e aprovável", () => {
  const data = bundle({
    diffs: [{
      file: "src/new.ts",
      patch: "diff --git a/src/old.ts b/src/new.ts\nrename from src/old.ts\nrename to src/new.ts\n@@ -1 +1 @@\n+" + CODE,
    }],
  });
  const prompt = buildVerifierPrompt(data);
  assert.match(prompt, new RegExp(CODE));
  assert.equal(verifierEvidence(data).counts.pending, 0);
  validateReferences(approvalFor(data, "src/new.ts"), data);
});

test("verificador: operationalPaths dispensa só patch protegido elegível", () => {
  const data = bundle({
    operationalPaths: ["cookies-muse.txt", "metrics_history.jsonl", "src/a.ts"],
    diffs: [
      { file: "src/a.ts", patch: `@@ -1 +1 @@\n+${CODE}` },
      { file: "cookies-muse.txt", patch: `+${SECRET}` },
      { file: "metrics_history.jsonl", patch: `+${SECRET}` },
    ],
  });
  const delivery = verifierEvidence(data);
  const prompt = buildVerifierPrompt(data, delivery);
  assert.equal(delivery.counts.waived, 2);
  assert.equal(delivery.counts.pending, 0);
  assert.ok(delivery.omissions.every(o => o.source === "config" && o.path === "@operacional"));
  assert.match(prompt, new RegExp(CODE), "código listado como operacional continua visível");
  assert.doesNotMatch(prompt, new RegExp(`${SECRET}|cookies-muse|metrics_history`));
  validateReferences(approvalFor(data), data, delivery);
});

test("verificador: operacional misto, renomeado ou parecido não é dispensado", () => {
  const cases: VerifierBundle[] = [
    bundle({
      operationalPaths: ["cookies-muse.txt"],
      diffs: [
        { file: "src/a.ts", patch: `+${CODE}` },
        {
          file: "cookies-muse.txt",
          patch: "diff --git a/cookies-muse.txt b/cookies-muse.txt\n@@ -1 +1 @@\n+" + SECRET
            + "\ndiff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n+" + CODE,
        },
      ],
    }),
    bundle({
      operationalPaths: ["cookies-muse.txt"],
      diffs: [
        { file: "src/a.ts", patch: `+${CODE}` },
        {
          file: "cookies-muse.txt",
          patch: "diff --git a/cookies-muse.txt b/src/a.ts\nrename from cookies-muse.txt\nrename to src/a.ts\n@@ -1 +1 @@\n+" + SECRET,
        },
      ],
    }),
    bundle({
      operationalPaths: ["metrics_history.jsonl"],
      diffs: [
        { file: "src/a.ts", patch: `+${CODE}` },
        { file: "tests/metrics_history.jsonl", patch: `+${SECRET}` },
      ],
    }),
  ];
  for (const data of cases) {
    const delivery = verifierEvidence(data);
    assert.equal(delivery.counts.waived, 0);
    assert.doesNotMatch(buildVerifierPrompt(data, delivery), new RegExp(SECRET));
  }
  assert.equal(verifierEvidence(cases[0]).counts.pending, 1, "misto bloqueia");
  assert.equal(verifierEvidence(cases[1]).counts.pending, 1, "rename bloqueia");
});

test("verificador: duplicado operacional elegível não dispensa o duplicado misto", () => {
  const data = bundle({
    operationalPaths: ["cookies-muse.txt"],
    diffs: [
      { file: "src/a.ts", patch: `+${CODE}` },
      { file: "cookies-muse.txt", patch: `+${SECRET}` },
      {
        file: "cookies-muse.txt",
        patch: "diff --git a/cookies-muse.txt b/src/a.ts\nrename from cookies-muse.txt\nrename to src/a.ts\n@@ -1 +1 @@\n+" + SECRET,
      },
    ],
  });
  const delivery = verifierEvidence(data);
  assert.equal(delivery.counts.waived, 1);
  assert.equal(delivery.counts.pending, 1);
  assert.doesNotMatch(buildVerifierPrompt(data, delivery), new RegExp(SECRET));
});

test("filtro público não apaga a prova privada: verificador ainda bloqueia ou dispensa", () => {
  const raw = [
    { file: "src/a.ts", patch: `+${CODE}`, additions: 1, deletions: 0, status: "modified" as const },
    { file: "cookies-muse.txt", patch: `+${SECRET}`, additions: 1, deletions: 0, status: "modified" as const },
  ];
  const { diffs } = filterPublicDiffs(raw);
  assert.deepEqual(diffs.map(d => d.file), ["src/a.ts"]);

  const blocked = bundle({ diffs, diffsTruncated: true });
  assert.equal(verifierEvidence(blocked).counts.pending, 1);
  assert.doesNotMatch(buildVerifierPrompt(blocked), new RegExp(SECRET));

  const waived = bundle({ diffs, diffsTruncated: true, operationalPaths: ["cookies-muse.txt"] });
  assert.equal(verifierEvidence(waived).counts.waived, 1);
  assert.equal(verifierEvidence(waived).counts.pending, 0);
  validateReferences(approvalFor(waived), waived);
});

test("verificador: protegido sem dispensa bloqueia sem nomear o caminho", () => {
  const data = bundle({
    diffs: [
      { file: "src/a.ts", patch: `+${CODE}` },
      { file: "cookies-muse.txt", patch: `+${SECRET}` },
    ],
  });
  const delivery = verifierEvidence(data);
  assert.equal(delivery.counts.pending, 1);
  assert.doesNotMatch(buildVerifierPrompt(data, delivery), new RegExp(`${SECRET}|cookies-muse`));
});

test("preserva seções repetidas do mesmo arquivo, /dev/null e caminho quoted", () => {
  const sameFile = {
    file: "src/a.ts",
    patch: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n+um\ndiff --git a/src/a.ts b/src/a.ts\n@@ -2 +2 @@\n+dois",
  };
  const created = { file: "src/b.ts", patch: "--- /dev/null\n+++ b/src/b.ts\n@@ -0,0 +1 @@\n+novo" };
  const quoted = {
    file: "src/my file.ts",
    patch: 'diff --git "a/src/my file.ts" "b/src/my file.ts"\n@@ -1 +1 @@\n+' + CODE,
  };
  const symlink = {
    file: "link",
    patch: "diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+.env",
  };
  const result = filterPublicDiffs([sameFile, created, quoted, symlink]);
  assert.deepEqual(result.diffs.map(d => d.file), ["src/a.ts", "src/b.ts", "src/my file.ts"]);
  assert.equal(result.withheld, 1);
});

test("operationalPaths exige caminho exato: glob, absoluto e caixa diferente não dispensam", () => {
  for (const operationalPaths of [["cookies*"], ["*.txt"], ["C:\\proj\\cookies-muse.txt"], ["../cookies-muse.txt"], ["COOKIES-MUSE.TXT"], ["./cookies-muse.txt"], ["gateway.log"]]) {
    const data = bundle({
      operationalPaths,
      diffs: [
        { file: "src/a.ts", patch: `+${CODE}` },
        { file: "cookies-muse.txt", patch: `+${SECRET}` },
      ],
    });
    const delivery = verifierEvidence(data);
    assert.equal(delivery.counts.waived, 0, operationalPaths[0]);
    assert.equal(delivery.counts.pending, 1, operationalPaths[0]);
    assert.doesNotMatch(buildVerifierPrompt(data, delivery), new RegExp(SECRET));
  }
  const data = bundle({
    operationalPaths: ["cookies-muse.txt"],
    diffs: [
      { file: "src/a.ts", patch: `+${CODE}` },
      { file: "cookies-muse.txt", patch: `+${SECRET}` },
    ],
  });
  assert.equal(verifierEvidence(data).counts.waived, 1);
  assert.equal(verifierEvidence(data).counts.pending, 0);
  // Só os dois nomes operacionais conhecidos: outro arquivo de dados listado
  // não é dispensado nem retido do público.
  const other = bundle({
    operationalPaths: ["gateway.log"],
    diffs: [{ file: "gateway.log", patch: "+linha operacional" }],
  });
  assert.equal(verifierEvidence(other).counts.waived, 0);
  assert.match(buildVerifierPrompt(other), /linha operacional/);
  assert.equal(filterPublicDiffs(other.diffs, ["gateway.log"]).withheld, 0);
});

test("patch unificado misto sem segunda linha diff --git bloqueia e nao vaza", () => {
  const mixedUnified = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "+" + CODE,
    "--- a/.env",
    "+++ b/.env",
    "@@ -1 +1 @@",
    "+TOKEN=" + SECRET,
  ].join("\n");
  assert.equal(filterPublicDiffs([{ file: "src/a.ts", patch: mixedUnified }]).withheld, 1);
  const data = bundle({ diffs: [{ file: "src/a.ts", patch: mixedUnified }] });
  const delivery = verifierEvidence(data);
  assert.equal(delivery.counts.pending, 1);
  assert.equal(delivery.counts.waived, 0);
  assert.doesNotMatch(buildVerifierPrompt(data, delivery), new RegExp(SECRET + "|\\.env"));
  // Segunda secao unificada do mesmo arquivo continua preservada.
  const sameFile = mixedUnified.replaceAll(".env", "src/a.ts").replace("TOKEN=" + SECRET, CODE);
  assert.equal(filterPublicDiffs([{ file: "src/a.ts", patch: sameFile }]).withheld, 0);
  // Operacional com segunda secao unificada de codigo nao e dispensado.
  const operationalMixed = bundle({
    operationalPaths: ["cookies-muse.txt"],
    diffs: [
      { file: "src/a.ts", patch: "+" + CODE },
      { file: "cookies-muse.txt", patch: "--- a/cookies-muse.txt\n+++ b/cookies-muse.txt\n@@ -1 +1 @@\n+" + SECRET + "\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+" + CODE },
    ],
  });
  assert.equal(verifierEvidence(operationalMixed).counts.waived, 0);
  assert.equal(verifierEvidence(operationalMixed).counts.pending, 1);
  assert.doesNotMatch(buildVerifierPrompt(operationalMixed), new RegExp(SECRET));
});

test("waivers rejeitados: criacao, remocao, rename e misto, mesmo com evidenceExclusions", () => {
  const cases: VerifierBundle[] = [
    // Criacao operacional.
    bundle({ operationalPaths: ["cookies-muse.txt"], diffs: [
      { file: "src/a.ts", patch: "+" + CODE },
      { file: "cookies-muse.txt", patch: "new file mode 100644\n--- /dev/null\n+++ b/cookies-muse.txt\n@@ -0,0 +1 @@\n+" + SECRET },
    ] }),
    // Remocao operacional.
    bundle({ operationalPaths: ["metrics_history.jsonl"], diffs: [
      { file: "src/a.ts", patch: "+" + CODE },
      { file: "metrics_history.jsonl", patch: "deleted file mode 100644\n--- a/metrics_history.jsonl\n+++ /dev/null\n@@ -1 +0,0 @@\n-" + SECRET },
    ] }),
    // Criacao protegida com evidenceExclusions.
    bundle({ evidenceExclusions: [".env"], diffs: [
      { file: "src/a.ts", patch: "+" + CODE },
      { file: ".env", patch: "--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+TOKEN=" + SECRET },
    ] }),
    // Misto com evidenceExclusions sobre o caminho principal.
    bundle({ evidenceExclusions: ["src/a.ts"], diffs: [
      { file: "src/a.ts", patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+" + CODE + "\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n+TOKEN=" + SECRET },
    ] }),
    // Rename inseguro com evidenceExclusions sobre o destino.
    bundle({ evidenceExclusions: ["src/config.ts"], diffs: [
      { file: "src/a.ts", patch: "+" + CODE },
      { file: "src/config.ts", patch: "rename from .env\nrename to src/config.ts\n@@ -1 +1 @@\n+" + SECRET },
    ] }),
  ];
  for (const data of cases) {
    const delivery = verifierEvidence(data);
    assert.equal(delivery.counts.waived, 0);
    assert.equal(delivery.counts.pending, 1);
    assert.doesNotMatch(buildVerifierPrompt(data, delivery), new RegExp(SECRET));
  }
  // Rename seguro e criacao de codigo com evidenceExclusions: sem waiver,
  // mas o codigo continua visivel e aprovavel.
  const safeRename = bundle({ evidenceExclusions: ["src/new.ts"], diffs: [
    { file: "src/new.ts", patch: "rename from src/old.ts\nrename to src/new.ts\n@@ -1 +1 @@\n+" + CODE },
  ] });
  assert.equal(verifierEvidence(safeRename).counts.waived, 0);
  assert.equal(verifierEvidence(safeRename).counts.pending, 0);
  assert.match(buildVerifierPrompt(safeRename), new RegExp(CODE));
  const createdCode = bundle({ evidenceExclusions: ["src/novo.ts"], diffs: [
    { file: "src/novo.ts", patch: "new file mode 100644\n--- /dev/null\n+++ b/src/novo.ts\n@@ -0,0 +1 @@\n+" + CODE },
  ] });
  assert.equal(verifierEvidence(createdCode).counts.waived, 0);
  assert.match(buildVerifierPrompt(createdCode), new RegExp(CODE));
  // Modificacao protegida com evidenceExclusions segue dispensada (contrato anterior).
  const modified = bundle({ evidenceExclusions: [".env"], diffs: [
    { file: "src/a.ts", patch: "+" + CODE },
    { file: ".env", patch: "--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n+TOKEN=" + SECRET },
  ] });
  assert.equal(verifierEvidence(modified).counts.waived, 1);
  assert.equal(verifierEvidence(modified).counts.pending, 0);
});

test("nomes codificados em diff.file sao protegidos e nao dispensaveis", () => {
  for (const file of ["%2Eenv", "src/%2Eenv", "%252Eenv", "cookies%2Dmuse.txt", "src%2F.env"]) {
    const data = bundle({
      operationalPaths: ["cookies-muse.txt", "metrics_history.jsonl"],
      evidenceExclusions: [file],
      diffs: [
        { file: "src/a.ts", patch: "+" + CODE },
        { file, patch: "+" + SECRET },
      ],
    });
    const delivery = verifierEvidence(data);
    assert.equal(delivery.counts.waived, 0, file);
    assert.equal(delivery.counts.pending, 1, file);
    assert.doesNotMatch(buildVerifierPrompt(data, delivery), new RegExp(SECRET), file);
    assert.equal(filterPublicDiffs([{ file, patch: "+" + SECRET }]).withheld, 1, file);
  }
});
