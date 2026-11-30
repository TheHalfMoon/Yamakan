#!/usr/bin/env node
// The corresponding source of the vendored FFmpeg build (vendor/ffmpeg-win64-r8), fetched into a
// folder (MPR-209). Each source archive is held to its SHA-256 in SOURCES.json, and every vendored
// binary to the same file in the MSYS2 package of the version that built it, so the archives are
// the source of these binaries and not of others. Nothing is kept unless all of that holds; an
// archive with no pin is fetched, its hash printed, and the run fails, so a pin is set on purpose.
//
//   node scripts/vendor/ffmpeg-sources.mjs <folder>
//
// Run on GitHub's machine by .github/workflows/ffmpeg-sources.yml: the archives (about 260 MB)
// are not fetched to a person's computer, and are kept as release assets, not in Git.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const VENDOR = path.join(ROOT, "vendor", "ffmpeg-win64-r8");
const MSYS2 = "https://repo.msys2.org/mingw";

const out = process.argv[2];
if (!out) {
  console.error("usage: node scripts/vendor/ffmpeg-sources.mjs <folder>");
  process.exit(2);
}

const sources = JSON.parse(
  await readFile(path.join(VENDOR, "SOURCES.json"), "utf8"),
);
const build = JSON.parse(
  await readFile(path.join(VENDOR, "BUILD.json"), "utf8"),
);

async function fetchTo(url, file) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { redirect: "follow" });
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(file));
      return;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

async function sha256(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

const problems = [];
const covered = new Set();
const kept = [];
await mkdir(out, { recursive: true });
const work = path.join(out, ".packages");
await mkdir(work, { recursive: true });

for (const c of sources.components) {
  const url = c.msys2
    ? `${MSYS2}/sources/mingw-w64-${c.msys2}-${c.version}.src.tar.zst`
    : c.source;
  const name = path.basename(new URL(url).pathname);
  const file = path.join(out, name);
  await fetchTo(url, file);
  const hash = await sha256(file);
  if (!c.sha256) problems.push(`${name} has no pin; its SHA-256 is ${hash}`);
  else if (hash !== c.sha256)
    problems.push(`${name} has SHA-256 ${hash}, not the pinned ${c.sha256}`);

  // Each vendored binary is the file of that name in the MSYS2 package of this version.
  for (const pkg of c.packages ?? []) {
    const archive = path.join(
      work,
      `mingw-w64-x86_64-${pkg}-${c.version}-any.pkg.tar.zst`,
    );
    await fetchTo(
      `${MSYS2}/mingw64/mingw-w64-x86_64-${encodeURIComponent(pkg)}-${c.version}-any.pkg.tar.zst`,
      archive,
    );
    const unpacked = path.join(work, pkg);
    await mkdir(unpacked, { recursive: true });
    execFileSync("tar", ["--zstd", "-xf", archive, "-C", unpacked]);
    for (const binary of c.binaries) {
      const want = build.binaries[binary]?.sha256;
      let have = null;
      try {
        have = await sha256(path.join(unpacked, "mingw64", "bin", binary));
      } catch {
        continue;
      }
      if (have === want) covered.add(binary);
      else
        problems.push(
          `${binary} in mingw-w64-x86_64-${pkg} ${c.version} has SHA-256 ${have}, not the vendored ${want}`,
        );
    }
  }
  // FFmpeg's own programs: built by the script in this repository from the archive above.
  if (!c.msys2) for (const binary of c.binaries) covered.add(binary);
  // A binary looked for and not found: say what the packages hold, to name the right one.
  if (c.packages?.length && c.binaries.some((b) => !covered.has(b))) {
    const held = execFileSync(
      "find",
      [...c.packages.map((pkg) => path.join(work, pkg)), "-iname", "*.dll"],
      { encoding: "utf8" },
    )
      .split(/\r?\n/)
      .filter(Boolean)
      .map((f) => path.relative(work, f));
    problems.push(
      `${c.msys2} ${c.version}: the packages ${c.packages.join(", ")} hold ${held.join(", ") || "no DLL"}`,
    );
  }

  kept.push({
    name: c.name ?? `${c.msys2} ${c.version} (MSYS2 mingw-w64 source package)`,
    file: name,
    from: url,
    sha256: hash,
    bytes: (await readFile(file)).length,
    binaries: c.binaries,
  });
}
await rm(work, { recursive: true, force: true });

for (const binary of Object.keys(build.binaries))
  if (!covered.has(binary))
    problems.push(
      `${binary} is vendored and no source here is shown to be its own`,
    );

await writeFile(
  path.join(out, "SOURCES-manifest.json"),
  JSON.stringify(
    {
      policy: sources.policy,
      build: "vendor/ffmpeg-win64-r8/BUILD.json",
      configuration: "scripts/vendor/build-ffmpeg-win64-r8-msys2.sh",
      archives: kept,
    },
    null,
    2,
  ) + "\n",
);

for (const archive of kept)
  console.log(`${archive.sha256}  ${archive.bytes}  ${archive.file}`);
if (problems.length) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  process.exit(1);
}
console.log(
  `All ${kept.length} source archives match their pins, and all ${covered.size} vendored binaries are traced to them.`,
);
