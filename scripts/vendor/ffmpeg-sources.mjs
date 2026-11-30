#!/usr/bin/env node
// The corresponding source of the vendored FFmpeg build (vendor/ffmpeg-win64-r8), fetched into a
// folder (MPR-209). Each source archive is held to its SHA-256 in SOURCES.json; each MSYS2 package,
// source and binary, must carry a good signature by a packager key of MSYS2's keyring at a pinned
// commit; and every vendored DLL must be the same file as in the MSYS2 package of the version that
// built it. ffmpeg.exe and ffprobe.exe were built with scripts/vendor/build-ffmpeg-win64-r8-msys2.sh
// on MSYS2: they are traced by the record of that build (BUILD.json) and, where their bytes are
// present, by the version and configuration FFmpeg writes into them; they are not rebuilt here.
// Nothing is kept unless all of that holds; an archive with no pin is fetched, its hash printed,
// and the run fails, so a pin is set on purpose.
//
//   node scripts/vendor/ffmpeg-sources.mjs <folder>
//
// Run on GitHub's machine by .github/workflows/ffmpeg-sources.yml: the archives (about 270 MB)
// are not fetched to a person's computer, and are kept as release assets, not in Git.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const VENDOR = path.join(ROOT, "vendor", "ffmpeg-win64-r8");
const BUILD_SCRIPT = path.join(
  "scripts",
  "vendor",
  "build-ffmpeg-win64-r8-msys2.sh",
);
const MSYS2 = "https://repo.msys2.org/mingw";
// MSYS2's keyring, at the commit read when these pins were set: its keys, the list of the keys
// that may sign packages, and the list of the keys it has revoked.
const KEYRING = {
  commit: "5d249077a0cfeec9dbf51515e5e01da413d28859",
  "msys2.gpg":
    "1257d4ccc536c53333445a618039af4c3ea3f56b96601de9af89151ea529c19a",
  "packager-keyids":
    "3056ec321ef6db0cf25bfc90aaaa0d98d721905e1bb6b76b5d42bde24c22b7c0",
  "msys2-revoked":
    "62b67ba0217745c7df189092a70d6b7a5781577f6428a5391dccd897edb5756a",
};
// The only programs built here; every other vendored binary is matched to MSYS2's own file.
const BUILT_HERE = ["ffmpeg.exe", "ffprobe.exe"];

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
await mkdir(out, { recursive: true });
const work = path.join(out, ".packages");
await mkdir(work, { recursive: true });

// The keyring, held to its pins, in a GnuPG home of its own.
const gnupg = await mkdtemp(path.join(tmpdir(), "yamakan-msys2-keyring-"));
const packagers = new Set();
const revoked = new Set();
for (const name of ["msys2.gpg", "packager-keyids", "msys2-revoked"]) {
  const file = path.join(work, name);
  await fetchTo(
    `https://raw.githubusercontent.com/msys2/MSYS2-keyring/${KEYRING.commit}/${name}`,
    file,
  );
  if ((await sha256(file)) !== KEYRING[name])
    throw new Error(`MSYS2 keyring ${name} is not the pinned file`);
}
execFileSync("gpg", [
  "--homedir",
  gnupg,
  "--batch",
  "--quiet",
  "--import",
  path.join(work, "msys2.gpg"),
]);
for (const line of (
  await readFile(path.join(work, "packager-keyids"), "utf8")
).split(/\r?\n/)) {
  const id = line.trim().split(/\s+/)[0];
  if (/^[0-9A-F]{40}$/.test(id ?? "")) packagers.add(id);
}
// The keyring's own list of revoked keys, by fingerprint: a signature by one is never good, even
// where the key file does not carry its revocation.
for (const line of (
  await readFile(path.join(work, "msys2-revoked"), "utf8")
).split(/\r?\n/)) {
  const id = line.trim().split(/\s+/)[0];
  if (/^[0-9A-F]{40}$/.test(id ?? "")) revoked.add(id);
}
if (!revoked.size) throw new Error("MSYS2's revoked list could not be read");
for (const id of packagers)
  if (revoked.has(id))
    throw new Error(`MSYS2 packager key ${id} is in its revoked list`);

// A package is used only with a good signature by a packager key; a revoked or expired key, or
// an expired signature, is not accepted.
async function signed(file, url) {
  await fetchTo(`${url}.sig`, `${file}.sig`);
  let status = "";
  try {
    status = execFileSync(
      "gpg",
      [
        "--homedir",
        gnupg,
        "--batch",
        "--status-fd",
        "1",
        "--verify",
        `${file}.sig`,
        file,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch (error) {
    status = String(error.stdout ?? "");
  }
  await rm(`${file}.sig`, { force: true });
  const valid = status.match(/^\[GNUPG:\] VALIDSIG .* ([0-9A-F]{40})$/m);
  if (
    !valid ||
    !packagers.has(valid[1]) ||
    revoked.has(valid[1]) ||
    /^\[GNUPG:\] (REVKEYSIG|EXPKEYSIG|EXPSIG|BADSIG|ERRSIG)/m.test(status)
  )
    problems.push(
      `${path.basename(file)} has no good signature by an MSYS2 packager key`,
    );
}

// Binaries that are the same file as in the MSYS2 package of their version.
const covered = new Set();
// ffmpeg.exe and ffprobe.exe, traced by their build record below.
const builtHere = new Set();
const kept = [];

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
  if (c.msys2) await signed(file, url);

  // Each vendored DLL is the file of that name in the MSYS2 package of this version.
  for (const pkg of c.packages ?? []) {
    const packageUrl = `${MSYS2}/mingw64/mingw-w64-x86_64-${encodeURIComponent(pkg)}-${c.version}-any.pkg.tar.zst`;
    const archive = path.join(
      work,
      `mingw-w64-x86_64-${pkg}-${c.version}-any.pkg.tar.zst`,
    );
    await fetchTo(packageUrl, archive);
    await signed(archive, packageUrl);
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
  // Only FFmpeg's own two programs are built here; any other binary named outside MSYS2 is not.
  if (!c.msys2)
    for (const binary of c.binaries)
      if (c.name?.startsWith("FFmpeg ") && BUILT_HERE.includes(binary))
        builtHere.add(binary);
      else
        problems.push(
          `${binary} is named under ${c.name}, which builds no such binary`,
        );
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
await rm(gnupg, { recursive: true, force: true });

// SHA256SUMS is what a bundle holds each vendored file to (scripts/bundle.ts); it and BUILD.json
// name the same files with the same hashes.
const sums = new Map(
  (await readFile(path.join(VENDOR, "SHA256SUMS"), "utf8"))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash, name] = line.split(/\s+\*?/);
      return [name, hash];
    }),
);
for (const [binary, { sha256: hash }] of Object.entries(build.binaries))
  if (sums.get(binary) !== hash)
    problems.push(
      `${binary} is ${hash} in BUILD.json and ${sums.get(binary) ?? "absent"} in SHA256SUMS`,
    );
for (const name of sums.keys())
  if (!build.binaries[name])
    problems.push(`${name} is in SHA256SUMS, not BUILD.json`);

// The record of the build that made ffmpeg.exe and ffprobe.exe: the archives it took are the ones
// pinned here, the programs it wrote are the ones vendored and pinned for a bundle, and every
// library it built against is the MSYS2 package of the version whose source is kept.
const record = [];
const pinOf = (n) =>
  sources.components.find((c) => c.name?.startsWith(n))?.sha256;
if (build.sources?.ffmpeg?.sha256 !== pinOf("FFmpeg "))
  record.push("the FFmpeg archive it took is not the one pinned here");
if (build.sources?.libass?.sha256 !== pinOf("libass "))
  record.push("the libass archive it took is not the one pinned here");
const bundle = await readFile(path.join(ROOT, "scripts", "bundle.ts"), "utf8");
const configure = (await readFile(path.join(ROOT, BUILD_SCRIPT), "utf8"))
  .split("./configure \\")[1]
  ?.split(/\n\s*make /)[0];
// The configure options with plain values: FFmpeg writes them, as given, into its programs.
const options = (configure ?? "")
  .split(/\s+/)
  .filter((w) => /^--[a-z0-9-]+(=[A-Za-z0-9_.-]+)?$/.test(w));
if (options.length < 10)
  record.push(`the configure options could not be read from ${BUILD_SCRIPT}`);
const evidence = {};
for (const [binary, field] of [
  ["ffmpeg.exe", "ffmpegSha256"],
  ["ffprobe.exe", "ffprobeSha256"],
]) {
  if (build[field] !== build.binaries[binary]?.sha256)
    record.push(`${field} is not the hash of ${binary} it lists`);
  const pin = new RegExp(`sha256:\\s*"${build[field]}"`);
  if (!pin.test(bundle))
    record.push(`${binary} ${build[field]} is not pinned in scripts/bundle.ts`);
  // The program's own bytes, which the checkout must have (git lfs pull): its hash, and the
  // FFmpeg version and configure options it carries. Without them the run fails.
  const bytes = await readFile(path.join(VENDOR, binary)).catch(() => null);
  if (
    !bytes ||
    bytes.subarray(0, 64).toString().startsWith("version https://git-lfs")
  ) {
    record.push(
      `${binary} is not in this checkout (fetch it with git lfs pull), so its bytes are not checked`,
    );
    continue;
  }
  if (createHash("sha256").update(bytes).digest("hex") !== build[field])
    record.push(`${binary} in the checkout is not the file BUILD.json records`);
  const missing = [`version ${build.ffmpegVersion}`, ...options].filter(
    (s) => !bytes.includes(Buffer.from(s)),
  );
  if (missing.length)
    record.push(`${binary} does not carry ${missing.join(", ")}`);
  evidence[binary] =
    `its bytes carry "version ${build.ffmpegVersion}" and the ${options.length} plain configure options of ${BUILD_SCRIPT}`;
}
const atBuild = new Set(build.packagesAtBuild ?? []);
for (const c of sources.components)
  for (const pkg of c.packages ?? [])
    if (!atBuild.has(`mingw-w64-x86_64-${pkg} ${c.version}`))
      record.push(
        `mingw-w64-x86_64-${pkg} ${c.version} is not among the packages it built with`,
      );
if (record.length) {
  for (const r of record) problems.push(`build record: ${r}`);
  builtHere.clear();
}

for (const binary of Object.keys(build.binaries))
  if (!covered.has(binary) && !builtHere.has(binary))
    problems.push(
      `${binary} is vendored and no source here is shown to be its own`,
    );

// What controls the build, kept beside the archives.
for (const [from, to] of [
  [BUILD_SCRIPT, "build-ffmpeg-win64-r8-msys2.sh"],
  ["vendor/ffmpeg-win64-r8/BUILD.json", "BUILD.json"],
  ["vendor/ffmpeg-win64-r8/SHA256SUMS", "SHA256SUMS"],
  ["vendor/ffmpeg-win64-r8/SOURCES.json", "SOURCES.json"],
])
  await copyFile(path.join(ROOT, from), path.join(out, to));

const commit =
  process.env.GITHUB_SHA ||
  execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
await writeFile(
  path.join(out, "SOURCES-manifest.json"),
  JSON.stringify(
    {
      policy: sources.policy,
      commit,
      build: "BUILD.json",
      configuration: "build-ffmpeg-win64-r8-msys2.sh",
      keyring: KEYRING,
      revokedKeys: revoked.size,
      archives: kept,
      binaries: Object.fromEntries(
        Object.keys(build.binaries).map((b) => [
          b,
          covered.has(b)
            ? "the same file as in the MSYS2 package of its version"
            : builtHere.has(b)
              ? `built with build-ffmpeg-win64-r8-msys2.sh on MSYS2 from the pinned archives, as BUILD.json records; ${evidence[b]}; not rebuilt`
              : "not traced",
        ]),
      ),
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
  `All ${kept.length} source archives match their pins, and every MSYS2 package carries a good packager signature. ${covered.size} vendored DLLs are the same files as in their MSYS2 packages. ${builtHere.size} programs (${[...builtHere].join(", ")}) are traced by the record of the build that made them (${Object.values(evidence).join("; ")}), not rebuilt here.`,
);
