// The notebook metadata kept for a run by hand names no Kaggle account (identity inventory ID-15):
// a person puts their own username in place of the placeholder, and Yamakan's own runs write their
// metadata from YAMAKAN_KAGGLE_USERNAME.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import test from "node:test";

const ROOT = "scripts/kaggle";

test("the kept notebook metadata is private and names no account", () => {
  const folders = readdirSync(ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => `${ROOT}/${d.name}/kernel-metadata.json`)
    .filter((f) => existsSync(f));
  assert.ok(folders.length >= 1);
  for (const file of folders) {
    const metadata = JSON.parse(readFileSync(file, "utf8"));
    assert.match(metadata.id, /^YOUR_KAGGLE_USERNAME\/[a-z0-9-]+$/, file);
    assert.equal(metadata.is_private, true, file);
  }
});
