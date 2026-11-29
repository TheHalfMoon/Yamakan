/**
 * The software bill of materials Yamakan ships (CycloneDX 1.5): every runtime npm package, from
 * the lockfile alone (so it is the same on every machine), and the vendored FFmpeg build's
 * files with the SHA-256 its pinned list gives; FFmpeg and libass by their versions, Blender as
 * the pinned build Yamakan runs and does not pass on, and the native helper `yamakan-procd`
 * (MPR-209). Each is read from a file in the tree: BUILD.json, BLENDER_PIN and Cargo.toml. The random serial number and the time npm adds
 * are left out, so the same lockfile always makes the same file.
 *
 *   node scripts/sbom.mjs          writes docs/evidence/sbom/yamakan-runtime.cdx.json
 *   node scripts/sbom.mjs --check  fails if that file is not what the lockfile makes now
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BLENDER_PIN } from "../core/blender/runtime.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(
  ROOT,
  "docs",
  "evidence",
  "sbom",
  "yamakan-runtime.cdx.json",
);
const VENDOR = path.join(ROOT, "vendor", "ffmpeg-win64-r8");
const PACKAGE = JSON.parse(
  readFileSync(path.join(ROOT, "package.json"), "utf8"),
);

function npmSbom() {
  // Fixed arguments only. npm is a .cmd on Windows, which Node runs only through a shell.
  const text = execFileSync(
    "npm",
    [
      "sbom",
      "--sbom-format",
      "cyclonedx",
      "--omit",
      "dev",
      "--package-lock-only",
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      shell: process.platform === "win32",
    },
  );
  return JSON.parse(text);
}

function vendored() {
  const sums = readFileSync(path.join(VENDOR, "SHA256SUMS"), "utf8").replace(
    /\r\n/g,
    "\n",
  );
  return sums
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const match = /^([a-f0-9]{64}) \*?(\S+)$/.exec(line.trim());
      if (!match) throw new Error(`SHA256SUMS line not understood: ${line}`);
      const [, hash, name] = match;
      return {
        type: "file",
        "bom-ref": `file:vendor/ffmpeg-win64-r8/${name}`,
        name: `vendor/ffmpeg-win64-r8/${name}`,
        // Its files have several licences (FFmpeg GPL-3.0-or-later, zlib, libpng, brotli MIT,
        // the GCC runtime exception...): none is claimed here for any one of them.
        description:
          "A file of the vendored FFmpeg 7.1.5 build; licences in vendor/ffmpeg-win64-r8/README.md.",
        hashes: [{ alg: "SHA-256", content: hash }],
      };
    });
}

const BUILD = JSON.parse(readFileSync(path.join(VENDOR, "BUILD.json"), "utf8"));
const GPL3 = [{ license: { id: "GPL-3.0-or-later" } }];

// The vendored FFmpeg build and the libass in it, by the versions BUILD.json records, with the
// hashes of their sources; the build's own files are the vendored file components.
function versioned(files) {
  const ffmpeg = {
    type: "application",
    "bom-ref": "ffmpeg",
    name: "ffmpeg",
    version: BUILD.ffmpegVersion,
    // As vendor/ffmpeg-win64-r8/README.md states for this build (--enable-gpl --enable-version3).
    licenses: GPL3,
    hashes: [{ alg: "SHA-256", content: BUILD.sources.ffmpeg.sha256 }],
    properties: [
      {
        name: "yamakan:source-signed-by",
        value: BUILD.sources.ffmpeg.signedBy,
      },
      { name: "yamakan:built-on", value: BUILD.host },
    ],
  };
  const libass = {
    type: "library",
    "bom-ref": "libass",
    name: "libass",
    version: BUILD.libassVersion,
    // Its own licence; FFmpeg's other libraries keep theirs, in notices/ffmpeg-win64-r8-NOTICE.txt.
    licenses: [{ license: { id: "ISC" } }],
    hashes: [{ alg: "SHA-256", content: BUILD.sources.libass.sha256 }],
  };
  const cargo = readFileSync(
    path.join(ROOT, "native", "procd", "Cargo.toml"),
    "utf8",
  );
  const field = (name) =>
    new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, "m").exec(cargo)?.[1];
  const procd = {
    type: "application",
    "bom-ref": "yamakan-procd",
    name: field("name"),
    version: field("version"),
    licenses: [{ license: { id: field("license") } }],
    description:
      "Yamakan's native helper that starts and confines media workers.",
  };
  const blender = {
    type: "application",
    "bom-ref": "blender",
    name: "blender",
    version: BLENDER_PIN.version,
    licenses: GPL3,
    hashes: [{ alg: "SHA-256", content: BLENDER_PIN.zipSha256 }],
    properties: [
      { name: "yamakan:commit", value: BLENDER_PIN.commit },
      // The person installs it; Yamakan does not pass it on.
      { name: "yamakan:distribution", value: "not-redistributed" },
    ],
  };
  return {
    components: [ffmpeg, libass, procd, blender],
    dependencies: [
      {
        ref: "ffmpeg",
        dependsOn: ["libass", ...files.map((f) => f["bom-ref"])].sort(),
      },
    ],
  };
}

// The same input makes the same bytes: no serial, no time, components in one order.
function normalise(bom) {
  const { serialNumber: _serial, ...rest } = bom;
  const { timestamp: _time, ...metadata } = rest.metadata ?? {};
  // npm names the top component after the folder the checkout is in; every clone and CI
  // would differ. It is named from package.json, as its purl already is.
  if (metadata.component) metadata.component.name = PACKAGE.name;
  // The npm version alone would make a Node upgrade look like a dependency change.
  if (Array.isArray(metadata.tools))
    metadata.tools = metadata.tools.map(({ version: _v, ...tool }) => tool);
  const files = vendored();
  const extra = versioned(files);
  const components = [
    ...(rest.components ?? []),
    ...files,
    ...extra.components,
  ].sort((a, b) =>
    String(a["bom-ref"] ?? a.purl ?? a.name).localeCompare(
      String(b["bom-ref"] ?? b.purl ?? b.name),
    ),
  );
  const dependencies = [...(rest.dependencies ?? []), ...extra.dependencies]
    .map((d) => ({ ...d, dependsOn: [...(d.dependsOn ?? [])].sort() }))
    .sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
  return { ...rest, metadata, components, dependencies };
}

export { OUT as SBOM_PATH };
export const makeSbom = () =>
  JSON.stringify(normalise(npmSbom()), null, 2) + "\n";

const run =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const made = run ? makeSbom() : "";
if (!run) {
  // Imported: only its functions.
} else if (process.argv.includes("--check")) {
  let committed = "";
  try {
    committed = readFileSync(OUT, "utf8").replace(/\r\n/g, "\n");
  } catch {}
  if (committed !== made) {
    console.error(
      `${path.relative(ROOT, OUT)} is not what the lockfile and the vendored list make now. Run: npm run sbom`,
    );
    process.exit(1);
  }
  console.log(`SBOM matches: ${path.relative(ROOT, OUT)}`);
} else {
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, made);
  const count = JSON.parse(made).components.length;
  console.log(`Wrote ${path.relative(ROOT, OUT)} (${count} components).`);
}
