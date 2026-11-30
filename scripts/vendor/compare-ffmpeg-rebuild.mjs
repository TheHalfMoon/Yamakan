#!/usr/bin/env node
// An independent rebuild of the vendored FFmpeg (dist/ffmpeg-win64-r8, made on GitHub's Windows
// machine by scripts/vendor/build-ffmpeg-win64-r8-msys2.sh) set beside what is vendored: each
// program and library by its hash, and the two programs by the version and configuration FFmpeg
// reports of itself. Writes a report; says IDENTICAL only when every file is the same bytes.
//
//   node scripts/vendor/compare-ffmpeg-rebuild.mjs <report.json>
//
// The vendored programs must be in the checkout (git lfs pull); the libraries are compared by the
// hashes SHA256SUMS holds them to.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const VENDOR = path.join(ROOT, "vendor", "ffmpeg-win64-r8");
const REBUILT = path.join(ROOT, "dist", "ffmpeg-win64-r8");
const out = process.argv[2];
if (!out) {
  console.error(
    "usage: node scripts/vendor/compare-ffmpeg-rebuild.mjs <report.json>",
  );
  process.exit(2);
}
const sha = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const sums = (dir) =>
  new Map(
    readFileSync(path.join(dir, "SHA256SUMS"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash, name] = line.split(/\s+\*?/);
        return [name, hash];
      }),
  );
const vendored = sums(VENDOR);
const rebuilt = sums(REBUILT);
const files = {};
for (const name of new Set([...vendored.keys(), ...rebuilt.keys()]))
  files[name] = !vendored.has(name)
    ? "only in the rebuild"
    : !rebuilt.has(name)
      ? "only vendored"
      : vendored.get(name) === rebuilt.get(name)
        ? "same bytes"
        : "different bytes";

// What FFmpeg says of itself: its version line and its configuration, by each program.
const said = (exe) => {
  const run = (args) =>
    execFileSync(exe, args, { encoding: "utf8", windowsHide: true });
  return {
    version: run(["-hide_banner", "-version"]).split(/\r?\n/)[0],
    buildconf: run(["-hide_banner", "-buildconf"])
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("--"))
      .sort(),
  };
};
const programs = {};
for (const exe of ["ffmpeg.exe", "ffprobe.exe"]) {
  const v = path.join(VENDOR, exe);
  const r = path.join(REBUILT, exe);
  if (
    !existsSync(v) ||
    readFileSync(v)
      .subarray(0, 64)
      .toString()
      .startsWith("version https://git-lfs")
  ) {
    programs[exe] = {
      compared: false,
      why: "the vendored program is not in this checkout (git lfs pull)",
    };
    continue;
  }
  if (sha(v) !== vendored.get(exe))
    throw new Error(`${exe} in the checkout is not the vendored file`);
  const a = said(v);
  const b = said(r);
  // Where the bytes differ: the PE header's link time and checksum, which a linker writes per
  // build, or anywhere else.
  const bytesV = readFileSync(v);
  const bytesR = readFileSync(r);
  const pe = bytesV.readUInt32LE(0x3c);
  const regions = {
    timeDateStamp: [pe + 8, pe + 12],
    checkSum: [pe + 24 + 64, pe + 24 + 68],
  };
  const where = (offset) =>
    Object.entries(regions).find(
      ([, [from, to]]) => offset >= from && offset < to,
    )?.[0] ?? "elsewhere";
  const differing = { timeDateStamp: 0, checkSum: 0, elsewhere: 0 };
  const firstElsewhere = [];
  if (bytesV.length === bytesR.length)
    for (let i = 0; i < bytesV.length; i++)
      if (bytesV[i] !== bytesR[i]) {
        const place = where(i);
        differing[place]++;
        if (place === "elsewhere" && firstElsewhere.length < 16)
          firstElsewhere.push(i);
      }
  programs[exe] = {
    compared: true,
    sameBytes: sha(v) === sha(r),
    sameVersionLine: a.version === b.version,
    versionVendored: a.version,
    versionRebuilt: b.version,
    sameConfiguration:
      JSON.stringify(a.buildconf) === JSON.stringify(b.buildconf),
    onlyVendored: a.buildconf.filter((o) => !b.buildconf.includes(o)),
    onlyRebuilt: b.buildconf.filter((o) => !a.buildconf.includes(o)),
    sameSize: bytesV.length === bytesR.length,
    bytes: { vendored: bytesV.length, rebuilt: bytesR.length },
    ...(bytesV.length === bytesR.length
      ? {
          differingBytes: differing,
          firstDifferingElsewhere: firstElsewhere,
        }
      : {}),
  };
}
const all = Object.values(files);
const outcome =
  all.length && all.every((s) => s === "same bytes")
    ? "IDENTICAL"
    : Object.values(programs).every(
          (p) => p.compared && p.sameConfiguration && p.sameVersionLine,
        )
      ? "SAME_CONFIGURATION_DIFFERENT_BYTES"
      : "DIFFERENT";
const report = {
  outcome,
  // Not a claim beyond what was compared: IDENTICAL is every file the same bytes.
  meaning:
    outcome === "IDENTICAL"
      ? "Every vendored program and library was rebuilt byte for byte from the pinned sources."
      : "The rebuild is not the vendored bytes; see files and programs for what matches.",
  head: process.env.GITHUB_SHA ?? null,
  files,
  programs,
};
writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
console.log(`MEDIA ENGINE REBUILD ${outcome}`);
