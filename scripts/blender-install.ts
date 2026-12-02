/**
 * Installs the pinned Blender build for Yamakan's Blender worker, from an official zip the
 * person has downloaded (Yamakan never downloads it itself):
 *
 *   npm run blender:install -- <path to blender-5.3.0-windows-x64.zip>
 *   npm run blender:install -- --repair
 *
 * --repair keeps the installed copy, which must be the pinned build byte for byte, and gives
 * its files the worker container's grant again, inherited from the tools folder as a fresh
 * install's files are. A copy installed before the tools folder held that grant (before
 * yamakan-procd granted the folder a junction points to) has none, and Windows refuses the
 * contained Blender its start (0xC0000022). Nothing is downloaded or copied.
 *
 * The zip must be the pinned one (SHA-256). It is extracted into yamakan-procd's worker tools
 * folder, where its files inherit the read-and-execute grant the worker container has, and
 * blender.exe is checked against its own pin. Blender's own licence folder comes with it.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  createReadStream,
  existsSync,
  lstatSync,
  realpathSync,
  mkdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import {
  BLENDER_PIN,
  blenderRuntime,
  blenderTreeDigests,
  workerToolsRoot,
} from "../core/blender/runtime.ts";
import { mediaTools, workers } from "../core/process/workers.ts";

const zip = process.argv[2];
if (zip === "--repair") {
  if (process.platform !== "win32") {
    console.error("The Blender worker runs only on Windows for now.");
    process.exit(2);
  }
  const root = workerToolsRoot();
  if (!root) throw new Error("LOCALAPPDATA is not set.");
  const target = path.join(root, BLENDER_PIN.folder);
  if (!existsSync(path.join(target, "blender.exe"))) {
    console.error(
      `No Blender ${BLENDER_PIN.version} is installed for Yamakan to repair; install it from ${BLENDER_PIN.zip}.`,
    );
    process.exit(1);
  }
  // The install is a folder of its own, not a link to one: a reset would otherwise reach the
  // link's target, which inherits from somewhere else.
  const plainFolder = () => {
    const st = lstatSync(target);
    return st.isDirectory() && !st.isSymbolicLink();
  };
  if (!plainFolder()) {
    console.error(
      "The installed Blender folder is a link, not a folder; nothing was changed.",
    );
    process.exit(1);
  }
  // Only the pinned build is repaired: every file's name, size and bytes. The walk refuses a
  // link (symbolic, junction or hard) anywhere in the tree.
  const found = await blenderTreeDigests(target);
  if (
    found.listing !== BLENDER_PIN.listingSha256 ||
    found.code !== BLENDER_PIN.codeSha256 ||
    found.tree !== BLENDER_PIN.treeSha256
  ) {
    console.error(
      `The installed files are not the pinned ${BLENDER_PIN.version} build; nothing was changed. Reinstall it from ${BLENDER_PIN.zip}.`,
    );
    process.exit(1);
  }
  // procd sets the tools folder's grant (where the folder really is) before it is inherited.
  const granted = await workers().run({
    executable: mediaTools().ffprobe,
    args: ["-version"],
    cwd: root,
  });
  if (granted.code !== 0) {
    console.error(
      "The worker tools folder could not be prepared; nothing was changed.",
    );
    process.exit(1);
  }
  const icacls = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "icacls.exe",
  );
  // Checked again just before the reset: still a plain folder, and still the pinned listing with
  // no link in it (the walk refuses links), so nothing planted since is followed.
  const again = await blenderTreeDigests(target, { code: false, full: false });
  if (!plainFolder() || again.listing !== BLENDER_PIN.listingSha256) {
    console.error(
      "The installed Blender changed while it was being checked; nothing was changed.",
    );
    process.exit(1);
  }
  // Every file and folder of the install takes its permissions from the tools folder again, as
  // a fresh install's do: the container's read-and-execute, and nothing it did not have. The tree was just
  // walked and holds no link, so the reset reaches only the install. (/L, which acts on links
  // themselves, gives files folder inheritance flags a fresh install does not have.)
  try {
    execFileSync(icacls, [target, "/reset", "/T", "/Q"], {
      stdio: "inherit",
      windowsHide: true,
    });
  } catch {
    console.error(
      "Windows did not reset every file's permissions; run the repair again.",
    );
    process.exit(1);
  }
  // The result is checked, not assumed (the tools folder read where it really is: through its
  // junction, icacls shows the junction's own entries): blender.exe holds the container's grant, inherited from
  // the tools folder (the same AppContainer SID the folder grants), and the tree is unchanged.
  const acl = (p: string) =>
    execFileSync(icacls, [p], { encoding: "utf8", windowsHide: true });
  const sid = /(S-1-15-2-[\d-]+):\(OI\)\(CI\)\(RX\)/.exec(
    acl(realpathSync.native(root)),
  )?.[1];
  const exeAcl = acl(path.join(target, "blender.exe"));
  const after = await blenderTreeDigests(target, { code: false, full: false });
  if (
    !sid ||
    !exeAcl.includes(`${sid}:(I)(RX)`) ||
    after.listing !== BLENDER_PIN.listingSha256
  ) {
    console.error(
      "The worker container's grant is not on the installed Blender after the repair.",
    );
    process.exit(1);
  }
  const repaired = await blenderRuntime();
  if (!repaired.available) {
    console.error(repaired.message);
    process.exit(1);
  }
  console.log(
    `Repaired the grant on Blender ${BLENDER_PIN.version} for Yamakan at ${repaired.install}`,
  );
  process.exit(0);
}
if (!zip || !existsSync(zip)) {
  console.error(
    `Usage: npm run blender:install -- <path to ${BLENDER_PIN.zip}> | --repair`,
  );
  process.exit(2);
}
if (process.platform !== "win32") {
  console.error("The Blender worker runs only on Windows for now.");
  process.exit(2);
}
const sha256 = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => hash.update(c))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });

if ((await sha256(zip)) !== BLENDER_PIN.zipSha256) {
  console.error(
    `${zip} is not the pinned ${BLENDER_PIN.zip}; nothing was installed.`,
  );
  process.exit(1);
}
const root = workerToolsRoot();
if (!root) throw new Error("LOCALAPPDATA is not set.");
// The tools folder's grant reaches only files made after it is set: let procd set it first,
// by running one contained worker, before anything is extracted.
const grant = await workers().run({
  executable: mediaTools().ffprobe,
  args: ["-version"],
  cwd: root,
});
if (grant.code !== 0) {
  console.error(
    "The worker tools folder could not be prepared; nothing was installed.",
  );
  process.exit(1);
}
mkdirSync(root, { recursive: true });
const target = path.join(root, BLENDER_PIN.folder);
const staging = path.join(root, `${BLENDER_PIN.folder}.partial-${process.pid}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
try {
  // Windows' own tar reads zip files. The debug symbols (about 96 MB) are not needed.
  execFileSync(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"),
    ["-xf", zip, "-C", staging, "--exclude", "*/blender.pdb"],
    { stdio: "inherit", windowsHide: true },
  );
  const inner = path.join(staging, BLENDER_PIN.zip.replace(/\.zip$/, ""));
  if (!existsSync(path.join(inner, "blender.exe")))
    throw new Error("The zip did not hold the expected folder.");
  // Every byte of the new copy is the pinned build's before it takes the old one's place.
  const found = await blenderTreeDigests(inner);
  if (
    found.listing !== BLENDER_PIN.listingSha256 ||
    found.code !== BLENDER_PIN.codeSha256 ||
    found.tree !== BLENDER_PIN.treeSha256
  )
    throw new Error("The extracted files are not the pinned build's.");
  // An old copy is set aside, not deleted where a render may be using it.
  if (existsSync(target)) {
    const aside = `${target}.old-${Date.now()}`;
    renameSync(target, aside);
    try {
      rmSync(aside, { recursive: true, force: true });
    } catch {
      console.warn(`An old copy is in use and was left at ${aside}.`);
    }
  }
  renameSync(inner, target);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
const runtime = await blenderRuntime();
if (!runtime.available) {
  console.error(runtime.message);
  process.exit(1);
}
console.log(
  `Installed Blender ${BLENDER_PIN.version} for Yamakan at ${runtime.install}`,
);
