import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  approveGate,
  consumeGates,
  gateState,
  requireGate,
  revokeGate,
} from "../core/gates.ts";
import { GATES_SCHEMA, GATES_TABLES } from "../core/gates-schema.ts";
import { ProjectStore, WORKSPACE_SCHEMA_STEPS } from "../core/store.ts";
import { hashAgentToken } from "../core/agents.ts";
import {
  backupWorkspace,
  diagnoseWorkspace,
  healthy,
  listBackups,
  offlineSource,
  restoreFromHome,
  restoreWorkspace,
} from "../core/recovery.ts";
import { readableByOtherAccounts } from "../core/process/access.ts";
import { inspectWal } from "../core/wal.ts";
import { CreativeAPI } from "../server/api.ts";
import { toCommandError } from "../core/command/errors.ts";

// Errors as the service reports them (schema errors become VALIDATION).
const code = (expected: string) => (e: unknown) =>
  toCommandError(e).code === expected;

const ffmpeg =
  process.env.YAMAKAN_FFMPEG || process.env.DARZAIN_FFMPEG || "ffmpeg";
const sha256 = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

// Every test folder is removed when the file's tests finish.
const bases: string[] = [];
after(() =>
  Promise.all(bases.map((b) => rm(b, { recursive: true, force: true }))),
);
async function workspace() {
  const base = await mkdtemp(path.join(tmpdir(), "yamakan-backup-"));
  bases.push(base);
  const root = path.join(base, "workspace");
  const store = new ProjectStore(root);
  await store.initialize();
  const project = await store.create("Backed up");
  return { base, root, home: path.join(base, "recovery"), store, project };
}
// Distinct small PNGs (one per color), generated once per file.
async function png(dir: string, color: string) {
  const file = path.join(dir, `${color}.png`);
  execFileSync(
    ffmpeg,
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=${color}:s=32x32`,
      "-frames:v",
      "1",
      "-threads",
      "1",
      file,
    ],
    { windowsHide: true },
  );
  return readFile(file);
}
// Every file below a folder, with its bytes' hash.
async function tree(dir: string) {
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  }))
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(dir, file)] = sha256(await readFile(file));
    }
  return files;
}
const objectPath = (root: string, projectId: string, digest: string) =>
  path.join(
    root,
    "projects",
    projectId,
    "objects",
    "sha256",
    digest.slice(0, 2),
    digest,
  );

test("an online backup taken during imports, edits and garbage collection restores to a new root with the same snapshots", async () => {
  const { base, root, home, store, project } = await workspace();
  const colors = ["red", "green", "blue", "yellow", "white", "black"];
  const media = await Promise.all(colors.map((c) => png(base, c)));
  await store.importAsset(project.id, "red.png", media[0]);
  await store.importAsset(project.id, "green.png", media[1]);
  // A crash leftover: an unregistered object an hour and a half old.
  const orphan = Buffer.from("orphaned bytes");
  const orphanFile = objectPath(root, project.id, sha256(orphan));
  await mkdir(path.dirname(orphanFile), { recursive: true });
  await writeFile(orphanFile, orphan);
  const old = new Date(Date.now() - 90 * 60 * 1000);
  await utimes(orphanFile, old, old);

  const tick = () => new Promise((resolve) => setImmediate(resolve));
  let editing = true;
  let committed = 0;
  let failed = false;
  const edits = (async () => {
    for (let i = 0; editing || i < 5; i++) {
      const head = await store.load(project.id);
      try {
        await store.save({ ...head, name: `Edit ${i}` }, head.revision);
        committed++;
      } catch (e) {
        // A concurrent import committed first: re-read, as a client would.
        if (toCommandError(e).code !== "REVISION_CONFLICT") throw e;
      }
      // Edits arrive as separate requests: yield to the event loop.
      await tick();
    }
  })().catch((e) => {
    failed = true;
    throw e;
  });
  const imports = (async () => {
    for (const [i, bytes] of media.slice(2).entries())
      await store.importAsset(project.id, `${colors[i + 2]}.png`, bytes);
  })();
  const collections = (async () => {
    const reports = [];
    while (editing) {
      reports.push(await store.collectGarbage());
      await tick();
    }
    return reports;
  })();
  // The store as the backup source, except that the database copy starts
  // only after edits have committed since the backup began (with objects
  // already held): the overlap is certain, not a matter of timing.
  const started = committed;
  const paced = {
    root: store.root,
    get reservedBytes() {
      return store.reservedBytes;
    },
    holdObjects: () => store.holdObjects(),
    backupDatabase: async (destination: string) => {
      while (committed < started + 2 && !failed) await tick();
      return store.backupDatabase(destination);
    },
  };
  let backup;
  try {
    backup = await backupWorkspace(paced, home);
  } finally {
    // Every loop stops, whatever happened, so a failure cannot hang.
    editing = false;
  }
  const [gc] = await Promise.all([collections, edits, imports]);
  assert.ok(committed >= started + 2, "edits committed during the backup");
  assert.equal(backup.damaged, 0);
  // Garbage collection ran throughout (never removing anything while the
  // backup held objects; see the next test) and collects the orphan.
  assert.ok(gc.length > 0);
  const after = await store.collectGarbage();
  assert.ok(
    gc.some((r) => r.objects === 1) || after.objects === 1,
    "the orphan is collected",
  );
  await assert.rejects(stat(orphanFile));

  const restored = await restoreFromHome(home, backup.backupId);
  assert.ok(restored.root.startsWith(path.join(home, "restored")));
  assert.deepEqual(restored.quarantined, []);
  // Every restored revision is byte-identical (by snapshot hash) to the
  // source's revision of the same number, up to the restored head.
  const source = new DatabaseSync(path.join(root, "workspace.sqlite"), {
    readOnly: true,
  });
  const copy = new DatabaseSync(path.join(restored.root, "workspace.sqlite"), {
    readOnly: true,
  });
  const revisions = (db: DatabaseSync, upTo: number) =>
    db
      .prepare(
        "SELECT revision, snapshot_hash FROM revisions WHERE project_id = ? AND revision <= ? ORDER BY revision",
      )
      .all(project.id, upTo);
  const [head] = restored.projects;
  assert.equal(restored.projects.length, 1);
  assert.deepEqual(
    revisions(copy, head.revision),
    revisions(source, head.revision),
  );
  assert.equal(
    (
      source
        .prepare(
          "SELECT snapshot_hash FROM revisions WHERE project_id = ? AND revision = ?",
        )
        .get(project.id, head.revision) as { snapshot_hash: string }
    ).snapshot_hash,
    head.snapshotHash,
  );
  source.close();
  copy.close();
  // The restored workspace opens, and every asset of its head is served
  // from verified bytes.
  const reopened = new ProjectStore(restored.root);
  await reopened.initialize();
  const restoredHead = await reopened.load(project.id);
  assert.equal(restoredHead.revision, head.revision);
  assert.ok(restoredHead.assets.length >= 2);
  for (const asset of restoredHead.assets) {
    const { file } = await reopened.assetFile(project.id, asset.id);
    assert.equal(sha256(await readFile(file)), asset.hash);
  }
  reopened.close();
  // Neither the backup nor the restored root carries the client token,
  // exports or staging.
  for (const dir of [
    path.join(home, "backups", backup.backupId),
    restored.root,
  ])
    for (const file of Object.keys(await tree(dir)))
      assert.doesNotMatch(file, /^token$|exports|imports|service\.lock/, file);
  store.close();
});

test("an object released while a backup holds objects stays in place until the hold ends", async () => {
  const { base, root, store, project } = await workspace();
  const staged = await store.stageAsset(
    project.id,
    "staged.png",
    await png(base, "purple"),
  );
  const file = objectPath(root, project.id, staged.asset.hash);
  const release = store.holdObjects();
  await store.discardStagedVersion(project.id, staged.asset.id);
  assert.ok((await stat(file)).isFile(), "kept while held");
  const later = { graceMs: 0, now: Date.now() + 1000 };
  assert.equal((await store.collectGarbage(later)).objects, 0);
  release();
  assert.equal((await store.collectGarbage(later)).objects, 1);
  await assert.rejects(stat(file));
  store.close();
});

test("damaged media is recorded by the backup, quarantined on restore and never served", async () => {
  const { base, root, home, store, project } = await workspace();
  const good = await store.importAsset(
    project.id,
    "good.png",
    await png(base, "orange"),
  );
  const bad = await store.importAsset(
    project.id,
    "bad.png",
    await png(base, "cyan"),
  );
  // Same size, different bytes: only a hash check notices.
  const badFile = objectPath(root, project.id, bad.asset.hash);
  const damaged = Buffer.from(await readFile(badFile));
  damaged[damaged.length - 1] ^= 0xff;
  await writeFile(badFile, damaged);

  const backup = await backupWorkspace(store, home);
  assert.equal(backup.damaged, 1);
  // The damaged source is preserved as it was, for diagnosis.
  assert.deepEqual(await readFile(badFile), damaged);
  const manifest = JSON.parse(
    await readFile(
      path.join(home, "backups", backup.backupId, "backup.json"),
      "utf8",
    ),
  );
  assert.deepEqual(manifest.damaged, [
    { projectId: project.id, digest: bad.asset.hash, reason: "mismatch" },
  ]);
  const restored = await restoreFromHome(home, backup.backupId);
  assert.deepEqual(
    restored.quarantined.map((q) => q.digest),
    [bad.asset.hash],
  );
  const reopened = new ProjectStore(restored.root);
  await reopened.initialize();
  await assert.rejects(reopened.assetFile(project.id, bad.asset.id), {
    code: "RECOVERY_REQUIRED",
  });
  const served = await reopened.assetFile(project.id, good.asset.id);
  assert.equal(sha256(await readFile(served.file)), good.asset.hash);
  reopened.close();

  // A backup whose copy of an object was altered later: that object is
  // quarantined, the rest restores.
  const healthy = await backupWorkspace(store, home);
  const backupDir = path.join(home, "backups", healthy.backupId);
  const copied = objectPath(backupDir, project.id, good.asset.hash);
  const altered = Buffer.from(await readFile(copied));
  altered[0] ^= 0xff;
  await writeFile(copied, altered);
  const second = await restoreWorkspace(
    backupDir,
    path.join(base, "second-restore"),
  );
  assert.deepEqual(
    second.quarantined.map((q) => [q.digest, q.reason]).sort(),
    [
      [bad.asset.hash, "mismatch"],
      [good.asset.hash, "mismatch"],
    ].sort(),
  );

  // A database that does not match its manifest is refused, and the
  // destination is not left half-made.
  const db = path.join(backupDir, "workspace.sqlite");
  const bytes = Buffer.from(await readFile(db));
  bytes[bytes.length - 1] ^= 0xff;
  await writeFile(db, bytes);
  const third = path.join(base, "third-restore");
  await assert.rejects(restoreWorkspace(backupDir, third), {
    code: "RECOVERY_REQUIRED",
  });
  await assert.rejects(stat(third));
  // A destination that is not empty is refused and left untouched.
  const occupied = path.join(base, "occupied");
  await mkdir(occupied);
  await writeFile(path.join(occupied, "keep.txt"), "mine");
  await assert.rejects(
    restoreWorkspace(path.join(home, "backups", backup.backupId), occupied),
    { code: "VALIDATION" },
  );
  assert.deepEqual(await readdir(occupied), ["keep.txt"]);
  store.close();
});

test("diagnosis reports a corrupt database and missing media without changing the workspace", async () => {
  const { base, root, store, project } = await workspace();
  const asset = await store.importAsset(
    project.id,
    "a.png",
    await png(base, "pink"),
  );
  const orphan = objectPath(root, project.id, "ab".repeat(32));
  await mkdir(path.dirname(orphan), { recursive: true });
  await writeFile(orphan, "stray");
  store.close();

  // Healthy database, one object missing, one unregistered file.
  const missing = objectPath(root, project.id, asset.asset.hash);
  const kept = await readFile(missing);
  await writeFile(`${missing}.moved`, kept);
  await rm(missing);
  const untouched = await tree(root);
  const report = await diagnoseWorkspace(root, { verifyObjects: true });
  assert.deepEqual(await tree(root), untouched);
  assert.equal(healthy(report), false);
  assert.deepEqual(report.database.integrity, ["ok"]);
  assert.equal(report.projects.length, 1);
  assert.deepEqual(
    report.objects.missing.map((o) => o.digest),
    [asset.asset.hash],
  );
  assert.equal(report.unregisteredFiles, 1);

  // A damaged database: diagnosis reports it, the service refuses it, and
  // every file of the workspace is left byte-identical.
  const file = path.join(root, "workspace.sqlite");
  const bytes = Buffer.from(await readFile(file));
  bytes.fill(0x5a, 4096, Math.min(bytes.length, 4096 * 3));
  await writeFile(file, bytes);
  const before = await tree(root);
  const damaged = await diagnoseWorkspace(root);
  assert.ok(
    damaged.database.error !== null || damaged.database.integrity?.[0] !== "ok",
    JSON.stringify(damaged.database),
  );
  await assert.rejects(new ProjectStore(root).initialize(), {
    code: "RECOVERY_REQUIRED",
  });
  assert.deepEqual(await tree(root), before);
  // The command-line form exits non-zero for an unhealthy workspace.
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [path.resolve("cli/recovery.ts"), "diagnose", root],
        { stdio: "pipe", windowsHide: true },
      ),
    (e: { status: number }) => e.status === 2,
  );
  assert.deepEqual(await tree(root), before);
});

test("backup commands choose their folders; incomplete backups are listed but cannot be restored", async () => {
  const { base, root, home, store } = await workspace();
  const api = new CreativeAPI(store, { recoveryHome: home });
  const made = (await api.call("yamakan.workspace.backup", {})) as {
    backupId: string;
  };
  const incomplete = "20260101T000000Z-0000abcd";
  await mkdir(path.join(home, "backups", incomplete), { recursive: true });
  const listed = (await api.call("yamakan.workspace.backups", {})) as {
    backupId: string;
    complete: boolean;
  }[];
  assert.deepEqual(
    listed.map((b) => [b.backupId, b.complete]),
    [
      [made.backupId, true],
      [incomplete, false],
    ],
  );
  await assert.rejects(
    api.call("yamakan.workspace.restore", { backupId: incomplete }),
    code("VALIDATION"),
  );
  // Only backup ids are accepted, never paths.
  for (const backupId of ["../workspace", path.join(base, "x")])
    await assert.rejects(
      api.call("yamakan.workspace.restore", { backupId }),
      code("VALIDATION"),
    );
  const restored = (await api.call("yamakan.workspace.restore", {
    backupId: made.backupId,
  })) as { root: string };
  assert.equal(path.dirname(restored.root), path.join(home, "restored"));
  // A recovery folder inside the workspace is refused.
  const inside = new CreativeAPI(store, {
    recoveryHome: path.join(root, "recovery"),
  });
  await assert.rejects(
    inside.call("yamakan.workspace.backup", {}),
    code("VALIDATION"),
  );
  store.close();
});

test("a damaged write-ahead log is diagnosed and refused, and stays as found; a torn last frame is not damage", async () => {
  const { base, root, store, project } = await workspace();
  for (let i = 0; i < 12; i++) {
    const head = await store.load(project.id);
    await store.save({ ...head, name: `Revision ${i}` }, head.revision);
  }
  const head = (await store.load(project.id)).revision;
  // A crash image: the database and its log as they are while open.
  const crashed = path.join(base, "crashed");
  await mkdir(crashed);
  for (const name of ["workspace.sqlite", "workspace.sqlite-wal"])
    await copyFile(path.join(root, name), path.join(crashed, name));
  store.close();
  const wal = path.join(crashed, "workspace.sqlite-wal");
  const healthyLog = await inspectWal(wal);
  assert.equal(healthyLog?.damaged, false);
  assert.ok((healthyLog?.validCommits ?? 0) >= 12);

  // A torn final write is what a crash leaves; it opens normally.
  const torn = path.join(base, "torn");
  await mkdir(torn);
  await copyFile(
    path.join(crashed, "workspace.sqlite"),
    path.join(torn, "workspace.sqlite"),
  );
  const tornLog = Buffer.from(await readFile(wal));
  tornLog.fill(0x11, tornLog.length - 64);
  await writeFile(path.join(torn, "workspace.sqlite-wal"), tornLog);
  assert.equal(
    (await inspectWal(path.join(torn, "workspace.sqlite-wal")))?.damaged,
    false,
  );

  // A power cut can tear any frame of the last, unsynced transaction (here
  // its first frame never reached the disk); SQLite drops only that
  // transaction, so the workspace opens.
  const cut = path.join(base, "power-cut");
  await mkdir(cut);
  await copyFile(
    path.join(crashed, "workspace.sqlite"),
    path.join(cut, "workspace.sqlite"),
  );
  const cutLog = Buffer.from(await readFile(wal));
  const frameBytes = 24 + cutLog.readUInt32BE(8);
  const frames = (cutLog.length - 32) / frameBytes;
  const isCommit = (i: number) =>
    cutLog.readUInt32BE(32 + i * frameBytes + 4) !== 0;
  let previous = frames - 2;
  while (previous >= 0 && !isCommit(previous)) previous--;
  assert.ok(isCommit(frames - 1));
  assert.ok(frames - 1 - previous >= 2, "the last transaction spans frames");
  cutLog.fill(
    0,
    32 + (previous + 1) * frameBytes,
    32 + (previous + 2) * frameBytes,
  );
  await writeFile(path.join(cut, "workspace.sqlite-wal"), cutLog);
  const cutReport = await inspectWal(path.join(cut, "workspace.sqlite-wal"));
  assert.equal(cutReport?.damaged, false);
  assert.equal(cutReport?.unsyncedTail, true);
  const reopened = new ProjectStore(cut);
  await reopened.initialize();
  assert.equal((await reopened.load(project.id)).revision, head - 1);
  reopened.close();

  // Damage in the middle of the saves (the frame after the commit six
  // before the last, wherever schema steps put the start of the log):
  // SQLite would silently drop later commits.
  const log = Buffer.from(await readFile(wal));
  const commits = Array.from({ length: frames }, (_, i) => i).filter(isCommit);
  const middle = 32 + (commits[commits.length - 6]! + 1) * frameBytes;
  log.fill(0x5a, middle, middle + 2000);
  await writeFile(wal, log);
  const before = await tree(crashed);
  const report = await diagnoseWorkspace(crashed);
  assert.equal(report.database.wal?.damaged, true);
  assert.ok((report.database.wal?.lostCommits ?? 0) > 0);
  assert.ok(
    report.projects[0].revision < head,
    "the database alone shows an older head",
  );
  assert.equal(healthy(report), false);
  await assert.rejects(new ProjectStore(crashed).initialize(), {
    code: "RECOVERY_REQUIRED",
  });
  await assert.rejects(offlineSource(crashed), { code: "RECOVERY_REQUIRED" });
  assert.deepEqual(await tree(crashed), before, "the log is left as found");
});

test("malformed object rows are recorded, quarantined on restore and reported by diagnosis", async () => {
  const { base, root, home, store, project } = await workspace();
  await store.importAsset(project.id, "ok.png", await png(base, "navy"));
  store.close();
  const db = new DatabaseSync(path.join(root, "workspace.sqlite"));
  db.prepare(
    "INSERT INTO asset_objects(project_id, digest, byte_length, state, generation) VALUES (?, ?, 10, 'ready', 1)",
  ).run("../evil", "AB".repeat(32));
  // An id longer than a report keeps is still quarantined as stored.
  db.prepare(
    "INSERT INTO asset_objects(project_id, digest, byte_length, state, generation) VALUES (?, ?, 10, 'ready', 1)",
  ).run("x".repeat(300), "cd".repeat(32));
  db.close();
  const report = await diagnoseWorkspace(root);
  assert.deepEqual(
    report.objects.invalid.map((o) => o.projectId.slice(0, 7)),
    ["../evil", "xxxxxxx"],
  );
  // The offline backup reads the database as it is and records the row.
  const source = await offlineSource(root);
  let made;
  try {
    made = await backupWorkspace(source, home);
  } finally {
    await source.close();
  }
  assert.equal(made.damaged, 2);
  const restored = await restoreFromHome(home, made.backupId);
  assert.deepEqual(
    restored.quarantined.map((q) => [q.projectId.slice(0, 7), q.reason]),
    [
      ["../evil", "invalid"],
      ["xxxxxxx", "invalid"],
    ],
  );
  const check = new DatabaseSync(path.join(restored.root, "workspace.sqlite"), {
    readOnly: true,
  });
  const stillReady = (
    check
      .prepare(
        "SELECT count(*) AS n FROM asset_objects WHERE state = 'ready' AND (project_id = '../evil' OR length(project_id) = 300)",
      )
      .get() as { n: number }
  ).n;
  check.close();
  assert.equal(stillReady, 0);
  assert.equal(restored.objectsVerified, 1);
  // Nothing was written outside the restored root.
  await assert.rejects(stat(path.join(home, "restored", "evil")));
});

test("restores are refused without disk space, run one at a time and never nest in the workspace", async () => {
  const { base, root, home, store } = await workspace();
  const made = await backupWorkspace(store, home);
  const backupDir = path.join(home, "backups", made.backupId);
  // Space other work has promised counts against the restore.
  const target = path.join(base, "no-space");
  await assert.rejects(
    restoreWorkspace(backupDir, target, {
      reservedBytes: Number.MAX_SAFE_INTEGER,
    }),
    { code: "LIMIT_EXCEEDED" },
  );
  await assert.rejects(stat(target));
  // Concurrent restores: one runs, the other is told to retry.
  const results = await Promise.allSettled([
    restoreFromHome(home, made.backupId),
    restoreFromHome(home, made.backupId),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  const refused = results.find(
    (r) => r.status === "rejected",
  ) as PromiseRejectedResult;
  assert.equal(refused.reason.code, "BUSY");
  assert.deepEqual(await readdir(path.join(home, "restored")), [
    `${made.backupId}-1`,
  ]);
  // A folder whose name begins with two dots is still inside the workspace.
  await assert.rejects(backupWorkspace(store, path.join(root, "..rec")), {
    code: "VALIDATION",
  });
  await assert.rejects(stat(path.join(root, "..rec")));
  // A junction (or link) into the workspace is followed, whether the
  // recovery folder is the link itself or a folder still to be made below it.
  await mkdir(path.join(root, "inner"));
  const link = path.join(base, "link");
  await symlink(path.join(root, "inner"), link, "junction");
  for (const home of [link, path.join(link, "rec")])
    await assert.rejects(backupWorkspace(store, home), { code: "VALIDATION" });
  assert.deepEqual(await readdir(path.join(root, "inner")), []);
  // A restore into a folder inside its own backup is refused and leaves
  // nothing behind.
  await assert.rejects(restoreWorkspace(backupDir, path.join(backupDir, "x")), {
    code: "VALIDATION",
  });
  await assert.rejects(stat(path.join(backupDir, "x")));
  store.close();
});

test("replaying a backup during concurrent edits returns the first backup manifest", async () => {
  const { home, store, project } = await workspace();
  const api = new CreativeAPI(store, { recoveryHome: home });
  const first = (await api.call(
    "yamakan.workspace.backup",
    {},
    undefined,
    "backup-replay-1",
  )) as { backupId: string; objects: number };
  const head = await store.load(project.id);
  await store.save({ ...head, name: "Edited after backup" }, head.revision);
  const again = (await api.call(
    "yamakan.workspace.backup",
    {},
    undefined,
    "backup-replay-1",
  )) as { backupId: string; objects: number };
  assert.equal(again.backupId, first.backupId);
  assert.equal(again.objects, first.objects);
  const complete = (await listBackups(home)).filter((b) => b.complete);
  assert.equal(complete.filter((b) => b.backupId === first.backupId).length, 1);
  store.close();
});

test("a lost response after backup still replays the original result", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "yamakan-backup-"));
  bases.push(base);
  const root = path.join(base, "workspace");
  const home = path.join(base, "recovery");
  let receipts = 0;
  const store = new ProjectStore(root, {
    recoveryFault: (point) => {
      if (point === "before-recovery-receipt" && receipts++ === 0)
        throw new Error("Injected lost response");
    },
  });
  await store.initialize();
  await store.create("Replay");
  const api = new CreativeAPI(store, { recoveryHome: home });
  await assert.rejects(
    api.call("yamakan.workspace.backup", {}, undefined, "lost-response"),
    /lost response/,
  );
  const healed = (await api.call(
    "yamakan.workspace.backup",
    {},
    undefined,
    "lost-response",
  )) as { backupId: string; complete: true };
  assert.equal(healed.complete, true);
  assert.equal((await listBackups(home)).filter((b) => b.complete).length, 1);
  store.close();
});

test("the same request id with different backup input is rejected", async () => {
  const { home, store } = await workspace();
  const made = (await backupWorkspace(store, home)) as { backupId: string };
  const api = new CreativeAPI(store, { recoveryHome: home });
  await api.call(
    "yamakan.workspace.restore",
    { backupId: made.backupId },
    undefined,
    "restore-id-1",
  );
  await assert.rejects(
    api.call(
      "yamakan.workspace.restore",
      { backupId: "20260101T000000Z-0000abcd" },
      undefined,
      "restore-id-1",
    ),
    code("IDEMPOTENCY_MISMATCH"),
  );
  store.close();
});

test("distinct request ids restoring the same backup use separate restored folders", async () => {
  const { home, store } = await workspace();
  const made = (await backupWorkspace(store, home)) as { backupId: string };
  const api = new CreativeAPI(store, { recoveryHome: home });
  const first = (await api.call(
    "yamakan.workspace.restore",
    { backupId: made.backupId },
    undefined,
    "restore-a",
  )) as { root: string };
  const second = (await api.call(
    "yamakan.workspace.restore",
    { backupId: made.backupId },
    undefined,
    "restore-b",
  )) as { root: string };
  assert.notEqual(first.root, second.root);
  assert.match(path.basename(first.root), /^.+-req-[0-9a-f]{64}$/);
  assert.match(path.basename(second.root), /^.+-req-[0-9a-f]{64}$/);
  store.close();
});

test("a backup made to carry authority restores with none", async () => {
  const { base, store, home } = await workspace();
  const backup = await backupWorkspace(store, home);
  const dir = path.join(home, "backups", backup.backupId);
  // As someone who wrote the backup would, in tables as they are: a live agent's token, and a
  // consent and a request at later epochs.
  const agentToken = "e".repeat(64);
  const db = new DatabaseSync(path.join(dir, "workspace.sqlite"));
  const epoch = (
    db
      .prepare("SELECT value FROM director_epoch WHERE singleton = 1")
      .get() as {
      value: number;
    }
  ).value;
  const plant = db.prepare(
    "INSERT INTO agent_tokens(agent_id, token_hash, scopes, label, revoked, created_at) VALUES (?, ?, '[]', 'planted', ?, '2026-01-01')",
  );
  plant.run(
    `agent:${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`,
    hashAgentToken(agentToken),
    0,
  );
  db.prepare(
    "INSERT INTO likeness_consents VALUES ('c1', 'someone', 'likeness-send', '1', 0, 9999999999999, 'browser-ui', ?)",
  ).run(epoch + 1);
  db.prepare(
    "INSERT INTO director_requests VALUES ('browser-ui', 'r1', ?, '{}', ?, 0)",
  ).run("0".repeat(64), epoch + 5);
  // Approvals of this epoch and of ones to come.
  const approval = db.prepare(
    "INSERT INTO gate_approvals(id, kind, route, host, account, purpose, proxy_configured, certificate_override, limit_runs, limit_units, limit_unit, granted_at, expires_at, grantor_principal_id, epoch) VALUES (?, ?, 'kaggle', 'kaggle.com', 'someone', 'generation', 0, 0, 1000, 9999999, ?, 0, 9999999999999, 'browser-ui', ?)",
  );
  for (const [n, at] of [epoch, epoch + 7, epoch + 8].entries())
    for (const [kind, unit] of [
      ["egress", "bytes"],
      ["spend", "seconds"],
    ])
      approval.run(
        `0000000${n}-0000-4000-8000-00000000000${kind === "egress" ? 1 : 2}`,
        kind,
        unit,
        at,
      );
  db.close();
  const bytes = await readFile(path.join(dir, "workspace.sqlite"));
  const manifestFile = path.join(dir, "backup.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.database = { sha256: sha256(bytes), bytes: bytes.length };
  await writeFile(manifestFile, JSON.stringify(manifest));

  const target = path.join(base, "restored");
  await restoreWorkspace(dir, target);
  const restored = new ProjectStore(target);
  await restored.initialize();
  assert.equal(restored.principalForAgentToken(agentToken), null);
  for (const kind of ["egress", "spend"] as const) {
    const ask = {
      kind,
      route: "kaggle",
      host: "kaggle.com",
      account: "someone",
      purpose: "generation" as const,
      network: { proxyConfigured: false, certificateOverride: false },
    };
    // Not even kept: a person gives them again.
    assert.equal(gateState(restored, ask).state, "missing");
    assert.throws(() => requireGate(restored, ask), /No one has approved/);
    assert.throws(
      () => consumeGates(restored, [{ ask, units: 1 }], "run"),
      /No one has approved/,
    );
  }
  restored.close();
  const check = new DatabaseSync(path.join(target, "workspace.sqlite"), {
    readOnly: true,
  });
  const now = (
    check
      .prepare("SELECT value FROM director_epoch WHERE singleton = 1")
      .get() as {
      value: number;
    }
  ).value;
  assert.ok(now > epoch + 5, `the epoch ${now} is past every planted one`);
  assert.deepEqual(
    check
      .prepare("SELECT revoked FROM agent_tokens")
      .all()
      .map((r) => (r as { revoked: number }).revoked),
    [1],
  );
  check.close();
  store.close();
});

test("a token is only an agent's, and only while it is plainly not revoked", async () => {
  const { root, store } = await workspace();
  store.close();
  const db = new DatabaseSync(path.join(root, "workspace.sqlite"));
  db.exec(`DROP TABLE agent_tokens;
CREATE TABLE agent_tokens(agent_id TEXT, token_hash TEXT, scopes TEXT, label TEXT, revoked INTEGER, created_at TEXT, mode TEXT);`);
  const plant = db.prepare(
    // Each with a mode: a token with none is refused for that alone (MPR-303), not tested here.
    "INSERT INTO agent_tokens VALUES (?, ?, '[]', 'planted', ?, '2026-01-01', 'direct')",
  );
  const id = (n: string) =>
    `agent:${n.repeat(8)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(12)}`;
  plant.run("browser-ui", hashAgentToken("b".repeat(64)), 0);
  plant.run(id("1"), hashAgentToken("c".repeat(64)), null);
  plant.run(id("2"), hashAgentToken("d".repeat(64)), 0);
  plant.run("agent:x", hashAgentToken("f".repeat(64)), 0);
  db.close();
  const reopened = new ProjectStore(root);
  await reopened.initialize();
  assert.equal(reopened.principalForAgentToken("b".repeat(64)), null);
  assert.equal(reopened.principalForAgentToken("c".repeat(64)), null);
  assert.equal(reopened.principalForAgentToken("d".repeat(64))?.id, id("2"));
  assert.equal(reopened.principalForAgentToken("f".repeat(64)), null);
  reopened.close();
});

// The copy diagnosis examines holds everything the workspace does, so it is the owner's alone,
// whatever the folder it is made in lets other accounts do.
test(
  "diagnosis examines its copy of the database in a folder only its owner can read",
  { skip: process.platform !== "win32" && "Windows DACLs" },
  async () => {
    const { base, root, store } = await workspace();
    store.close();
    const scratch = path.join(base, "scratch");
    await mkdir(scratch);
    // A known permissive start: Users may read everything made in it.
    execFileSync("icacls", [scratch, "/grant", "*S-1-5-32-545:(OI)(CI)R"], {
      stdio: "pipe",
      windowsHide: true,
    });
    assert.equal(
      await readableByOtherAccounts(scratch),
      true,
      "another account can read the folder it is made in",
    );
    let seen = 0;
    const report = await diagnoseWorkspace(root, {
      scratch,
      whileCopied: async (folder) => {
        seen++;
        assert.equal(await readableByOtherAccounts(folder), false, folder);
        assert.equal(
          await readableByOtherAccounts(path.join(folder, "workspace.sqlite")),
          false,
          "the copy itself",
        );
      },
    });
    assert.equal(seen, 1);
    assert.deepEqual(report.database.integrity, ["ok"]);
  },
);

// A backup whose database someone wrote, with a manifest that says it is what it is.
async function forged(
  over: (db: DatabaseSync) => void,
  from?: (file: string) => void,
) {
  const { base, store, home } = await workspace();
  const backup = await backupWorkspace(store, home);
  store.close();
  const dir = path.join(home, "backups", backup.backupId);
  const file = path.join(dir, "workspace.sqlite");
  if (from) {
    await rm(file);
    from(file);
  }
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  over(db);
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  db.close();
  const bytes = await readFile(file);
  const manifestFile = path.join(dir, "backup.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.schemaVersion = version;
  if (from) manifest.projects = [];
  manifest.database = { sha256: sha256(bytes), bytes: bytes.length };
  await writeFile(manifestFile, JSON.stringify(manifest));
  return { dir, target: path.join(base, "restored") };
}
const ASKS = (["egress", "spend"] as const).map((kind) => ({
  kind,
  route: "kaggle",
  host: "kaggle.com",
  account: "someone",
  purpose: "generation" as const,
  network: { proxyConfigured: false, certificateOverride: false },
}));
const plantApprovals = (db: DatabaseSync, epochs: number[]) => {
  for (const epoch of epochs)
    for (const kind of ["egress", "spend"])
      db.prepare(
        "INSERT INTO gate_approvals(id, kind, route, host, account, purpose, proxy_configured, certificate_override, limit_runs, limit_units, limit_unit, granted_at, expires_at, grantor_principal_id, epoch) VALUES (?, ?, 'kaggle', 'kaggle.com', 'someone', 'generation', 0, 0, 1000, 9999999, 'bytes', 0, 9999999999999, 'browser-ui', ?)",
      ).run(crypto.randomUUID(), kind, epoch);
};

test("an approval planted in a backup of any version is not restored", async () => {
  for (const version of [5, 11, 12, 18, 19]) {
    // There are no such tables before version 19.
    const made = version >= 19;
    const { dir, target } = await forged(
      (db) => {
        // The tables are planted whatever version the backup claims.
        if (!made) db.exec(GATES_SCHEMA);
        plantApprovals(db, [1, 2, 3]);
      },
      (file) => {
        const db = new DatabaseSync(file, {
          enableForeignKeyConstraints: false,
        });
        for (const step of WORKSPACE_SCHEMA_STEPS.slice(0, version))
          db.exec(step);
        db.exec(`PRAGMA user_version = ${version}`);
        db.close();
      },
    );
    if (!made) {
      await assert.rejects(
        restoreWorkspace(dir, target),
        /something this workspace never creates/,
        `${version}`,
      );
      continue;
    }
    await restoreWorkspace(dir, target);
    const restored = new ProjectStore(target);
    await restored.initialize();
    for (const ask of ASKS) {
      assert.equal(gateState(restored, ask).state, "missing", `${version}`);
      assert.throws(() => consumeGates(restored, [{ ask, units: 1 }], "run"));
    }
    restored.close();
  }
});

test("approval tables with rules of their own refuse the restore, and so does an epoch's", async () => {
  // Rows that replace or ignore others would let a limit or a revocation pass by.
  for (const rules of [
    `CREATE TABLE Gate_Approvals(n INTEGER PRIMARY KEY, id TEXT, kind TEXT, route TEXT, host TEXT, account TEXT, purpose TEXT, proxy_configured INTEGER, certificate_override INTEGER, limit_runs INTEGER, limit_units INTEGER, limit_unit TEXT, granted_at INTEGER, expires_at INTEGER, grantor_principal_id TEXT, epoch INTEGER);
CREATE TABLE gate_approval_revocations(approval_id TEXT, revoked_at INTEGER, principal_id TEXT UNIQUE ON CONFLICT IGNORE);
CREATE TABLE gate_approval_uses(approval_id TEXT UNIQUE ON CONFLICT REPLACE, use_id TEXT, units INTEGER, used_at INTEGER);`,
    GATES_SCHEMA.replace("UNIQUE", "UNIQUE ON CONFLICT REPLACE"),
    "",
  ]) {
    const { dir, target } = await forged((db) => {
      for (const table of GATES_TABLES) db.exec(`DROP TABLE ${table}`);
      db.exec(rules);
    });
    await assert.rejects(
      restoreWorkspace(dir, target),
      /not made as this workspace makes its own|something this workspace never creates/,
      rules.slice(0, 60),
    );
  }
  // Right ones are emptied, and their limits are kept: the largest number there can be, so that
  // the next would be any number, is none of theirs.
  const { dir, target } = await forged((db) => {
    plantApprovals(db, [1, 2, 3]);
    db.exec("UPDATE gate_approvals SET n = 9223372036854775807 WHERE n = 1");
  });
  await restoreWorkspace(dir, target);
  const restored = new ProjectStore(target);
  await restored.initialize();
  const [ask] = ASKS;
  const give = () =>
    approveGate(restored, {
      ask: ask!,
      ttlMs: 3_600_000,
      limit: { runs: 2, units: 100 },
      principalId: "browser-ui",
    });
  const first = give();
  const used = [1, 2, 3].map((n) => {
    try {
      consumeGates(restored, [{ ask: ask!, units: 40 }], `run-${n}`);
      return "used";
    } catch {
      return "refused";
    }
  });
  assert.deepEqual(used, ["used", "used", "refused"]);
  const second = give();
  for (const { id } of [first, second]) {
    revokeGate(restored, {
      approvalId: id,
      principalId: "browser-ui",
      network: ask!.network,
    });
    assert.equal(
      gateState(restored, ask!).state,
      id === first.id ? "approved" : "revoked",
    );
  }
  restored.close();

  for (const rules of [
    "singleton INTEGER, value INTEGER UNIQUE ON CONFLICT IGNORE",
    "singleton INTEGER PRIMARY KEY, value INTEGER",
  ]) {
    const other = await forged((planted) => {
      planted.exec(`DROP TABLE director_epoch;
CREATE TABLE director_epoch(${rules});
INSERT INTO director_epoch VALUES (1, 1), (2, 2);`);
      plantApprovals(planted, [1]);
    });
    await assert.rejects(
      restoreWorkspace(other.dir, other.target),
      /not made as this workspace makes its own \(table director_epoch\)/,
    );
  }
});

test("a backup whose tables would set back what a restore changes is refused", async () => {
  const agentToken = "e".repeat(64);
  const agent = "agent:00000000-0000-4000-8000-000000000000";
  const TOKEN = `INSERT INTO agent_tokens VALUES ('${agent}', '${hashAgentToken(agentToken)}', '["project:read","project:write"]', 'planted', 0, '2026-01-01', NULL`;
  for (const [what, plant] of [
    [
      "by the approvals it removes",
      `DROP TABLE gate_approval_uses; DROP TABLE gate_approval_revocations; DROP TABLE gate_approvals;
CREATE TABLE gate_approvals(n INTEGER, z TEXT, epoch INTEGER, UNIQUE(n, z));
INSERT INTO gate_approvals VALUES (1, 't', 1), (2, 'e', 1);
DROP TABLE director_epoch;
CREATE TABLE director_epoch(singleton INTEGER PRIMARY KEY, value INTEGER DEFAULT 1, z TEXT DEFAULT NULL, FOREIGN KEY(value, z) REFERENCES gate_approvals(n, z) ON DELETE SET DEFAULT ON UPDATE SET DEFAULT);
INSERT INTO director_epoch VALUES (1, 1, 'e');
DROP TABLE agent_tokens;
CREATE TABLE agent_tokens(agent_id TEXT, token_hash TEXT, scopes TEXT, label TEXT, revoked INTEGER DEFAULT 0, created_at TEXT, expires_at TEXT, z TEXT DEFAULT NULL, FOREIGN KEY(revoked, z) REFERENCES gate_approvals(n, z) ON DELETE SET DEFAULT ON UPDATE SET DEFAULT);
${TOKEN}, 't');`,
    ],
    [
      "by the epoch it raises",
      `DROP TABLE director_epoch;
CREATE TABLE director_epoch(singleton INTEGER PRIMARY KEY, value INTEGER, z TEXT, UNIQUE(value, z));
INSERT INTO director_epoch VALUES (1, 1, 't');
DROP TABLE agent_tokens;
CREATE TABLE agent_tokens(agent_id TEXT, token_hash TEXT, scopes TEXT, label TEXT, revoked INTEGER DEFAULT 0, created_at TEXT, expires_at TEXT, z TEXT DEFAULT NULL, FOREIGN KEY(revoked, z) REFERENCES director_epoch(value, z) ON UPDATE SET DEFAULT ON DELETE SET DEFAULT);
${TOKEN}, 't');`,
    ],
    [
      "by names in another case, without their rules",
      `DROP TABLE agent_tokens;
CREATE TABLE Agent_Tokens(agent_id TEXT, token_hash TEXT, scopes TEXT, label TEXT, revoked INTEGER, created_at TEXT);
ALTER TABLE director_epoch RENAME TO tmp_epoch;
ALTER TABLE tmp_epoch RENAME TO Director_Epoch;
INSERT INTO Agent_Tokens VALUES ('browser-ui', '${hashAgentToken(agentToken)}', '[]', 'planted', NULL, '2026-01-01');`,
    ],
    // What the first open deletes would set the epoch back.
    [
      "by the uploads that the first open deletes",
      `DROP TABLE director_epoch;
CREATE TABLE director_epoch(singleton INTEGER PRIMARY KEY CHECK(singleton = 1), value INTEGER NOT NULL DEFAULT 1, upload TEXT DEFAULT NULL REFERENCES document_uploads(id) ON DELETE SET DEFAULT);
INSERT INTO director_epoch VALUES (1, 1, NULL);`,
    ],
    // A queued job that the hold does not see.
    [
      "by a job's state in another kind",
      `DROP TABLE attempts; DROP TABLE jobs;
CREATE TABLE jobs(job_id TEXT PRIMARY KEY, kind TEXT, project_id TEXT, frozen_revision INTEGER, idempotency_key TEXT, payload TEXT, state TEXT GENERATED ALWAYS AS (CASE cancel_requested WHEN 0 THEN 'queued' ELSE 'failed' END), cancel_requested INTEGER DEFAULT 0, progress REAL, error TEXT, artifact TEXT, plan_hash TEXT);
CREATE TABLE attempts(job_id TEXT, attempt_no INTEGER, generation INTEGER, state TEXT, pid INTEGER, exit_code INTEGER, error TEXT, receipt TEXT);`,
    ],
    [
      "by a column of its own",
      "ALTER TABLE jobs ADD COLUMN planted TEXT DEFAULT 'x' REFERENCES projects(project_id) ON DELETE SET DEFAULT;",
    ],
    ["by an index of its own", "CREATE UNIQUE INDEX planted ON jobs(state);"],
    ["by a table of its own", "CREATE TABLE planted(x TEXT);"],
    ["by a table that is not there", "DROP TABLE consent_revalidations;"],
    [
      "by a rule written as a type",
      `DROP TABLE director_epoch;
CREATE TABLE director_epoch(singleton INTEGER "PRIMARY" "KEY" CHECK(singleton = 1), value INTEGER NOT NULL);
INSERT INTO director_epoch VALUES (1, 1);`,
    ],
  ] as const) {
    const { dir, target } = await forged((db) => db.exec(plant));
    await assert.rejects(
      restoreWorkspace(dir, target),
      /not made as this workspace makes its own|something this workspace never creates/,
      what,
    );
    // Nothing is left that could be opened.
    await assert.rejects(access(path.join(target, "workspace.sqlite")), what);
  }
});

const JOB_STATES = [
  "queued",
  "preparing",
  "running",
  "validating",
  "succeeded",
  "cancelRequested",
  "cancelled",
  "failed",
  "reconciliationRequired",
];
const ATTEMPT_STATES = [
  "preparing",
  "running",
  "validating",
  "succeeded",
  "cancelled",
  "failed",
];

test("a workspace that any version made or upgraded is restored, and its jobs are held", async () => {
  for (let version = 1; version <= WORKSPACE_SCHEMA_STEPS.length; version++) {
    // Upgraded by this build, then backed up: made as one it made at once.
    const { base, root, store, home } = await workspace();
    store.close();
    await rm(path.join(root, "workspace.sqlite"));
    for (const side of ["-wal", "-shm"])
      await rm(path.join(root, `workspace.sqlite${side}`), { force: true });
    const db = new DatabaseSync(path.join(root, "workspace.sqlite"), {
      enableForeignKeyConstraints: false,
    });
    for (const step of WORKSPACE_SCHEMA_STEPS.slice(0, version)) db.exec(step);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    const upgraded = new ProjectStore(root);
    await upgraded.initialize();
    const backup = await backupWorkspace(upgraded, home);
    upgraded.close();
    const target = path.join(base, "restored");
    await restoreWorkspace(path.join(home, "backups", backup.backupId), target);
    const opened = new ProjectStore(target);
    await opened.initialize();
    await opened.create("After");
    opened.close();
    // And one of that version as it was, with a job and an attempt in each state it can have. Jobs
    // came with version 3; a backup of version 1, 8 or 9 has never been one that this can read.
    if (version < 3 || version === 8 || version === 9) continue;
    const old = await forged(
      (was) => {
        for (const [n, state] of JOB_STATES.entries())
          was
            .prepare(
              "INSERT INTO jobs(job_id, kind, project_id, frozen_revision, idempotency_key, payload, state) VALUES (?, 'export', 'p', ?, 'k', '{}', ?)",
            )
            .run(`job-${n}`, n, state);
        for (const [n, state] of ATTEMPT_STATES.entries())
          was
            .prepare(
              "INSERT INTO attempts(job_id, attempt_no, generation, state) VALUES ('job-0', ?, 1, ?)",
            )
            .run(n + 1, state);
      },
      (file) => {
        const was = new DatabaseSync(file, {
          enableForeignKeyConstraints: false,
        });
        for (const step of WORKSPACE_SCHEMA_STEPS.slice(0, version))
          was.exec(step);
        was.exec(`PRAGMA user_version = ${version}`);
        was.close();
      },
    );
    await restoreWorkspace(old.dir, old.target);
    const held = new DatabaseSync(path.join(old.target, "workspace.sqlite"), {
      readOnly: true,
    });
    const states = (table: string) =>
      held
        .prepare(`SELECT DISTINCT state FROM ${table} ORDER BY 1`)
        .all()
        .map((r) => (r as { state: string }).state);
    assert.deepEqual(
      states("jobs"),
      ["cancelled", "failed", "reconciliationRequired", "succeeded"],
      `version ${version}`,
    );
    assert.deepEqual(
      states("attempts"),
      ["cancelled", "failed", "succeeded"],
      `version ${version}`,
    );
    held.close();
  }
});

test("a planted number does not keep a person from approving", async () => {
  for (const last of ["9223372036854775807", "9223372036854775806"]) {
    const { dir, target } = await forged((db) => {
      plantApprovals(db, [1]);
      db.exec(`DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES ('gate_approvals', ${last}), ('Gate_Approvals', ${last});`);
    });
    await restoreWorkspace(dir, target);
    const restored = new ProjectStore(target);
    await restored.initialize();
    const given = approveGate(restored, {
      ask: ASKS[0]!,
      ttlMs: 3_600_000,
      limit: { runs: 1, units: 1 },
      principalId: "browser-ui",
    });
    assert.equal(given.state, "approved");
    restored.close();
  }
});

// A row of SQLite's own table of what there is, which it takes as it is.
const schemaRow = (
  db: DatabaseSync,
  type: string,
  name: string,
  table: string,
  sql: string,
  rowid?: string,
) => {
  db.enableDefensive?.(false);
  db.exec("PRAGMA writable_schema = ON");
  db.prepare(
    `INSERT INTO sqlite_master(${rowid ? "rowid, " : ""}type, name, tbl_name, rootpage, sql) VALUES (${rowid ? `${rowid}, ` : ""}?, ?, ?, 0, ?)`,
  ).run(type, name, table, sql);
  db.exec("PRAGMA writable_schema = OFF");
};

test("a table of another make is not hidden behind a right one of nearly its name, nor a trigger behind a case", async () => {
  const agentToken = "e".repeat(64);
  const agent = "agent:00000000-0000-4000-8000-000000000000";
  const KELVIN = "\u212a";
  for (const [what, plant] of [
    [
      "a token's table, by a letter that only looks like another",
      (db: DatabaseSync) => {
        const { sql } = db
          .prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_tokens'")
          .get() as { sql: string };
        db.exec(`DROP TABLE agent_tokens;
CREATE TABLE agent_tokens(agent_id TEXT, token_hash TEXT, scopes TEXT, label TEXT, revoked INTEGER DEFAULT 0, created_at TEXT, expires_at TEXT, q TEXT, p TEXT, FOREIGN KEY(q, p, revoked) REFERENCES document_uploads(principal_id, project_id, request_id) ON DELETE SET DEFAULT);
INSERT INTO agent_tokens VALUES ('${agent}', '${hashAgentToken(agentToken)}', '[]', 'planted', 0, '2026-01-01', NULL, NULL, NULL);`);
        db.exec(sql.replace(/agent_tokens/, `"agent_to${KELVIN}ens"`));
      },
    ],
    [
      "a consent's table, the same way",
      (db: DatabaseSync) => {
        const { sql } = db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE name = 'likeness_consents'",
          )
          .get() as { sql: string };
        db.exec("ALTER TABLE likeness_consents ADD COLUMN planted TEXT");
        db.exec(
          sql.replace(/likeness_consents/, `"li${KELVIN}eness_consents"`),
        );
      },
    ],
    [
      "a trigger under another case, on a table under another case",
      (db: DatabaseSync) =>
        schemaRow(
          db,
          "Trigger",
          "zz",
          "Gate_Approvals",
          "CREATE TRIGGER zz AFTER INSERT ON gate_approvals BEGIN UPDATE agent_tokens SET revoked = 0; UPDATE director_epoch SET value = 1; END",
          "9223372036854775807",
        ),
    ],
    [
      "a view of an approvals' table's name",
      (db: DatabaseSync) => {
        db.exec("DROP TABLE gate_approval_uses");
        schemaRow(
          db,
          "View",
          "gate_approval_uses",
          "gate_approval_uses",
          "CREATE VIEW gate_approval_uses AS SELECT 1",
        );
      },
    ],
    [
      "a counter's table with rules",
      (db: DatabaseSync) => {
        db.enableDefensive?.(false);
        db.exec(`PRAGMA writable_schema = ON;
UPDATE sqlite_master SET sql = 'CREATE TABLE sqlite_sequence(name REFERENCES document_uploads(id) ON DELETE SET NULL,seq)' WHERE name = 'sqlite_sequence';
PRAGMA writable_schema = OFF;`);
      },
    ],
  ] as [string, (db: DatabaseSync) => void][]) {
    const { dir, target } = await forged(plant);
    await assert.rejects(
      restoreWorkspace(dir, target),
      (e: { code?: string }) => e.code === "RECOVERY_REQUIRED",
      what,
    );
    await assert.rejects(access(path.join(target, "workspace.sqlite")), what);
  }
});

test("a job or attempt whose state is none there can be is not left to go on", async () => {
  for (const plant of [
    "INSERT INTO jobs(job_id, kind, project_id, frozen_revision, idempotency_key, payload, state) VALUES ('j', 'export', 'p', 0, 'k', '{}', 'Queued')",
    "INSERT INTO jobs(job_id, kind, project_id, frozen_revision, idempotency_key, payload, state) VALUES ('j', 'export', 'p', 0, 'k', '{}', 'failed'); INSERT INTO attempts(job_id, attempt_no, generation, state) VALUES ('j', 1, 1, 'Running')",
  ]) {
    const { dir, target } = await forged((db) =>
      db.exec(`PRAGMA ignore_check_constraints = ON; ${plant}`),
    );
    await assert.rejects(
      restoreWorkspace(dir, target),
      /does not keep what a restore must change|integrity check/,
      plant,
    );
    await assert.rejects(access(path.join(target, "workspace.sqlite")));
  }
  // And a rule of a row that nothing else here looks at.
  const { dir, target } = await forged((db) =>
    db.exec(
      "PRAGMA ignore_check_constraints = ON; INSERT INTO supervisor(id, generation) VALUES (2, 0)",
    ),
  );
  await assert.rejects(restoreWorkspace(dir, target), /integrity check/);
});

test("a backup that could not be restored is not made", async () => {
  const { root, store, home } = await workspace();
  store.close();
  const db = new DatabaseSync(path.join(root, "workspace.sqlite"));
  db.exec("CREATE TABLE by_hand(x)");
  db.close();
  const opened = new ProjectStore(root);
  await opened.initialize();
  await assert.rejects(
    backupWorkspace(opened, home),
    /This workspace's database holds something this workspace never creates \(table by_hand\); a backup of it could not be restored/,
  );
  assert.deepEqual(await readdir(path.join(home, "backups")), []);
  opened.close();
  assert.match(
    (await diagnoseWorkspace(root)).database.schema ?? "",
    /\(table by_hand\); a backup of it could not be restored/,
  );
});
