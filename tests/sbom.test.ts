// MPR-209: the SBOM names FFmpeg, libass, Blender and yamakan-procd by the versions the tree pins,
// and it is what the generator makes now.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { BLENDER_PIN } from "../core/blender/runtime.ts";
import { makeSbom } from "../scripts/sbom.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");
const bom = JSON.parse(read("docs/evidence/sbom/yamakan-runtime.cdx.json"));
const byRef = (ref: string) =>
  bom.components.find((c: { "bom-ref"?: string }) => c["bom-ref"] === ref);
const licence = (c: { licenses: { license: { id: string } }[] }) =>
  c.licenses.map((l) => l.license.id);

test("the SBOM names FFmpeg and libass by the build's own record", () => {
  const build = JSON.parse(read("vendor/ffmpeg-win64-r8/BUILD.json"));
  const ffmpeg = byRef("ffmpeg");
  const libass = byRef("libass");
  assert.equal(ffmpeg.version, build.ffmpegVersion);
  assert.equal(ffmpeg.version, "7.1.5");
  assert.deepEqual(licence(ffmpeg), ["GPL-3.0-or-later"]);
  assert.equal(ffmpeg.hashes[0].content, build.sources.ffmpeg.sha256);
  assert.equal(libass.version, build.libassVersion);
  assert.equal(libass.version, "0.17.3");
  assert.deepEqual(licence(libass), ["ISC"]);
  assert.equal(libass.hashes[0].content, build.sources.libass.sha256);
  // Every vendored file is linked to the build it is of.
  const files = bom.components
    .filter((c: { type: string }) => c.type === "file")
    .map((c: { "bom-ref": string }) => c["bom-ref"]);
  assert.ok(files.length > 2);
  const linked = bom.dependencies.find(
    (d: { ref: string }) => d.ref === "ffmpeg",
  );
  assert.deepEqual(linked.dependsOn, ["libass", ...files].sort());
});

test("Blender is named as the pinned build, not passed on, and the helper by its Cargo.toml", () => {
  const blender = byRef("blender");
  assert.equal(blender.version, BLENDER_PIN.version);
  assert.equal(blender.hashes[0].content, BLENDER_PIN.zipSha256);
  assert.deepEqual(licence(blender), ["GPL-3.0-or-later"]);
  const props = Object.fromEntries(
    blender.properties.map((p: { name: string; value: string }) => [
      p.name,
      p.value,
    ]),
  );
  assert.equal(props["yamakan:commit"], BLENDER_PIN.commit);
  assert.equal(props["yamakan:distribution"], "not-redistributed");
  const cargo = read("native/procd/Cargo.toml");
  const field = (name: string) =>
    new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, "m").exec(cargo)?.[1];
  const procd = byRef("yamakan-procd");
  assert.equal(procd.name, field("name"));
  assert.equal(procd.version, field("version"));
  assert.deepEqual(licence(procd), [field("license")]);
});

test("the committed SBOM is what the generator makes from the lockfile and the pins", () => {
  assert.equal(
    read("docs/evidence/sbom/yamakan-runtime.cdx.json").replace(/\r\n/g, "\n"),
    makeSbom(),
  );
});
