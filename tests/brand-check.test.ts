import assert from "node:assert/strict";
import test from "node:test";
// prettier-ignore
// @ts-expect-error Plain .mjs modules without declarations.
import { checkBrand, idleRecords } from "../scripts/brand-check.mjs";
import { readFileSync } from "node:fs";

const brand = JSON.parse(
  readFileSync("docs/provenance/brand-terms.json", "utf8"),
);

test("brand check rejects reintroduced OpenCut product branding", () => {
  const violations = checkBrand({
    files: ["src/i18n.ts"],
    read: () => 'export const x = "Powered by OpenCut";',
    config: brand,
  });
  assert.ok(violations.some((v: string) => /OpenCut/.test(v)));
});

test("brand check rejects Darzain in product UI strings", () => {
  const violations = checkBrand({
    files: ["src/About.tsx"],
    read: () => 'export const title = "Welcome to Darzain";',
    config: brand,
  });
  assert.ok(violations.some((v: string) => /Darzain/.test(v)));
});

test("brand check rejects donor path segments under src/", () => {
  const violations = checkBrand({
    files: ["src/donors/opencut/overlap.ts"],
    read: () => "export const ok = 1;",
    config: brand,
  });
  assert.ok(
    violations.some((v: string) => /path/.test(v) && /OpenCut/i.test(v)),
  );
});

test("brand check allows NOTICE attribution content", () => {
  assert.deepEqual(
    checkBrand({
      files: ["NOTICE"],
      read: (f: string) => readFileSync(f, "utf8"),
      config: brand,
    }),
    [],
  );
});

test("brand check allows legacy darzain. command prefix literals", () => {
  assert.deepEqual(
    checkBrand({
      files: ["core/command/registry.ts"],
      read: () => 'export const LEGACY = "darzain.project.create";',
      config: brand,
    }),
    [],
  );
});

test("brand check reads workflow and script lines, quoted or not, without their comments", () => {
  const found = checkBrand({
    files: [".github/workflows/x.yml", "scripts/x.py"],
    read: (f: string) =>
      f.endsWith(".yml")
        ? "name: Powered by OpenCut\n# OpenCut in a comment is fine\n"
        : "print('ok')  # Ninerr here is a comment\n",
    config: brand,
  });
  assert.equal(found.length, 1);
  assert.match(found[0], /x\.yml contains "OpenCut"/);
});

test("brand check matches donor names in any case, except a term that says otherwise", () => {
  const read = (f: string) =>
    f === "src/a.ts"
      ? 'export const a = "opencut retime";'
      : 'export const b = "Invoke-WebRequest and invoke()";';
  const found = checkBrand({
    files: ["src/a.ts", "src/b.ts"],
    read,
    config: brand,
  });
  assert.deepEqual(
    found.map((v: string) => v.split(": ")[1]),
    ['src/a.ts contains "OpenCut"'],
  );
});

test("an open inventory item allows only its term, only in its paths", () => {
  // An item of its own, so the test does not depend on which real items are still open.
  const config = {
    ...brand,
    openInventoryItems: [
      {
        id: "ID-TEST",
        term: "OpenCut",
        paths: ["e2e/held/"],
        reason: "a test item",
      },
    ],
  };
  const read = () => 'export const s = "OpenCut runner";';
  assert.deepEqual(
    checkBrand({ files: ["e2e/held/run.ts"], read, config }),
    [],
  );
  assert.equal(
    checkBrand({ files: ["src/studio/run.ts"], read, config }).length,
    1,
  );
});

test("Invoke, as written, is a donor name", () => {
  const found = checkBrand({
    files: ["src/c.ts"],
    read: () => 'export const c = "Powered by Invoke";',
    config: brand,
  });
  assert.equal(found.length, 1);
});

test("a # inside quotes does not hide a name in a workflow or script", () => {
  const found = checkBrand({
    files: [".github/workflows/y.yml", "scripts/y.sh"],
    read: (f: string) =>
      f.endsWith(".yml")
        ? 'name: "Deploy #OpenCut"\n'
        : 'echo "Built with #OpenCut"  # a real comment\n',
    config: brand,
  });
  assert.equal(found.length, 2);
});

test("prose in README and HTML is read, not only what is in quotes", () => {
  const found = checkBrand({
    files: ["README.md", "index.html"],
    read: (f: string) =>
      f === "README.md"
        ? "Yamakan is powered by OpenCut.\n"
        : "<title>OpenCut Studio</title>\n",
    config: brand,
  });
  assert.equal(found.length, 2);
});

test("an allowance excuses only what it names, and only in its paths", () => {
  const read = () => "name: OpenCut mirror of TheHalfMoon/Darzain\n";
  assert.equal(
    checkBrand({ files: [".github/workflows/z.yml"], read, config: brand })
      .length,
    2,
    "OpenCut stays a finding, and Darzain is allowed only in README.md",
  );
  assert.deepEqual(
    checkBrand({
      files: ["README.md"],
      read: () => "Formerly `TheHalfMoon/Darzain`.\n",
      config: brand,
    }),
    [],
  );
});

test("the legacy allowances excuse only the alias shapes, not the retired name in a sentence", () => {
  const found = checkBrand({
    files: ["README.md", "src/d.ts"],
    read: (f: string) =>
      f === "README.md"
        ? "Yamakan, formerly Darzain.\n"
        : 'export const d = ["Welcome to Darzain.", "Darzain_Studio"];',
    config: brand,
  });
  assert.equal(found.length, 3, "README once, and both strings in src/d.ts");
  assert.deepEqual(
    checkBrand({
      files: ["cli/x.ts"],
      read: () =>
        'const v = process.env[`DARZAIN_${key}`]; const p = "darzain."; const q = "darzain.project.create";',
      config: brand,
    }),
    [],
  );
});

test("a record is skipped only by its path, and only with a reason", () => {
  const read = () => "# Decision\n\nWe adopted OpenCut's timeline.";
  const config = {
    ...brand,
    records: [{ path: "docs/adr/", reason: "dated decisions" }],
  };
  assert.deepEqual(
    checkBrand({ files: ["docs/adr/0001.md"], read, config }),
    [],
  );
  assert.equal(
    checkBrand({ files: ["docs/PRODUCT_VISION.md"], read, config }).length,
    1,
  );
  assert.throws(
    () =>
      checkBrand({
        files: ["docs/adr/0001.md"],
        read,
        config: { ...brand, records: [{ path: "docs/adr/" }] },
      }),
    /needs a path and a reason/,
  );
});

test("a record that excuses no scanned file is reported", () => {
  const records = [
    { path: "docs/adr/", reason: "dated decisions" },
    { path: "docs/GONE.md", reason: "a file that is not there" },
    { path: "manifest.json", reason: "a file outside the scan roots" },
  ];
  assert.deepEqual(
    idleRecords(records, ["docs/adr/0001.md", "docs/SECURITY.md"]),
    ["docs/GONE.md", "manifest.json"],
  );
});

test("the legacy-format allowance is limited to docs and specs", () => {
  const read = () => 'export const s = "Open in Legacy Darzain";';
  assert.equal(
    checkBrand({ files: ["src/ui.ts"], read, config: brand }).length,
    1,
  );
  assert.deepEqual(
    checkBrand({
      files: ["docs/MIGRATION.md"],
      read: () => "Legacy Darzain workspaces are read, never written.",
      config: brand,
    }),
    [],
  );
});
