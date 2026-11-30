#!/usr/bin/env node
// The MSYS2 mingw64 packages of this machine, put back to the versions the vendored FFmpeg build
// recorded (vendor/ffmpeg-win64-r8/BUILD.json, packagesAtBuild), so that a rebuild uses the same
// compiler, linker and libraries. Reads `pacman -Q` on stdin; writes the archive URLs of the
// recorded versions to install, one per line, to the file named; prints what it could not pin.
//
//   pacman -Q | node scripts/vendor/pin-msys2-packages.mjs <urls.txt> <report.json>
//
// Only mingw-w64-x86_64-* packages are pinned. MSYS2's own tools (bash, make and the rest) are not;
// the report says so. Old packages stay on repo.msys2.org; one that does not is a failed install.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const [urlsFile, reportFile] = process.argv.slice(2);
if (!urlsFile || !reportFile) {
  console.error(
    "usage: pacman -Q | node scripts/vendor/pin-msys2-packages.mjs <urls.txt> <report.json>",
  );
  process.exit(2);
}
const build = JSON.parse(
  readFileSync(
    path.join(ROOT, "vendor", "ffmpeg-win64-r8", "BUILD.json"),
    "utf8",
  ),
);
const recorded = new Map(
  build.packagesAtBuild.map((line) => {
    const [name, version] = line.split(" ");
    return [name, version];
  }),
);
const installed = readFileSync(0, "utf8")
  .split(/\r?\n/)
  .map((l) => l.trim().split(/\s+/))
  .filter(([name, version]) => name && version);

const PREFIX = "mingw-w64-x86_64-";
const urls = [];
const same = [];
const changed = [];
const unrecorded = [];
const notPinned = [];
for (const [name, version] of installed) {
  if (!name.startsWith(PREFIX)) {
    notPinned.push(`${name} ${version}`);
    continue;
  }
  const want = recorded.get(name);
  if (!want) unrecorded.push([name, version]);
  else if (want === version) same.push(name);
  else {
    changed.push({ name, installed: version, recorded: want });
    urls.push(
      `https://repo.msys2.org/mingw/mingw64/${encodeURIComponent(name)}-${want}-any.pkg.tar.zst`,
    );
  }
}
// A package the build did not record that is split from the same source as packages being put
// back (gcc-libs beside cc-libs and libgomp) is installed at the same version as they are and
// requires them at exactly it: it moves with them, to the version they move to.
const movedWith = [];
for (const [name, version] of unrecorded) {
  const family = [
    ...new Set(
      changed.filter((c) => c.installed === version).map((c) => c.recorded),
    ),
  ];
  if (family.length !== 1) continue;
  movedWith.push({ name, installed: version, to: family[0] });
  urls.push(
    `https://repo.msys2.org/mingw/mingw64/${encodeURIComponent(name)}-${family[0]}-any.pkg.tar.zst`,
  );
}
// A recorded version MSYS2 no longer serves cannot be put back: that package stays as installed,
// and the report names it, so the comparison is read knowing it.
const unavailable = [];
const served = [];
for (const url of urls) {
  const answer = await fetch(url, { method: "HEAD", redirect: "follow" }).catch(
    () => null,
  );
  if (answer?.ok) served.push(url);
  else
    unavailable.push({
      url,
      status: answer ? answer.status : "no answer",
    });
}
urls.length = 0;
// Recorded but not on this machine: never installed here, so not put back either.
const seen = new Set(installed.map(([name]) => name));
const recordedNotInstalled = [...recorded.keys()].filter(
  (name) => name.startsWith(PREFIX) && !seen.has(name),
);
urls.push(...served);
writeFileSync(urlsFile, urls.join("\n") + (urls.length ? "\n" : ""));
writeFileSync(
  reportFile,
  JSON.stringify(
    {
      pinnedTo: "vendor/ffmpeg-win64-r8/BUILD.json packagesAtBuild",
      sameAsRecorded: same.length,
      putBack: changed,
      // Installed here but not on the machine that built it: they may change the build.
      notRecorded: unrecorded.map(([n, v]) => `${n} ${v}`),
      // Recorded by the vendored build but not installed here (a library the build reached through
      // one of these would differ in the bytes, which the comparison reports).
      recordedNotInstalled,
      // Not recorded, and moved with the recorded packages of the same version.
      movedWithItsFamily: movedWith,
      // Recorded versions MSYS2 no longer serves: these stay as installed.
      unavailable,
      // MSYS2's own tools are not pinned.
      notPinned: notPinned.length,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  `${same.length} already as recorded, ${changed.length} to put back, ${unrecorded.length} not recorded, ${notPinned.length} MSYS2 tools not pinned.`,
);
