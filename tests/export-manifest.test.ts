// MPR-701: the export provenance manifest. The first part builds manifests from made-up revisions
// (pure, no FFmpeg); the second exports for real and reads, verifies and tampers with the result.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EXPORT_MANIFEST_LIMITS,
  ExportManifestSchema,
  REPORT_CLOSING,
  buildExportManifest,
  manifestHashOf,
  manifestText,
  provenanceReport,
  verifyExportFiles,
  verifyExportManifest,
  type ExportManifestInput,
} from "../core/export-manifest.ts";
import type { CanonicalProject } from "../core/canonical.ts";
import type { TakeRecord } from "../core/take-record.ts";
import { ProjectStore } from "../core/store.ts";
import { JobSupervisor } from "../core/jobs.ts";
import { execute, Scopes, type Scope } from "../core/command/registry.ts";
import { CommandError, toCommandError } from "../core/command/errors.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const SECRET_NAME = "holiday-in-riyadh-private.mp4";
const PROMPT = "a red fox crossing a snowy road at dusk";
const SEED = 987654321;

// A made-up revision: one video track with a generated clip, a rendered clip, an imported clip and
// a title; one audio track with an imported clip.
function revision(clipCount = 0) {
  const v = randomUUID();
  const a = randomUUID();
  const assets = {
    generated: {
      id: randomUUID(),
      name: SECRET_NAME,
      kind: "video" as const,
      hash: sha("gen"),
      bytes: 1000,
    },
    rendered: {
      id: randomUUID(),
      name: "C:\\Users\\someone\\render.mp4",
      kind: "video" as const,
      hash: sha("ren"),
      bytes: 2000,
    },
    imported: {
      id: randomUUID(),
      name: "Grandma's birthday.mp4",
      kind: "video" as const,
      hash: sha("imp"),
      bytes: 3000,
    },
    audio: {
      id: randomUUID(),
      name: "https://example.com/song.mp3",
      kind: "audio" as const,
      hash: sha("aud"),
      bytes: 400,
    },
  };
  const clip = (trackId: string, assetId: string | null, start: number) => ({
    id: randomUUID(),
    trackId,
    assetId,
    startTicks: start * 705_600_000,
    durationTicks: 705_600_000,
    sourceStartTicks: 0,
  });
  const clips = [
    clip(v, assets.generated.id, 0),
    clip(v, assets.rendered.id, 1),
    clip(v, assets.imported.id, 2),
    clip(v, null, 3),
    clip(a, assets.audio.id, 0),
  ];
  for (let i = 0; i < clipCount; i++) clips.push(clip(v, null, 4 + i));
  const project = {
    id: randomUUID(),
    revision: 7,
    output: { width: 320, height: 180, fps: { num: 30, den: 1 } },
    tracks: [
      { id: v, kind: "video" },
      { id: a, kind: "audio" },
    ],
    clips,
    assets: Object.values(assets),
    documents: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        kind: "editProposal",
        schemaVersion: 1,
        contentHash: sha("p3"),
      },
    ],
  } as unknown as CanonicalProject;
  return { project, assets, clips };
}

function records(
  assets: ReturnType<typeof revision>["assets"],
  consentAsset: string,
) {
  const gen = {
    format: "yamakan.take-record",
    formatVersion: 1,
    origin: "generation",
    route: "kaggle",
    source: { generationId: randomUUID() },
    recipe: { id: "cogvideox-2b-t2v", hash: sha("recipe") },
    model: {
      id: "zai-org/CogVideoX-2b",
      revision: "1137dacfc2c9c012bed6a0793f4ecf2ca8e7ba01",
      manifestHash: sha("model"),
      licence: "Apache-2.0",
    },
    operation: "textToVideo",
    request: {
      kind: "generation",
      prompt: PROMPT,
      promptHash: sha(PROMPT),
      seed: SEED,
      width: 720,
      height: 480,
      durationFrames: 49,
      fps: 8,
      steps: 50,
    },
    inputs: [
      { assetId: randomUUID(), assetHash: consentAsset, role: "reference" },
    ],
    output: { sha256: assets.generated.hash },
    reported: {
      model: { id: "zai-org/CogVideoX-2b", version: null },
      seed: SEED,
    },
    timings: { startedAt: 1, endedAt: 2, importedAt: 3 },
    usage: { wallMs: 10, quotaSeconds: 1 },
    derivedFromTakeId: null,
    derivedFromRecordHash: null,
    revisionNote: null,
    changedFields: [],
  } as unknown as TakeRecord;
  const ren = {
    format: "yamakan.take-record",
    formatVersion: 1,
    origin: "render",
    route: "blender",
    source: { jobId: randomUUID() },
    recipe: null,
    model: null,
    operation: "render",
    request: {
      kind: "render",
      blenderVersion: "5.3.0",
      sceneFormat: "yamakan.scene3d/1",
      sceneHash: sha("scene"),
      width: 320,
      height: 180,
      fps: 30,
      frames: 30,
      samples: 16,
      camera: { focalLengthMm: 35, sensorWidthMm: 36 },
      moves: { orbitDegrees: 0 },
    },
    inputs: [],
    output: { sha256: assets.rendered.hash },
    reported: null,
    timings: { startedAt: null, endedAt: null, importedAt: null },
    usage: { wallMs: null, quotaSeconds: null },
    derivedFromTakeId: null,
    derivedFromRecordHash: null,
    revisionNote: null,
    changedFields: [],
  } as unknown as TakeRecord;
  return new Map([
    [sha("gen-record"), gen],
    [sha("ren-record"), ren],
  ]);
}

function input(
  overrides: Partial<ExportManifestInput> = {},
  clipCount = 0,
): ExportManifestInput {
  const { project, assets } = revision(clipCount);
  const consentId = randomUUID();
  const revoked = randomUUID();
  const personPhoto = sha("photo-of-a-person");
  return {
    subject: {
      jobId: randomUUID(),
      attempt: 1,
      sha256: sha("video"),
      bytes: 12345,
      width: 320,
      height: 180,
      frameRate: { num: 30, den: 1 },
      durationFrames: 120,
      hasAudio: true,
      normalizeLoudness: false,
      madeAtMs: 1_764_590_400_000,
    },
    project: {
      canonical: project,
      snapshotHash: sha("snap"),
      planHash: sha("plan"),
    },
    render: { segments: 1, variant: null, loudness: null },
    tools: {
      yamakan: { version: "0.1.0", commit: null },
      rendererVersion: 7,
      ffmpeg: {
        receipt: "yamakan.ffmpeg-win64-r8/3",
        version: "7.1.5",
        sha256: sha("ffmpeg"),
      },
      ffprobe: { sha256: sha("ffprobe") },
      libass: { version: "0.17.3", api: 1 },
      blender: {
        version: "5.3.0",
        commit: "02f0899d78e374b63e7181d9061e1f7ab03419cc",
      },
    },
    records: records(assets, personPhoto),
    takes: [
      {
        documentId: randomUUID(),
        storyContentHash: sha("story"),
        shotId: randomUUID(),
        takeId: randomUUID(),
        assetHash: assets.generated.hash,
        recordHash: sha("gen-record"),
      },
    ],
    ledger: new Map(),
    consentLinks: new Map([[assets.generated.hash, [consentId, revoked]]]),
    consents: [
      { id: consentId, purpose: "likeness-generate", state: "active" },
      { id: revoked, purpose: "likeness-generate", state: "revoked" },
    ],
    history: [
      {
        revision: 0,
        operation: "project.create",
        principalId: "browser-ui",
        proposalsAdded: [],
        proposalsRemoved: [],
      },
      {
        revision: 1,
        operation: "proposal.create",
        principalId: "agent:abc123",
        proposalsAdded: [
          {
            documentId: "11111111-1111-4111-8111-111111111111",
            contentHash: sha("p1"),
          },
        ],
        proposalsRemoved: [],
      },
      {
        revision: 2,
        operation: "proposal.create",
        principalId: "agent:abc123",
        proposalsAdded: [
          {
            documentId: "22222222-2222-4222-8222-222222222222",
            contentHash: sha("p2"),
          },
        ],
        proposalsRemoved: [],
      },
      {
        revision: 3,
        operation: "proposal.apply",
        principalId: "browser-ui",
        proposalsAdded: [],
        proposalsRemoved: ["11111111-1111-4111-8111-111111111111"],
      },
      {
        revision: 4,
        operation: "proposal.discard",
        principalId: "browser-ui",
        proposalsAdded: [],
        proposalsRemoved: ["22222222-2222-4222-8222-222222222222"],
      },
      {
        revision: 5,
        operation: "proposal.create",
        principalId: "agent:abc123",
        proposalsAdded: [
          {
            documentId: "33333333-3333-4333-8333-333333333333",
            contentHash: sha("p3"),
          },
        ],
        proposalsRemoved: [],
      },
      {
        revision: 7,
        operation: "project.applyBatch",
        principalId: "browser-ui",
        proposalsAdded: [],
        proposalsRemoved: [],
      },
    ],
    catalogLicence: () => null,
    notRecorded: [{ subject: "build", id: "yamakan", field: "commit" }],
    ...overrides,
  };
}

test("a manifest is hash-bound, deterministic and reads back", () => {
  const i = input();
  const m = buildExportManifest(i);
  assert.equal(m.manifestHash, manifestHashOf(m));
  assert.deepEqual(verifyExportManifest(manifestText(m)), m);
  assert.equal(
    manifestText(buildExportManifest(i)),
    manifestText(m),
    "the same input gives the same bytes",
  );
  assert.ok(manifestText(m).endsWith("}\n"));
  assert.ok(!manifestText(m).includes("\r"));
  // Media sorted by hash, every asset on the timeline once, every clip once.
  const hashes = m.media.map((x) => x.sha256);
  assert.deepEqual(hashes, [...hashes].sort());
  assert.equal(m.media.length, 4);
  assert.equal(m.clips.length, 5);
});

test("each file's origin follows one rule, and how it was made is stated without prompt or seed", () => {
  const i = input();
  const m = buildExportManifest(i);
  const by = (h: string) => m.media.find((x) => x.sha256 === h)!;
  const { assets } = {
    assets: Object.fromEntries(
      i.project.canonical.assets.map((a) => [a.name, a]),
    ),
  };
  const gen = by(assets[SECRET_NAME].hash);
  assert.equal(gen.origin, "generated");
  assert.equal(gen.made?.kind, "generation");
  assert.equal(gen.model?.licence, "Apache-2.0");
  assert.equal(gen.recordHash, sha("gen-record"));
  assert.equal(
    gen.promptHash,
    null,
    "no prompt hash without an opted-in export",
  );
  assert.equal(gen.consentIds.length, 2);
  const ren = by(sha("ren"));
  assert.equal(ren.origin, "rendered");
  assert.equal(ren.made?.kind, "render");
  const imp = by(sha("imp"));
  assert.equal(imp.origin, "imported");
  assert.equal(imp.made, null);
  assert.ok(m.clips.some((c) => c.origin === "title" && c.assetId === null));
  assert.ok(
    m.clips.find((c) => gen.assetIds.includes(c.assetId ?? ""))?.take,
    "the generated clip names its take",
  );
  // The licence of a file is never inferred: it is listed as not recorded.
  assert.ok(
    m.notRecorded.some((n) => n.id === "all" && n.field === "licence") &&
      imp.licence === null,
  );
});

test("a stored manifest holds no prompt, seed, name, path, URL or token", () => {
  const text = manifestText(buildExportManifest(input()));
  for (const forbidden of [
    PROMPT,
    String(SEED),
    SECRET_NAME,
    "Grandma",
    "C:\\",
    "\\Users",
    "https://",
    "example.com",
    "Bearer",
    "riyadh",
  ])
    assert.ok(
      !text.toLowerCase().includes(forbidden.toLowerCase()),
      `the manifest holds ${forbidden}`,
    );
  const report =
    provenanceReport(verifyExportManifest(text), "en").text +
    provenanceReport(verifyExportManifest(text), "ar").text;
  for (const forbidden of [
    PROMPT,
    String(SEED),
    SECRET_NAME,
    "Grandma",
    "C:\\",
    "https://",
  ])
    assert.ok(!report.includes(forbidden), `the report holds ${forbidden}`);
});

test("one changed byte, a changed field or a wrong video is found", () => {
  const m = buildExportManifest(input());
  const text = manifestText(m);
  const flipped = text.replace(
    m.subject.sha256,
    m.subject.sha256.replace(/^./, (c) => (c === "a" ? "b" : "a")),
  );
  assert.throws(
    () => verifyExportManifest(flipped),
    (e: unknown) => e instanceof CommandError && e.code === "RECOVERY_REQUIRED",
  );
  assert.throws(() => verifyExportManifest(text.slice(0, -10)), CommandError);
  assert.throws(
    () => verifyExportManifest(" ".repeat(EXPORT_MANIFEST_LIMITS.bytes + 1)),
    CommandError,
  );
  // A manifest rewritten with a matching hash but an unknown key is still refused by its format.
  const extra = { ...m, extra: 1 } as Record<string, unknown>;
  extra.manifestHash = manifestHashOf(extra as never);
  assert.throws(
    () => verifyExportManifest(JSON.stringify(extra)),
    CommandError,
  );
  const ok = verifyExportFiles({
    manifestText: text,
    videoSha256: m.subject.sha256,
    videoBytes: m.subject.bytes,
  });
  assert.equal(ok.ok, true);
  const other = verifyExportFiles({
    manifestText: text,
    videoSha256: sha("other"),
    videoBytes: m.subject.bytes,
  });
  assert.equal(other.ok, false);
  assert.equal(other.checks.find((c) => c.check === "video.sha256")?.ok, false);
});

test("a revoked consent is listed as revoked, with no name", () => {
  const m = buildExportManifest(input());
  assert.deepEqual(m.consents.map((c) => c.state).sort(), [
    "active",
    "revoked",
  ]);
  const report = provenanceReport(m, "en").text;
  assert.match(report, /revoked/);
});

test("edits and proposals are read from the revision's own chain", () => {
  const m = buildExportManifest(input());
  assert.equal(m.history.revisions, 7);
  const outcome = Object.fromEntries(
    m.history.proposals.map((p) => [p.documentId[0], p.outcome]),
  );
  assert.deepEqual(outcome, {
    "1": "applied",
    "2": "discarded",
    "3": "pending",
  });
  const applied = m.history.proposals.find((p) => p.outcome === "applied")!;
  assert.equal(applied.filedBy, "agent:abc123");
  assert.equal(applied.settledBy, "browser-ui");
  assert.equal(applied.settledRevision, 3);
  assert.deepEqual(
    m.history.authors.map((a) => [a.principal, a.kind]),
    [
      ["agent:abc123", "agent"],
      ["browser-ui", "person"],
    ],
  );
});

test("past a limit the build refuses; nothing is cut silently", () => {
  assert.throws(
    () => buildExportManifest(input({}, EXPORT_MANIFEST_LIMITS.clips)),
    (e: unknown) => e instanceof CommandError && e.code === "LIMIT_EXCEEDED",
  );
});

test("version 1 already reads an OTIO subject (reserved for MPR-702)", () => {
  const m = buildExportManifest(input());
  const otio = {
    ...m,
    subject: {
      kind: "otio",
      jobId: null,
      attempt: null,
      sha256: sha("otio"),
      bytes: 10,
      container: null,
      width: null,
      height: null,
      frameRate: null,
      durationFrames: null,
      hasAudio: null,
      normalizeLoudness: null,
      madeAtMs: 1,
    },
    project: { ...m.project, planHash: null },
    tools: { ...m.tools, ffmpeg: null, ffprobe: null, libass: null },
    render: null,
  } as Record<string, unknown>;
  otio.manifestHash = manifestHashOf(otio as never);
  assert.equal(ExportManifestSchema.safeParse(otio).success, true);
  assert.equal(verifyExportManifest(JSON.stringify(otio)).subject.kind, "otio");
});

test("the report reads in English and Arabic, bounded, and says what it is not", () => {
  const m = buildExportManifest(input());
  for (const lang of ["en", "ar"] as const) {
    const r = provenanceReport(m, lang);
    assert.ok(r.text.endsWith(REPORT_CLOSING[lang]));
    assert.ok(r.text.length <= EXPORT_MANIFEST_LIMITS.reportChars);
    assert.ok(r.sections.length >= 8);
  }
  assert.match(provenanceReport(m, "ar").text, /طُبِّق/);
  assert.match(provenanceReport(m, "en").text, /applied at revision 3/);
});

test("a maximal manifest builds quickly (founder host budget 100 ms; this bound is for CI)", () => {
  const base = input();
  const v = (base.project.canonical.tracks as { id: string }[])[0].id;
  const assets = Array.from({ length: 200 }, (_, i) => ({
    id: randomUUID(),
    name: `n${i}`,
    kind: "video" as const,
    hash: sha(`m${i}`),
    bytes: 100,
  }));
  const clips = assets.map((a, i) => ({
    id: randomUUID(),
    trackId: v,
    assetId: a.id,
    startTicks: i * 705_600_000,
    durationTicks: 705_600_000,
    sourceStartTicks: 0,
  }));
  const canonical = {
    ...base.project.canonical,
    assets,
    clips,
  } as unknown as CanonicalProject;
  const t0 = performance.now();
  const m = buildExportManifest({
    ...base,
    project: { ...base.project, canonical },
    records: new Map(),
    takes: [],
    consentLinks: new Map(),
    consents: [],
  });
  const ms = performance.now() - t0;
  assert.equal(m.media.length, 200);
  assert.equal(m.clips.length, 200);
  assert.ok(Buffer.byteLength(manifestText(m)) < EXPORT_MANIFEST_LIMITS.bytes);
  assert.ok(ms < 2000, `built in ${ms.toFixed(1)} ms`);
  console.log(`maximal manifest built in ${ms.toFixed(1)} ms`);
});

test("one file imported twice is one media file with both asset ids", () => {
  const base = input();
  const canonical = base.project.canonical as unknown as {
    assets: {
      id: string;
      name: string;
      kind: string;
      hash: string;
      bytes: number;
    }[];
    clips: {
      id: string;
      trackId: string;
      assetId: string | null;
      startTicks: number;
      durationTicks: number;
      sourceStartTicks: number;
    }[];
  };
  const original = canonical.assets.find((a) => a.hash === sha("imp"))!;
  const again = { ...original, id: randomUUID(), name: "again.mp4" };
  const clip = {
    ...canonical.clips.find((c) => c.assetId === original.id)!,
    id: randomUUID(),
    assetId: again.id,
    startTicks: 50 * 705_600_000,
  };
  const project = {
    ...canonical,
    assets: [...canonical.assets, again],
    clips: [...canonical.clips, clip],
  } as unknown as CanonicalProject;
  const m = buildExportManifest({
    ...base,
    project: { ...base.project, canonical: project },
  });
  const one = m.media.filter((x) => x.sha256 === original.hash);
  assert.equal(one.length, 1);
  assert.deepEqual(one[0].assetIds, [original.id, again.id].sort());
  assert.equal(
    m.clips.filter((c) => c.assetId === original.id || c.assetId === again.id)
      .length,
    2,
  );
});

test("a record's free text is kept only in the forms an engine names a model", () => {
  const base = input();
  const records = new Map(base.records);
  const [hash, record] = [...records].find(
    ([, r]) => r.origin === "generation",
  )!;
  records.set(hash, {
    ...record,
    model: {
      id: "https://example.com/C:/Users/someone/model.safetensors",
      revision: "C:\\Users\\someone",
      manifestHash: null,
      licence: "see https://example.com/licence",
    },
  } as TakeRecord);
  const m = buildExportManifest({ ...base, records });
  const text = manifestText(m);
  assert.ok(!text.includes("example.com") && !text.includes("Users"));
  const media = m.media.find((x) => x.recordHash === hash)!;
  assert.deepEqual(media.model, {
    id: null,
    revision: null,
    manifestHash: null,
    licence: null,
  });
  assert.ok(m.notRecorded.some((n) => n.field === "model.id"));
  assert.ok(m.notRecorded.some((n) => n.field === "model.licence"));
});

test("a proposal an undo took away reads as removed, and an expired consent as past its end", () => {
  const base = input();
  // The revision no longer holds the third proposal: no apply or discard settled it.
  const canonical = {
    ...base.project.canonical,
    documents: [],
  } as unknown as CanonicalProject;
  const m = buildExportManifest({
    ...base,
    project: { ...base.project, canonical },
    consents: base.consents.map((c) =>
      c.state === "active" ? { ...c, state: "expired" as const } : c,
    ),
  });
  assert.equal(
    m.history.proposals.find((p) => p.documentId.startsWith("3"))?.outcome,
    "removed",
  );
  assert.match(
    provenanceReport(m, "en").text,
    /taken away by an undo or a restore/,
  );
  assert.match(provenanceReport(m, "en").text, /past its end/);
  assert.match(provenanceReport(m, "ar").text, /منتهية المدة/);
});

// ---------------------------------------------------------------------------------------------
// Real exports (FFmpeg and the process owner): the qualify CI job runs these.

const bases: string[] = [];
const handles: { close(): unknown }[] = [];
after(async () => {
  for (const h of handles.reverse()) await h.close();
  await Promise.all(bases.map((b) => rm(b, { recursive: true, force: true })));
});

async function exporting() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-manifest-"));
  bases.push(root);
  const store = new ProjectStore(root);
  handles.push(store);
  await store.initialize();
  const created = await store.create("Provenance");
  const project = await store.save(
    {
      ...created,
      width: 320,
      height: 180,
      clips: [
        {
          id: randomUUID(),
          trackId: created.tracks[0].id,
          assetId: null,
          startFrame: 0,
          durationFrames: 30,
          sourceFrame: 0,
          title: "Provenance",
        },
      ],
    },
    0,
  );
  return { store, project };
}
async function settled(supervisor: JobSupervisor, jobId: string, ms = 90000) {
  for (let t = 0; t < ms; t += 50) {
    const job = supervisor.status(jobId);
    if (["COMPLETED", "FAILED", "CANCELLED"].includes(job.state)) return job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`job ${jobId} did not settle`);
}
const fileHash = (text: string) =>
  createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const fileSha = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

test("a real export writes its manifest beside the video, bound to it, and the commands read and verify it", async () => {
  const { store, project } = await exporting();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  await queue.start();
  const job = await queue.submit(project.id, "provenance");
  const done = await settled(queue, job.id);
  assert.equal(done.state, "COMPLETED", done.error ?? "");
  const folder = await store.file(project.id, "exports", job.id);
  assert.deepEqual((await readdir(folder)).sort(), [
    "manifest-1.json",
    "render-1.mp4",
  ]);
  const manifestFile = path.join(folder, "manifest-1.json");
  const manifestSha = await fileSha(manifestFile);
  assert.equal(
    done.manifestSha256,
    manifestSha,
    "the job view states the manifest's hash",
  );
  const m = verifyExportManifest(await readFile(manifestFile, "utf8"));
  assert.equal(
    m.subject.kind === "video" && m.subject.sha256,
    await fileSha(path.join(folder, "render-1.mp4")),
  );
  assert.equal(m.project.revision, project.revision);
  assert.equal(m.clips.length, 1);
  assert.equal(m.clips[0].origin, "title");
  const person = {
    store,
    queue,
    principal: {
      id: "browser-ui" as const,
      scopes: new Set(Scopes) as ReadonlySet<Scope>,
    },
  };
  const read = (
    await execute(person, "yamakan.export.manifest", { jobId: job.id })
  ).result as { sha256: string };
  assert.equal(read.sha256, manifestSha);
  for (const language of ["en", "ar"] as const) {
    const report = (
      await execute(person, "yamakan.export.provenanceReport", {
        jobId: job.id,
        language,
      })
    ).result as { text: string };
    assert.ok(report.text.endsWith(REPORT_CLOSING[language]));
  }
  await assert.rejects(
    execute(person, "yamakan.export.provenanceReport", {
      jobId: job.id,
      prompts: "text",
    }),
    /FD-2/,
  );
  const verified = (
    await execute(person, "yamakan.export.verify", { jobId: job.id })
  ).result as { ok: boolean; checks: { check: string; ok: boolean }[] };
  assert.equal(verified.ok, true, JSON.stringify(verified.checks));
  // A token that may only read jobs, or only render, is refused all three.
  for (const scope of ["job:read", "render:execute"] as const) {
    const agent = {
      store,
      queue,
      principal: {
        id: `agent:${scope.replace(":", "")}` as `agent:${string}`,
        scopes: new Set([scope]) as ReadonlySet<Scope>,
      },
    };
    for (const op of [
      "yamakan.export.manifest",
      "yamakan.export.provenanceReport",
      "yamakan.export.verify",
    ])
      await assert.rejects(
        execute(agent, op as never, { jobId: job.id } as never),
        (e: unknown) => e instanceof CommandError && e.code === "SCOPE_DENIED",
      );
  }
  // A changed video is found by verify; a changed manifest is refused by the read.
  const video = path.join(folder, "render-1.mp4");
  const original = await readFile(video);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 0xff;
  await writeFile(video, changed);
  const afterVideo = (
    await execute(person, "yamakan.export.verify", { jobId: job.id })
  ).result as { ok: boolean; checks: { check: string; ok: boolean }[] };
  assert.equal(afterVideo.ok, false);
  assert.equal(afterVideo.checks.find((c) => c.check === "video")?.ok, false);
  await writeFile(video, original);
  const text = await readFile(manifestFile, "utf8");
  await writeFile(
    manifestFile,
    text.replace('"formatVersion": 1', '"formatVersion": 1 '),
  );
  await assert.rejects(
    execute(person, "yamakan.export.manifest", { jobId: job.id }),
    (e: unknown) => e instanceof CommandError && e.code === "RECOVERY_REQUIRED",
  );
  await writeFile(manifestFile, text);
  assert.equal(
    (
      (await execute(person, "yamakan.export.verify", { jobId: job.id }))
        .result as { ok: boolean }
    ).ok,
    true,
  );
  await queue.close();
});

test("the manifest describes the frozen revision, not a later head", async () => {
  const { store, project } = await exporting();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  // Queued before the worker runs, then the project is edited.
  const job = await queue.submit(project.id, "frozen");
  const edited = await store.save(
    {
      ...project,
      clips: [
        ...project.clips,
        {
          id: randomUUID(),
          trackId: project.tracks[0].id,
          assetId: null,
          startFrame: 30,
          durationFrames: 30,
          sourceFrame: 0,
          title: "Later",
        },
      ],
    },
    project.revision,
  );
  await queue.start();
  const done = await settled(queue, job.id);
  assert.equal(done.state, "COMPLETED", done.error ?? "");
  const m = verifyExportManifest(
    await readFile(
      await store.file(project.id, "exports", job.id, "manifest-1.json"),
      "utf8",
    ),
  );
  assert.equal(m.project.revision, project.revision);
  assert.notEqual(m.project.revision, edited.revision);
  assert.equal(m.clips.length, 1);
  await queue.close();
});

// Each point between rendering and success: a crash there leaves nothing of the attempt, and the
// retry writes its own video and manifest.
for (const point of [
  "before-publish",
  "after-publish",
  "before-succeed",
] as const)
  test(`a crash at ${point} leaves no manifest for the unfinished attempt; the retry writes its own`, async () => {
    const { store, project } = await exporting();
    let reached = false;
    let resume!: () => void;
    const first = new JobSupervisor(store, {
      fault: (at) => {
        if (at !== point) return;
        reached = true;
        return new Promise<void>((r) => (resume = r));
      },
    });
    await first.start();
    const job = await first.submit(project.id, `crash-${point}`);
    for (let t = 0; t < 60000 && !reached; t += 20)
      await new Promise((r) => setTimeout(r, 20));
    assert.ok(reached);
    const folder = await store.file(project.id, "exports", job.id);
    if (point !== "before-publish")
      assert.ok(
        await exists(path.join(folder, "manifest-1.json")),
        "published beside the video",
      );
    const second = new JobSupervisor(store);
    handles.push(second);
    await second.start();
    assert.equal(await exists(path.join(folder, "manifest-1.json")), false);
    assert.equal(await exists(path.join(folder, "render-1.mp4")), false);
    const done = await settled(second, job.id);
    assert.equal(done.state, "COMPLETED", done.error ?? "");
    assert.deepEqual((await readdir(folder)).sort(), [
      "manifest-2.json",
      "render-2.mp4",
    ]);
    const m = verifyExportManifest(
      await readFile(path.join(folder, "manifest-2.json"), "utf8"),
    );
    assert.equal(m.subject.kind === "video" && m.subject.attempt, 2);
    resume();
    await first.close();
    await second.close();
  });

test("each output of a two-size batch has its own manifest, of its own size", async () => {
  const { store, project } = await exporting();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  await queue.start();
  const batch = (await queue.submitBatch(project.id, "sizes", [
    { name: "wide", width: 320, height: 180 },
    { name: "square", width: 180, height: 180 },
  ])) as { batchId: string };
  let status = queue.batchStatus(project.id, batch.batchId) as {
    state: string;
    outputs: {
      id: string;
      manifestSha256: string | null;
      variant: { width: number; height: number };
    }[];
  };
  for (
    let t = 0;
    t < 180000 && !["COMPLETED", "FAILED"].includes(status.state);
    t += 100
  ) {
    await new Promise((r) => setTimeout(r, 100));
    status = queue.batchStatus(project.id, batch.batchId) as typeof status;
  }
  assert.equal(status.state, "COMPLETED");
  const hashes = new Set<string>();
  for (const output of status.outputs) {
    const text = await readFile(
      await store.file(project.id, "exports", output.id, "manifest-1.json"),
      "utf8",
    );
    assert.equal(fileHash(text), output.manifestSha256);
    const m = verifyExportManifest(text);
    assert.equal(
      m.subject.kind === "video" && m.subject.width,
      output.variant.width,
    );
    assert.equal(
      m.subject.kind === "video" && m.subject.height,
      output.variant.height,
    );
    assert.deepEqual(m.render?.variant, {
      width: output.variant.width,
      height: output.variant.height,
    });
    hashes.add(m.manifestHash);
  }
  assert.equal(hashes.size, 2);
  await queue.close();
});

test("an export made before manifests says so, and its receipt is not touched", async () => {
  const { store, project } = await exporting();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  await queue.start();
  const job = await queue.submit(project.id, "older");
  const done = await settled(queue, job.id);
  assert.equal(done.state, "COMPLETED", done.error ?? "");
  // As an export of the build before this one recorded it: no manifest named in its receipt.
  store.transaction((db) => {
    const row = db
      .prepare(
        "SELECT receipt FROM attempts WHERE job_id = ? AND state = 'succeeded'",
      )
      .get(job.id) as { receipt: string };
    const { manifestSha256: _gone, ...older } = JSON.parse(row.receipt);
    db.prepare(
      "UPDATE attempts SET receipt = ? WHERE job_id = ? AND state = 'succeeded'",
    ).run(JSON.stringify(older), job.id);
  });
  await rm(await store.file(project.id, "exports", job.id, "manifest-1.json"));
  assert.equal(queue.status(job.id).manifestSha256, null);
  const person = {
    store,
    queue,
    principal: {
      id: "browser-ui" as const,
      scopes: new Set(Scopes) as ReadonlySet<Scope>,
    },
  };
  for (const op of [
    "yamakan.export.manifest",
    "yamakan.export.provenanceReport",
    "yamakan.export.verify",
  ])
    await assert.rejects(
      execute(person, op as never, { jobId: job.id } as never),
      (e: unknown) =>
        e instanceof CommandError &&
        e.code === "NOT_FOUND" &&
        /before manifests were written/.test(e.message),
    );
  // The video still downloads as before.
  assert.ok(
    await exists(
      await store.file(project.id, "exports", job.id, "render-1.mp4"),
    ),
  );
  // A path, an unknown key or a job that is not an export is refused, and nothing else is opened.
  await assert.rejects(
    execute(person, "yamakan.export.manifest", { jobId: "../x" } as never),
    (e: unknown) => toCommandError(e).code === "VALIDATION",
  );
  await assert.rejects(
    execute(person, "yamakan.export.manifest", {
      jobId: job.id,
      path: "x",
    } as never),
    (e: unknown) => toCommandError(e).code === "VALIDATION",
  );
  await assert.rejects(
    execute(person, "yamakan.export.manifest", { jobId: randomUUID() }),
    (e: unknown) => e instanceof CommandError && e.code === "NOT_FOUND",
  );
  await queue.close();
});
