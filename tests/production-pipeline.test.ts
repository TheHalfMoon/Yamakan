// MPR-301: the production pipeline. The first part reads sections of made-up projects (pure); the
// second walks a real workspace through the stages, and the last cases need real media and an
// export (the qualify CI job and the founder host run them).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FRAMEWORK_SMOKE_MANIFEST,
  STAGE_OUTPUT_KINDS,
  builtinManifest,
  parsePipelineManifest,
} from "../core/director/manifest.ts";
import {
  PRODUCTION_MANIFEST,
  PRODUCTION_PIPELINE,
  PRODUCTION_STAGE_NOTES,
} from "../core/director/production-pipeline.ts";
import {
  STAGE_OUTPUT_PROBLEMS,
  sectionBody,
  stageOutput,
  stageOutputHash,
  type SectionContext,
} from "../core/director/outputs.ts";
import { timelineHash } from "../core/timeline-hash.ts";
import type { CanonicalProject } from "../core/canonical.ts";
import type { StoryDocument } from "../core/story.ts";
import { ProjectStore } from "../core/store.ts";
import { JobSupervisor } from "../core/jobs.ts";
import {
  browserScopes,
  cliScopes,
  commands,
  execute,
  type CommandContext,
} from "../core/command/registry.ts";
import { CommandError, toCommandError } from "../core/command/errors.ts";
import { CINEMA_BLENDER_PIPELINE } from "../core/director/cinema-pipeline.ts";
import { loadRun } from "../core/director/runtime.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const STAGES = [
  "brief",
  "script",
  "storyboard",
  "shot_list",
  "model_selection",
  "generation",
  "editing",
  "sound",
  "export",
];
const OUTPUT_KINDS = [
  "storyBrief",
  "storyScript",
  "storyBoard",
  "shotList",
  "routePlan",
  "shotTakes",
  "timelinePicture",
  "finalCut",
  "exportManifest",
];

test("the production manifest: nine stages in order, a person approves four, no tool is named", () => {
  assert.deepEqual(builtinManifest(PRODUCTION_PIPELINE), PRODUCTION_MANIFEST);
  assert.deepEqual(
    PRODUCTION_MANIFEST.stages.map((s) => s.name),
    STAGES,
  );
  assert.deepEqual(
    PRODUCTION_MANIFEST.stages
      .filter((s) => s.human_approval_default)
      .map((s) => s.name),
    ["script", "storyboard", "shot_list", "sound"],
  );
  assert.ok(
    PRODUCTION_MANIFEST.stages.every((s) => s.tools_available.length === 0),
  );
  assert.deepEqual(
    PRODUCTION_MANIFEST.stages.map((s) => s.output_kind),
    OUTPUT_KINDS,
  );
  // brief produces the handoff's brief artifact.
  assert.ok(PRODUCTION_MANIFEST.stages[0].produces?.includes("research_brief"));
  for (const stage of PRODUCTION_MANIFEST.stages)
    assert.ok(PRODUCTION_STAGE_NOTES[stage.name], stage.name);
  // The older manifests read as before: no output kind anywhere.
  assert.ok(
    FRAMEWORK_SMOKE_MANIFEST.stages.every((s) => s.output_kind === undefined),
  );
  assert.ok(
    builtinManifest(CINEMA_BLENDER_PIPELINE).stages.every(
      (s) => s.output_kind === undefined,
    ),
  );
  // A tool, or an output kind the build does not know, is refused.
  assert.throws(
    () =>
      parsePipelineManifest({
        name: "x",
        version: "1",
        stages: [{ name: "a", tools_available: ["ffmpeg"] }],
      }),
    CommandError,
  );
  assert.throws(
    () =>
      parsePipelineManifest({
        name: "x",
        version: "1",
        stages: [{ name: "a", output_kind: "anything" }],
      }),
    CommandError,
  );
  assert.equal(STAGE_OUTPUT_KINDS.length, 9);
});

// A made-up head: one video track (a still), one audio track (a sound), one story.
function context(over: Partial<StoryDocument> = {}): SectionContext & {
  ids: Record<string, string>;
} {
  const ids = {
    project: randomUUID(),
    video: randomUUID(),
    audio: randomUUID(),
    still: randomUUID(),
    wav: randomUUID(),
    picture: randomUUID(),
    sound: randomUUID(),
    scene: randomUUID(),
    shot: randomUUID(),
    take: randomUUID(),
    story: randomUUID(),
  };
  const project = {
    id: ids.project,
    revision: 4,
    output: { width: 320, height: 180, fps: { num: 30, den: 1 } },
    tracks: [
      {
        id: ids.video,
        name: "V1",
        kind: "video",
        muted: false,
        locked: false,
        solo: false,
        targeted: true,
      },
      {
        id: ids.audio,
        name: "A1",
        kind: "audio",
        muted: false,
        locked: false,
        solo: false,
        targeted: true,
      },
    ],
    assets: [
      { id: ids.still, kind: "image", hash: sha("still"), bytes: 10 },
      { id: ids.wav, kind: "audio", hash: sha("wav"), bytes: 10 },
    ],
    clips: [
      {
        id: ids.picture,
        trackId: ids.video,
        assetId: ids.still,
        startTicks: 0,
        durationTicks: 705_600_000,
        sourceStartTicks: 0,
        title: null,
      },
      {
        id: ids.sound,
        trackId: ids.audio,
        assetId: ids.wav,
        startTicks: 0,
        durationTicks: 705_600_000,
        sourceStartTicks: 0,
        title: null,
        gainDb: 0,
      },
    ],
    scenes: [],
    documents: [],
  } as unknown as CanonicalProject;
  const story = {
    format: "yamakan.story",
    formatVersion: 2,
    title: "Fixture",
    brief: { logline: "A fixture." },
    scenes: [
      {
        id: ids.scene,
        name: "One",
        sceneText: "Someone walks in.",
        shots: [
          {
            id: ids.shot,
            name: "Wide",
            durationTicks: 705_600_000,
            notes: "",
            referencePacks: [],
            takes: [{ id: ids.take, assetId: ids.still, sourceStartTicks: 0 }],
            selectedTakeId: ids.take,
            intent: { framing: "wide" },
          },
        ],
      },
    ],
    ...over,
  } as unknown as StoryDocument;
  return {
    ids,
    projectId: ids.project,
    project,
    stories: [{ documentId: ids.story, story }],
    captions: [],
    readyHashes: new Set([sha("still"), sha("wav")]),
  };
}

test("each section's body and hash for a fixed project, computed here from its parts", () => {
  const c = context();
  const expect = (kind: Parameters<typeof stageOutput>[0], body: unknown) => {
    const out = stageOutput(kind, c);
    assert.equal(out.ready, true, kind);
    assert.equal(
      out.ready && out.outputHash,
      stageOutputHash(kind, c.projectId, body),
      kind,
    );
  };
  const story = c.stories[0].story;
  expect("storyBrief", { storyDocumentId: c.ids.story, brief: story.brief });
  expect("storyScript", {
    scenes: [{ id: c.ids.scene, name: "One", text: "Someone walks in." }],
  });
  expect("storyBoard", {
    scenes: [
      {
        id: c.ids.scene,
        shots: [
          {
            id: c.ids.shot,
            name: "Wide",
            intent: { framing: "wide" },
            referencePacks: [],
          },
        ],
      },
    ],
  });
  expect("shotList", {
    shots: [
      { id: c.ids.shot, sceneId: c.ids.scene, durationTicks: 705_600_000 },
    ],
    envelope: { shots: 1, totalDurationTicks: 705_600_000 },
  });
  expect("shotTakes", {
    shots: [
      {
        id: c.ids.shot,
        selectedTakeId: c.ids.take,
        assetHash: sha("still"),
        recordHash: null,
      },
    ],
  });
  expect("finalCut", {
    timelineHash: timelineHash(c.project),
    assets: [
      { id: c.ids.still, hash: sha("still") },
      { id: c.ids.wav, hash: sha("wav") },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    captions: [],
  });
});

test("a sound-only change leaves the picture as it was and changes the final cut; a picture change changes both", () => {
  const c = context();
  const picture = stageOutput("timelinePicture", c);
  const cut = stageOutput("finalCut", c);
  const louder = structuredClone(c.project) as unknown as {
    clips: Record<string, unknown>[];
  };
  louder.clips[1].gainDb = -6;
  const sound = { ...c, project: louder as unknown as CanonicalProject };
  assert.deepEqual(stageOutput("timelinePicture", sound), picture);
  assert.notDeepEqual(stageOutput("finalCut", sound), cut);
  const moved = structuredClone(c.project) as unknown as {
    clips: Record<string, unknown>[];
  };
  moved.clips[0].startTicks = 705_600_000;
  const edit = { ...c, project: moved as unknown as CanonicalProject };
  assert.notDeepEqual(stageOutput("timelinePicture", edit), picture);
  assert.notDeepEqual(stageOutput("finalCut", edit), cut);
});

test("a video clip's own sound settings stay out of the picture", () => {
  const c = context();
  const picture = stageOutput("timelinePicture", c);
  const withSound = structuredClone(c.project) as unknown as {
    clips: Record<string, unknown>[];
  };
  Object.assign(withSound.clips[0], {
    gainDb: -3,
    fadeInTicks: 1,
    fadeOutTicks: 1,
    sound: { enabled: false },
  });
  assert.deepEqual(
    stageOutput("timelinePicture", {
      ...c,
      project: withSound as unknown as CanonicalProject,
    }),
    picture,
  );
  // A video track muted is another picture.
  const muted = structuredClone(c.project) as unknown as {
    tracks: Record<string, unknown>[];
  };
  muted.tracks[0].muted = true;
  assert.notDeepEqual(
    stageOutput("timelinePicture", {
      ...c,
      project: muted as unknown as CanonicalProject,
    }),
    picture,
  );
});

test("what keeps a section from being ready is said by code, never thrown", () => {
  const codes = (
    kind: Parameters<typeof stageOutput>[0],
    c: SectionContext,
  ) => {
    const out = stageOutput(kind, c);
    return out.ready ? [] : out.problems.map((p) => p.code);
  };
  const none = { ...context(), stories: [] };
  assert.deepEqual(codes("storyBrief", none), ["STORY_MISSING"]);
  const c = context();
  const two = {
    ...c,
    stories: [
      ...c.stories,
      { documentId: randomUUID(), story: c.stories[0].story },
    ],
  };
  assert.deepEqual(codes("storyScript", two), ["STORY_NOT_SINGLE"]);
  // A story saved before MPR-106: no brief, no script, no intent.
  const old = context({ brief: undefined } as Partial<StoryDocument>);
  delete (old.stories[0].story.scenes[0] as { sceneText?: string }).sceneText;
  delete (old.stories[0].story.scenes[0].shots[0] as { intent?: unknown })
    .intent;
  assert.deepEqual(codes("storyBrief", old), ["BRIEF_EMPTY"]);
  assert.deepEqual(codes("storyScript", old), ["SCRIPT_EMPTY"]);
  assert.deepEqual(codes("storyBoard", old), ["SHOT_INTENT_MISSING"]);
  const untaken = context();
  untaken.stories[0].story.scenes[0].shots[0].selectedTakeId = null;
  assert.deepEqual(codes("shotTakes", untaken), ["TAKE_NOT_SELECTED"]);
  const notReady = { ...context(), readyHashes: new Set<string>() };
  assert.deepEqual(codes("shotTakes", notReady), ["TAKE_MEDIA_NOT_READY"]);
  const empty = context();
  (empty.project as unknown as { clips: unknown[] }).clips = [];
  assert.deepEqual(codes("timelinePicture", empty), ["NO_VIDEO_CLIP"]);
  for (const out of [
    stageOutput("storyBrief", none),
    stageOutput("shotTakes", untaken),
  ])
    if (!out.ready)
      for (const p of out.problems) {
        assert.equal(p.message, STAGE_OUTPUT_PROBLEMS[p.code]);
        assert.ok(p.message.length <= 240);
      }
  assert.ok("problems" in sectionBody("storyBrief", none));
});

test("the stage output command is a read-only, project:read command every transport shows", () => {
  const def = commands["yamakan.director.stageOutput"];
  assert.equal(def.scope, "project:read");
  assert.equal(def.mutation, false);
  assert.ok(!def.humanOnly);
});

// ---------------------------------------------------------------------------------------------
// A real workspace (importing the still and the sound needs the media probe).

const bases: string[] = [];
const handles: { close(): unknown }[] = [];
after(async () => {
  for (const h of handles.reverse()) await h.close();
  await Promise.all(bases.map((b) => rm(b, { recursive: true, force: true })));
});

// A small PNG, and a short WAV, made here.
function png(width: number, height: number, rgb: [number, number, number]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      rows.set(rgb, y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
function wav(seconds: number) {
  const samples = Buffer.alloc(48000 * seconds * 2);
  for (let i = 0; i < samples.length / 2; i++)
    samples.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(96000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

async function production() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-production-"));
  bases.push(root);
  const store = new ProjectStore(root);
  handles.push(store);
  await store.initialize();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  const person: CommandContext = {
    store,
    queue,
    principal: { id: "browser-ui", scopes: browserScopes() },
  };
  const agent: CommandContext = {
    store,
    queue,
    principal: { id: "agent:producer", scopes: cliScopes(), mode: "direct" },
  };
  const call = async (ctx: CommandContext, op: string, args: object) =>
    (await execute(ctx, op as never, args as never)).result as any;
  const refused = (ctx: CommandContext, op: string, args: object) =>
    execute(ctx, op as never, args as never).then(
      () => null,
      (e) => toCommandError(e),
    );
  const created = await call(person, "yamakan.project.create", {
    name: "Production",
  });
  const projectId: string = created.id;
  const { asset: still } = await store.importAsset(
    projectId,
    "still.png",
    png(32, 18, [40, 90, 160]),
  );
  const { asset: sound } = await store.importAsset(
    projectId,
    "tone.wav",
    wav(2),
  );
  const head = await call(person, "yamakan.project.open", { projectId });
  const videoTrack = head.tracks.find(
    (t: { kind: string }) => t.kind === "video",
  ).id;
  const audioTrack = head.tracks.find(
    (t: { kind: string }) => t.kind === "audio",
  ).id;
  const storyId = randomUUID();
  const sceneId = randomUUID();
  const shotId = randomUUID();
  const takeId = randomUUID();
  const SECOND = 705_600_000;
  const otherTakeId = randomUUID();
  const story = (sceneText: string, selected = takeId) => ({
    format: "yamakan.story",
    formatVersion: 2,
    title: "Production",
    brief: { logline: "A short film about a blue still." },
    scenes: [
      {
        id: sceneId,
        name: "Opening",
        sceneText,
        shots: [
          {
            id: shotId,
            name: "Wide",
            durationTicks: 2 * SECOND,
            notes: "",
            referencePacks: [],
            takes: [
              { id: takeId, assetId: still.id, sourceStartTicks: 0 },
              { id: otherTakeId, assetId: still.id, sourceStartTicks: 0 },
            ],
            selectedTakeId: selected,
            intent: { framing: "wide", action: "Nothing moves." },
          },
        ],
      },
    ],
  });
  let contentHash: string | null = null;
  const saveStory = async (sceneText: string, selected = takeId) => {
    const saved = await call(agent, "yamakan.story.save", {
      projectId,
      expectedRevision: (await store.load(projectId)).revision,
      documentId: storyId,
      expectedContentHash: contentHash,
      story: story(sceneText, selected),
    });
    void saved;
    contentHash =
      store.listDocuments(projectId).find((d) => d.id === storyId)
        ?.contentHash ?? null;
  };
  await saveStory("A blue still holds.");
  // The picture and the sound on the timeline.
  await call(agent, "yamakan.project.applyBatch", {
    projectId,
    expectedRevision: (await store.load(projectId)).revision,
    operations: [
      {
        type: "clip.add",
        clipId: randomUUID(),
        trackId: videoTrack,
        assetId: still.id,
        title: null,
        startTicks: 0,
        durationTicks: 2 * SECOND,
        sourceStartTicks: 0,
      },
      {
        type: "clip.add",
        clipId: randomUUID(),
        trackId: audioTrack,
        assetId: sound.id,
        title: null,
        startTicks: 0,
        durationTicks: 2 * SECOND,
        sourceStartTicks: 0,
      },
    ],
  });
  contentHash =
    store.listDocuments(projectId).find((d) => d.id === storyId)?.contentHash ??
    null;
  const run = await call(agent, "yamakan.director.start", {
    projectId,
    pipelineName: PRODUCTION_PIPELINE,
  });
  const output = async (stage: string) =>
    (await call(agent, "yamakan.director.stageOutput", {
      runId: run.id,
      stage,
    })) as {
      ready: boolean;
      outputHash: string | null;
      problems: { code: string }[];
    };
  return {
    root,
    store,
    queue,
    person,
    agent,
    call,
    refused,
    projectId,
    run,
    output,
    saveStory,
    audioTrack,
    sound,
    otherTakeId,
    revisionNow: async () => (await store.load(projectId)).revision,
  };
}

test("a production run walks its stages: an agent advances, a person approves, a changed script turns its approval stale", async () => {
  const w = await production();
  const { agent, person, call, refused, run, output } = w;
  const runNow = () => loadRun(w.store, run.id);
  const stageOf = async (stage: string) =>
    (await runNow()).receipts.find((r) => r.stage === stage);

  // brief: no approval; advanced with its hash.
  const brief = await output("brief");
  assert.equal(brief.ready, true);
  await call(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "brief",
    status: "completed",
    outputHash: brief.outputHash,
  });
  // script: a wrong hash is refused and writes nothing; the right one awaits a person.
  const versionBefore = (await runNow()).version;
  const wrong = await refused(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "script",
    status: "awaiting_human",
    outputHash: sha("not the script"),
  });
  assert.equal(wrong?.code, "VALIDATION");
  assert.match(wrong?.message ?? "", /not the current content of the project/);
  assert.equal(
    (await runNow()).version,
    versionBefore,
    "no attempt was written",
  );
  const script = await output("script");
  await call(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "script",
    status: "awaiting_human",
    outputHash: script.outputHash,
  });
  // An agent cannot complete it, nor approve it.
  const selfComplete = await refused(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "script",
    status: "completed",
    outputHash: script.outputHash,
  });
  assert.match(
    selfComplete?.message ?? "",
    /complete only through yamakan.director.approve/,
  );
  const agentApproval = await refused(agent, "yamakan.director.approve", {
    runId: run.id,
    stage: "script",
    outputHash: script.outputHash,
    ttlMs: 3_600_000,
    expectedVersion: (await loadRun(w.store, run.id)).version,
  });
  assert.equal(agentApproval?.code, "SCOPE_DENIED");
  await call(person, "yamakan.director.approve", {
    runId: run.id,
    stage: "script",
    outputHash: script.outputHash,
    ttlMs: 3_600_000,
    expectedVersion: (await loadRun(w.store, run.id)).version,
  });
  assert.equal((await stageOf("script"))?.humanApproved, true);
  // storyboard and shot list, the same way.
  for (const stage of ["storyboard", "shot_list"]) {
    const out = await output(stage);
    assert.equal(out.ready, true, stage);
    await call(agent, "yamakan.director.advance", {
      runId: run.id,
      stage,
      status: "awaiting_human",
      outputHash: out.outputHash,
    });
    await call(person, "yamakan.director.approve", {
      runId: run.id,
      stage,
      outputHash: out.outputHash,
      ttlMs: 3_600_000,
      expectedVersion: (await loadRun(w.store, run.id)).version,
    });
  }
  // model selection: only the route plan computed now; a made-up hash is refused.
  const plan = await output("model_selection");
  assert.equal(plan.ready, true);
  const madeUp = await refused(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "model_selection",
    status: "completed",
    outputHash: sha("plan"),
  });
  assert.equal(madeUp?.code, "VALIDATION");
  await call(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "model_selection",
    status: "completed",
    outputHash: plan.outputHash,
  });
  // generation and editing.
  for (const stage of ["generation", "editing"]) {
    const out = await output(stage);
    assert.equal(out.ready, true, `${stage}: ${JSON.stringify(out.problems)}`);
    await call(agent, "yamakan.director.advance", {
      runId: run.id,
      stage,
      status: "completed",
      outputHash: out.outputHash,
    });
  }
  // sound: the final cut, approved by a person.
  const cut = await output("sound");
  await call(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "sound",
    status: "awaiting_human",
    outputHash: cut.outputHash,
  });
  await call(person, "yamakan.director.approve", {
    runId: run.id,
    stage: "sound",
    outputHash: cut.outputHash,
    ttlMs: 3_600_000,
    expectedVersion: (await loadRun(w.store, run.id)).version,
  });
  assert.equal((await stageOf("sound"))?.status, "completed");
  // export: nothing exported yet, so not ready, and a made-up manifest hash is refused.
  const before = await output("export");
  assert.equal(before.ready, false);
  assert.deepEqual(
    before.problems.map((p) => p.code),
    ["EXPORT_MANIFEST_MISSING"],
  );
  const noExport = await refused(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "export",
    status: "completed",
    outputHash: sha("manifest"),
  });
  assert.equal(noExport?.code, "VALIDATION");

  // A sound-only change: editing stays complete, the approved sound turns stale.
  await call(agent, "yamakan.project.applyBatch", {
    projectId: w.projectId,
    expectedRevision: await w.revisionNow(),
    operations: [
      {
        type: "clip.setAudio",
        clipId: (await w.store.load(w.projectId)).clips.find(
          (c: { trackId: string }) => c.trackId === w.audioTrack,
        )!.id,
        gainDb: -6,
      },
    ],
  });
  assert.equal((await stageOf("editing"))?.status, "completed");
  const staleSound = await stageOf("sound");
  assert.equal(staleSound?.status, "failed");
  assert.equal(staleSound?.humanApproved, false);

  // The snapshot lists the nine stages, and a person's approval on four of them.
  const snapshot = await call(agent, "yamakan.flow.snapshot", {
    runId: run.id,
    pipelineName: PRODUCTION_PIPELINE,
  });
  assert.deepEqual(
    snapshot.stages.map((st: { name: string }) => st.name),
    STAGES,
  );
  assert.deepEqual(
    snapshot.stages
      .filter((st: { requiresApproval: boolean }) => st.requiresApproval)
      .map((st: { name: string }) => st.name),
    ["script", "storyboard", "shot_list", "sound"],
  );

  // Another take chosen for the shot: generation's takes are no longer those recorded.
  await w.saveStory("A blue still holds.", w.otherTakeId);
  assert.equal((await stageOf("generation"))?.status, "failed");

  // A changed script: its approval goes, and a later stage awaiting a person is refused.
  await w.saveStory("A blue still holds, then fades.");
  const script2 = await stageOf("script");
  assert.equal(script2?.status, "failed");
  assert.equal(script2?.humanApproved, false);
  // yamakan.director.run says the same to an agent.
  const read = (await w.call(w.person, "yamakan.director.run", {
    runId: run.id,
  })) as {
    stages: { stage: string; status: string; humanApproved: boolean }[];
  };
  const scriptRead = read.stages.find((s) => s.stage === "script");
  assert.equal(scriptRead?.status, "failed");
  assert.equal(scriptRead?.humanApproved, false);
  // A later stage completed again behind the stale script is refused.
  const later = await refused(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "editing",
    status: "completed",
    outputHash: (await output("editing")).outputHash,
  });
  assert.match(later?.message ?? "", /PREREQUISITE VIOLATION/);
  // What comes next is the script again, for a person.
  const next = await call(agent, "yamakan.director.next", { runId: run.id });
  assert.ok(
    next.stage === "script" || /script/i.test(JSON.stringify(next)),
    JSON.stringify(next),
  );

  // The run and its receipts read the same after the workspace is reopened.
  const receipts = (await runNow()).receipts;
  assert.ok(receipts.length >= 8);
  await w.queue.close();
  w.store.close();
  const reopened = new ProjectStore(w.root);
  handles.push(reopened);
  await reopened.initialize();
  assert.deepEqual((await loadRun(reopened, run.id)).receipts, receipts);
});

test("exporting outside a run works as before, and a production run's export stage takes only the manifest of the current cut", async () => {
  const w = await production();
  const { agent, person, call, refused, run, output } = w;
  // Walk to sound quickly.
  const advance = async (stage: string, status: string) => {
    const out = await output(stage);
    assert.equal(out.ready, true, `${stage}: ${JSON.stringify(out.problems)}`);
    await call(agent, "yamakan.director.advance", {
      runId: run.id,
      stage,
      status,
      outputHash: out.outputHash,
    });
    if (status === "awaiting_human")
      await call(person, "yamakan.director.approve", {
        runId: run.id,
        stage,
        outputHash: out.outputHash,
        ttlMs: 3_600_000,
        expectedVersion: (await loadRun(w.store, run.id)).version,
      });
  };
  await advance("brief", "completed");
  for (const stage of ["script", "storyboard", "shot_list"])
    await advance(stage, "awaiting_human");
  for (const stage of ["model_selection", "generation", "editing"])
    await advance(stage, "completed");
  await advance("sound", "awaiting_human");
  // An export at the person's request, as always.
  await w.queue.start();
  const job = await call(person, "yamakan.export.video", {
    projectId: w.projectId,
    idempotencyKey: "cut",
  });
  for (let t = 0; t < 120000; t += 100) {
    const s = await call(person, "yamakan.job.status", { jobId: job.id });
    if (["COMPLETED", "FAILED", "CANCELLED"].includes(s.state)) {
      assert.equal(s.state, "COMPLETED", s.error ?? "");
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const { manifest } = await call(person, "yamakan.export.manifest", {
    jobId: job.id,
  });
  const out = await output("export");
  assert.equal(out.ready, true);
  assert.equal(out.outputHash, manifest.manifestHash);
  await call(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "export",
    status: "completed",
    outputHash: manifest.manifestHash,
  });
  const done = (await loadRun(w.store, run.id)).receipts.find(
    (r) => r.stage === "export",
  );
  assert.equal(done?.status, "completed");
  // A later cut: the sound stage is advanced and approved again for it, so only the manifest's
  // own check stands between the old export and the export stage.
  await call(agent, "yamakan.project.applyBatch", {
    projectId: w.projectId,
    expectedRevision: await w.revisionNow(),
    operations: [
      { type: "track.update", trackId: w.audioTrack, name: "Sound" },
    ],
  });
  await advance("sound", "awaiting_human");
  const earlier = await refused(agent, "yamakan.director.advance", {
    runId: run.id,
    stage: "export",
    status: "completed",
    outputHash: manifest.manifestHash,
  });
  assert.equal(earlier?.code, "VALIDATION");
  assert.match(
    earlier?.message ?? "",
    /not the current content of the project/,
  );
  assert.equal((await output("export")).ready, false);
});

async function storyOnly() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-production-story-"));
  bases.push(root);
  const store = new ProjectStore(root);
  handles.push(store);
  await store.initialize();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  const person: CommandContext = {
    store,
    queue,
    principal: { id: "browser-ui", scopes: browserScopes() },
  };
  const agent: CommandContext = {
    store,
    queue,
    principal: { id: "agent:writer", scopes: cliScopes(), mode: "direct" },
  };
  const call = async (ctx: CommandContext, op: string, args: object) =>
    (await execute(ctx, op as never, args as never)).result as any;
  const refused = (ctx: CommandContext, op: string, args: object) =>
    execute(ctx, op as never, args as never).then(
      () => null,
      (e) => toCommandError(e),
    );
  const project = await call(person, "yamakan.project.create", {
    name: "Story only",
  });
  const projectId: string = project.id;
  const sceneId = randomUUID();
  const shotId = randomUUID();
  const story = (sceneText: string) => ({
    format: "yamakan.story",
    formatVersion: 2,
    title: "Story only",
    brief: { logline: "Words first." },
    scenes: [
      {
        id: sceneId,
        name: "One",
        sceneText,
        shots: [
          {
            id: shotId,
            name: "Wide",
            durationTicks: 705_600_000,
            notes: "",
            referencePacks: [],
            takes: [],
            selectedTakeId: null,
            intent: { framing: "wide" },
          },
        ],
      },
    ],
  });
  const save = async (
    documentId: string,
    sceneText: string,
    contentHash: string | null,
  ) =>
    call(agent, "yamakan.story.save", {
      projectId,
      expectedRevision: (await store.load(projectId)).revision,
      documentId,
      expectedContentHash: contentHash,
      story: story(sceneText),
    });
  const hashOf = (documentId: string) =>
    store.listDocuments(projectId).find((d) => d.id === documentId)
      ?.contentHash ?? null;
  const run = await call(agent, "yamakan.director.start", {
    projectId,
    pipelineName: PRODUCTION_PIPELINE,
  });
  const output = async (stage: string) =>
    call(agent, "yamakan.director.stageOutput", { runId: run.id, stage });
  const approve = async (stage: string, outputHash: string) =>
    call(person, "yamakan.director.approve", {
      runId: run.id,
      stage,
      outputHash,
      ttlMs: 3_600_000,
      expectedVersion: (await loadRun(store, run.id)).version,
    });
  return {
    store,
    person,
    agent,
    call,
    refused,
    projectId,
    run,
    output,
    save,
    hashOf,
    approve,
  };
}

test("with no story, or two, the brief is not ready and cannot be completed", async () => {
  const w = await storyOnly();
  const none = await w.output("brief");
  assert.equal(none.ready, false);
  assert.deepEqual(
    none.problems.map((p: { code: string }) => p.code),
    ["STORY_MISSING"],
  );
  assert.equal(none.outputHash, null);
  const made = await w.refused(w.agent, "yamakan.director.advance", {
    runId: w.run.id,
    stage: "brief",
    status: "completed",
    outputHash: sha("a brief"),
  });
  assert.equal(made?.code, "VALIDATION");
  await w.save(randomUUID(), "One.", null);
  await w.save(randomUUID(), "Two.", null);
  const two = await w.output("brief");
  assert.deepEqual(
    two.problems.map((p: { code: string }) => p.code),
    ["STORY_NOT_SINGLE"],
  );
});

test("an approval of a section that changed since it was submitted is refused and leaves none", async () => {
  const w = await storyOnly();
  const id = randomUUID();
  await w.save(id, "Before.", null);
  const brief = await w.output("brief");
  await w.call(w.agent, "yamakan.director.advance", {
    runId: w.run.id,
    stage: "brief",
    status: "completed",
    outputHash: brief.outputHash,
  });
  const script = await w.output("script");
  await w.call(w.agent, "yamakan.director.advance", {
    runId: w.run.id,
    stage: "script",
    status: "awaiting_human",
    outputHash: script.outputHash,
  });
  await w.save(id, "After.", w.hashOf(id));
  await assert.rejects(
    w.approve("script", script.outputHash),
    (e: unknown) => toCommandError(e).code === "VALIDATION",
  );
  const receipt = (await loadRun(w.store, w.run.id)).receipts.find(
    (r) => r.stage === "script",
  );
  assert.equal(receipt?.humanApproved, false);
});

test("a fresh advance of an earlier stage turns the later stages back to pending", async () => {
  const w = await storyOnly();
  await w.save(randomUUID(), "Words.", null);
  const brief = await w.output("brief");
  await w.call(w.agent, "yamakan.director.advance", {
    runId: w.run.id,
    stage: "brief",
    status: "completed",
    outputHash: brief.outputHash,
  });
  for (const stage of ["script", "storyboard"]) {
    const out = await w.output(stage);
    await w.call(w.agent, "yamakan.director.advance", {
      runId: w.run.id,
      stage,
      status: "awaiting_human",
      outputHash: out.outputHash,
    });
    await w.approve(stage, out.outputHash);
  }
  const before = (await loadRun(w.store, w.run.id)).receipts.find(
    (r) => r.stage === "storyboard",
  );
  assert.equal(before?.status, "completed");
  await w.call(w.agent, "yamakan.director.advance", {
    runId: w.run.id,
    stage: "script",
    status: "in_progress",
    outputHash: null,
  });
  const after = (await loadRun(w.store, w.run.id)).receipts.find(
    (r) => r.stage === "storyboard",
  );
  assert.equal(after?.status, "pending");
  assert.equal(after?.humanApproved, false);
});
