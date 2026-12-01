// MPR-303: an agent's timeline edits filed as a proposal that changes nothing until a person, or
// another principal, applies it; bound to the timeline it was filed for, and expiring.
import "./fixtures/own-temp.ts";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execute, Scopes, type Scope } from "../core/command/registry.ts";
import { toCommandError } from "../core/command/errors.ts";
import { JobSupervisor } from "../core/jobs.ts";
import { ProjectStore, actingPrincipal } from "../core/store.ts";
import {
  EDIT_PROPOSAL_LIMITS,
  applyInSlices,
  operationsHashOf,
  proposalHashOf,
} from "../core/proposals.ts";
import { canonicalJson, sha256Hex } from "../core/hash/canonical.ts";
import { fromEditView } from "../core/canonical.ts";
import { timelineHash } from "../core/timeline-hash.ts";
import {
  applyBlocked,
  operationKey,
  proposalList,
  refusalKey,
  whereOf,
} from "../src/director/proposal-review.ts";
import { MESSAGES } from "../src/i18n.ts";
import { agentCreateInput } from "../src/agent-access.ts";

const bases: string[] = [];
const handles: { close(): unknown }[] = [];
after(async () => {
  for (const h of handles.reverse()) await h.close();
  await Promise.all(
    bases.map((b) =>
      rm(b, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
    ),
  );
});

const SECOND = 705_600_000;

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-proposals-"));
  bases.push(root);
  const store = new ProjectStore(root);
  handles.push(store);
  await store.initialize();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  const as = (
    id: "browser-ui" | `agent:${string}`,
    scopes: readonly Scope[] = Scopes,
  ) => ({
    store,
    queue,
    principal: { id, scopes: new Set(scopes) as ReadonlySet<Scope> },
  });
  const person = as("browser-ui");
  const agent = as("agent:filer", ["project:read", "project:write"]);
  const other = as("agent:other", ["project:read", "project:write"]);
  const call = async (ctx: object, operation: string, args: object) =>
    (await execute(ctx as typeof person, operation, args)).result as any;
  const refused = (ctx: object, operation: string, args: object) =>
    execute(ctx as typeof person, operation, args).then(
      () => null,
      toCommandError,
    );
  const project = await call(person, "yamakan.project.create", {
    name: "Proposals",
  });
  const id: string = project.id;
  const head = () => store.load(id);
  const revision = async () => (await head()).revision;
  const trackId = randomUUID();
  await call(person, "yamakan.project.applyBatch", {
    projectId: id,
    expectedRevision: await revision(),
    operations: [{ type: "track.add", trackId, name: "Main", kind: "video" }],
  });
  const titleClip = (at = 0) => ({
    type: "clip.add",
    clipId: randomUUID(),
    trackId,
    assetId: null,
    title: "A card",
    startTicks: at * SECOND,
    durationTicks: SECOND,
    sourceStartTicks: 0,
  });
  const file = async (
    ctx: object = agent,
    operations: object[] = [titleClip()],
    extra: object = {},
  ) => {
    const proposalId = randomUUID();
    const filed = await call(ctx, "yamakan.proposal.create", {
      projectId: id,
      expectedRevision: await revision(),
      proposalId,
      note: "One title card",
      operations,
      ...extra,
    });
    return { proposalId, ...filed };
  };
  const apply = async (
    ctx: object,
    filed: { proposalId: string; proposalHash: string },
  ) =>
    call(ctx, "yamakan.proposal.apply", {
      projectId: id,
      expectedRevision: await revision(),
      proposalId: filed.proposalId,
      proposalHash: filed.proposalHash,
    });
  return {
    store,
    id,
    person,
    agent,
    other,
    call,
    refused,
    head,
    revision,
    trackId,
    titleClip,
    file,
    apply,
  };
}

test("today an agent with project:write edits the timeline directly, with no review", async () => {
  const w = await workspace();
  const before = (await w.head()).clips.length;
  await w.call(w.agent, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [w.titleClip()],
  });
  assert.equal((await w.head()).clips.length, before + 1);
});

test("filing changes no timeline; the proposal is listed, current, and described in ids and numbers", async () => {
  const w = await workspace();
  const before = await w.head();
  const filed = await w.file();
  const after = await w.head();
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.clips, before.clips);
  assert.match(filed.proposalHash, /^[0-9a-f]{64}$/);
  const { proposals } = await w.call(w.person, "yamakan.proposal.list", {
    projectId: w.id,
  });
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].author, "agent:filer");
  assert.equal(proposals[0].current, true);
  assert.equal(proposals[0].expired, false);
  assert.equal(proposals[0].operationCount, 1);
  const read = await w.call(w.person, "yamakan.proposal.read", {
    projectId: w.id,
    proposalId: filed.proposalId,
  });
  assert.equal(read.description.totals.clipsAdded, 1);
  assert.equal(read.description.totals.durationAfterTicks, SECOND);
  assert.equal(read.description.operations[0].type, "clip.add");
  assert.doesNotMatch(
    JSON.stringify(read.description),
    /A card|One title card/,
  );
});

test("a person applies it as one revision and one undo step; undo does not bring it back", async () => {
  const w = await workspace();
  const before = await w.head();
  const filed = await w.file();
  await w.apply(w.person, filed);
  const applied = await w.head();
  assert.equal(applied.clips.length, before.clips.length + 1);
  const { proposals } = await w.call(w.person, "yamakan.proposal.list", {
    projectId: w.id,
  });
  assert.deepEqual(proposals, []);
  await w.call(w.person, "yamakan.project.undo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  assert.deepEqual((await w.head()).clips, before.clips);
  assert.deepEqual(
    (await w.call(w.person, "yamakan.proposal.list", { projectId: w.id }))
      .proposals,
    [],
  );
});

test("an agent cannot apply its own proposal; another principal can", async () => {
  const w = await workspace();
  const filed = await w.file(w.agent);
  const own = await w.refused(w.agent, "yamakan.proposal.apply", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: filed.proposalId,
    proposalHash: filed.proposalHash,
  });
  assert.equal(own?.code, "SCOPE_DENIED");
  assert.equal(own?.message, "An agent cannot apply its own proposal.");
  await w.apply(w.other, filed);
  assert.equal((await w.head()).clips.length, 1);
});

test("a timeline change makes it stale; a document-only commit does not", async () => {
  const w = await workspace();
  const first = await w.file();
  // Another proposal is a document-only commit.
  await w.file(w.other, [w.titleClip(5)]);
  assert.equal(
    (
      await w.call(w.person, "yamakan.proposal.list", { projectId: w.id })
    ).proposals.every((p: any) => p.current),
    true,
  );
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [w.titleClip(9)],
  });
  const stale = await w.refused(w.person, "yamakan.proposal.apply", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: first.proposalId,
    proposalHash: first.proposalHash,
  });
  assert.equal(stale?.code, "REVISION_CONFLICT");
  assert.equal(
    stale?.message,
    "The proposal was made for another timeline; propose it again.",
  );
  const read = await w.call(w.person, "yamakan.proposal.read", {
    projectId: w.id,
    proposalId: first.proposalId,
  });
  assert.equal(read.current, false);
  assert.equal(read.description, null);
});

test("an expired proposal, or a hash that is not the stored one, is refused", async () => {
  const w = await workspace();
  const filed = await w.file(w.agent, [w.titleClip()], { expiresInHours: 1 });
  const wrong = await w.refused(w.person, "yamakan.proposal.apply", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: filed.proposalId,
    proposalHash: "0".repeat(64),
  });
  assert.equal(wrong?.code, "VALIDATION");
  const realNow = Date.now;
  Date.now = () => filed.expiresAtMs;
  try {
    const expired = await w.refused(w.person, "yamakan.proposal.apply", {
      projectId: w.id,
      expectedRevision: await w.revision(),
      proposalId: filed.proposalId,
      proposalHash: filed.proposalHash,
    });
    assert.equal(expired?.code, "REVISION_CONFLICT");
    assert.equal(
      expired?.message,
      "The proposal has expired; propose it again.",
    );
  } finally {
    Date.now = realNow;
  }
});

test("filing refuses what a batch would, and past its limits, and files nothing then", async () => {
  const w = await workspace();
  const before = await w.revision();
  const bad = await w.refused(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: before,
    proposalId: randomUUID(),
    operations: [{ ...w.titleClip(), trackId: randomUUID() }],
  });
  assert.equal(bad?.code, "VALIDATION");
  assert.equal(await w.revision(), before);
  const relink = await w.refused(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: before,
    proposalId: randomUUID(),
    operations: [
      {
        type: "asset.relink",
        fromAssetId: randomUUID(),
        toAssetId: randomUUID(),
      },
    ],
  });
  assert.equal(relink?.code, "VALIDATION");
  const tooMany = await w.refused(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: before,
    proposalId: randomUUID(),
    operations: Array.from(
      { length: EDIT_PROPOSAL_LIMITS.operations + 1 },
      (_, i) => w.titleClip(i),
    ),
  });
  assert.equal(tooMany?.code, "VALIDATION");
  for (let i = 0; i < EDIT_PROPOSAL_LIMITS.pendingPerProject; i++)
    await w.file(w.agent, [w.titleClip(i)]);
  const fifth = await w.refused(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: randomUUID(),
    operations: [w.titleClip(20)],
  });
  assert.equal(fifth?.code, "LIMIT_EXCEEDED");
});

test("640 operations file and apply as one revision", async () => {
  const w = await workspace();
  // A project holds at most 200 clips: 100 added, then the track renamed 540 times.
  const operations = [
    ...Array.from({ length: 100 }, (_, i) => w.titleClip(i)),
    ...Array.from(
      { length: EDIT_PROPOSAL_LIMITS.operations - 100 },
      (_, i) => ({
        type: "track.update",
        trackId: w.trackId,
        name: `Main ${i}`,
      }),
    ),
  ];
  const filed = await w.file(w.agent, operations);
  const before = await w.revision();
  await w.apply(w.person, filed);
  const after = await w.head();
  assert.equal(after.revision, before + 1);
  assert.equal(after.clips.length, 100);
  assert.equal(
    after.tracks.find((t) => t.id === w.trackId)?.name,
    `Main ${EDIT_PROPOSAL_LIMITS.operations - 101}`,
  );
});

test("an agent discards only its own; a person discards any; the timeline is unchanged", async () => {
  const w = await workspace();
  const mine = await w.file(w.agent);
  const theirs = await w.file(w.other, [w.titleClip(3)]);
  const notMine = await w.refused(w.agent, "yamakan.proposal.discard", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: theirs.proposalId,
  });
  assert.equal(notMine?.code, "SCOPE_DENIED");
  const clips = (await w.head()).clips;
  await w.call(w.agent, "yamakan.proposal.discard", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: mine.proposalId,
  });
  await w.call(w.person, "yamakan.proposal.discard", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: theirs.proposalId,
  });
  assert.deepEqual((await w.head()).clips, clips);
  assert.deepEqual(
    (await w.call(w.person, "yamakan.proposal.list", { projectId: w.id }))
      .proposals,
    [],
  );
});

test("undoing an edit keeps a proposal filed after it pending, not current until redone", async () => {
  const w = await workspace();
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [w.titleClip(4)],
  });
  const filed = await w.file();
  await w.call(w.person, "yamakan.project.undo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  let [listed] = (
    await w.call(w.person, "yamakan.proposal.list", { projectId: w.id })
  ).proposals;
  assert.equal(listed.proposalId, filed.proposalId);
  assert.equal(listed.current, false);
  await w.call(w.person, "yamakan.project.redo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  [listed] = (
    await w.call(w.person, "yamakan.proposal.list", { projectId: w.id })
  ).proposals;
  assert.equal(listed.current, true);
});

test("a proposal is not a document a caller can commit", async () => {
  const w = await workspace();
  const refused = await w.refused(w.person, "yamakan.document.commit", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    documentId: randomUUID(),
    kind: "editProposal",
    schemaVersion: 1,
    expectedContentHash: null,
    source: { contentHash: "0".repeat(64) },
  });
  assert.equal(refused?.code, "VALIDATION");
  assert.equal(
    refused?.message,
    "Proposals are filed with yamakan.proposal.create.",
  );
});

test("a retry of a filing returns its first result; the same request id with another body is refused", async () => {
  const w = await workspace();
  const requestId = randomUUID();
  const args = {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: randomUUID(),
    operations: [w.titleClip()],
  };
  const withId = { ...w.agent, requestId };
  const first = await w.call(withId, "yamakan.proposal.create", args);
  const again = await w.call(withId, "yamakan.proposal.create", args);
  assert.deepEqual(again, first);
  const other = await w.refused(withId, "yamakan.proposal.create", {
    ...args,
    operations: [w.titleClip(2)],
  });
  assert.equal(other?.code, "IDEMPOTENCY_MISMATCH");
});

test("both hashes are those of the stored body", async () => {
  const w = await workspace();
  const filed = await w.file();
  const { proposal } = await w.call(w.person, "yamakan.proposal.read", {
    projectId: w.id,
    proposalId: filed.proposalId,
  });
  assert.equal(proposal.operationsHash, operationsHashOf(proposal.operations));
  assert.equal(
    sha256Hex(canonicalJson(proposal.operations)),
    proposal.operationsHash,
  );
  const { proposalHash, ...rest } = proposal;
  assert.equal(proposalHash, proposalHashOf(rest));
  assert.equal(proposalHash, filed.proposalHash);
});

test("an expired proposal is listed as expired and still counts toward the pending limit", async () => {
  const w = await workspace();
  const filed = await w.file(w.agent, [w.titleClip()], { expiresInHours: 1 });
  const realNow = Date.now;
  Date.now = () => filed.expiresAtMs + 1;
  try {
    const [listed] = (
      await w.call(w.person, "yamakan.proposal.list", { projectId: w.id })
    ).proposals;
    assert.equal(listed.expired, true);
  } finally {
    Date.now = realNow;
  }
  for (let i = 1; i < EDIT_PROPOSAL_LIMITS.pendingPerProject; i++)
    await w.file(w.agent, [w.titleClip(i)]);
  const over = await w.refused(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: randomUUID(),
    operations: [w.titleClip(9)],
  });
  assert.equal(over?.code, "LIMIT_EXCEEDED");
});

test("refused applies write nothing; an unknown proposal is NOT_FOUND", async () => {
  const w = await workspace();
  const filed = await w.file(w.agent);
  const before = await w.head();
  await w.refused(w.agent, "yamakan.proposal.apply", {
    projectId: w.id,
    expectedRevision: before.revision,
    proposalId: filed.proposalId,
    proposalHash: filed.proposalHash,
  });
  const unknown = await w.refused(w.person, "yamakan.proposal.apply", {
    projectId: w.id,
    expectedRevision: before.revision,
    proposalId: randomUUID(),
    proposalHash: filed.proposalHash,
  });
  assert.equal(unknown?.code, "NOT_FOUND");
  assert.deepEqual(await w.head(), before);
});

test("discarding keeps the undo history", async () => {
  const w = await workspace();
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [w.titleClip(2)],
  });
  const filed = await w.file();
  await w.call(w.person, "yamakan.proposal.discard", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: filed.proposalId,
  });
  await w.call(w.person, "yamakan.project.undo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  assert.equal((await w.head()).clips.length, 0);
});

test("a proposal whose id an undo would bring back blocks the undo until it is discarded", async () => {
  const w = await workspace();
  const clip = w.titleClip();
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [clip],
  });
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [{ type: "clip.remove", clipId: clip.clipId }],
  });
  // The removed clip's id, chosen for a proposal.
  await w.call(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: clip.clipId,
    operations: [w.titleClip(3)],
  });
  const blocked = await w.refused(w.person, "yamakan.project.undo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  assert.equal(blocked?.code, "REVISION_CONFLICT");
  assert.match(blocked!.message, /pending proposal uses an id/);
  await w.call(w.person, "yamakan.proposal.discard", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: clip.clipId,
  });
  await w.call(w.person, "yamakan.project.undo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  assert.equal((await w.head()).clips.length, 1);
});

test("with document writes off, proposals are refused, batches still apply, and undo across a filing works", async () => {
  const w = await workspace();
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [w.titleClip(1)],
  });
  await w.file();
  const was = process.env.YAMAKAN_AG_DOCS_OFF;
  process.env.YAMAKAN_AG_DOCS_OFF = "1";
  try {
    const off = await w.refused(w.agent, "yamakan.proposal.create", {
      projectId: w.id,
      expectedRevision: await w.revision(),
      proposalId: randomUUID(),
      operations: [w.titleClip(4)],
    });
    assert.equal(off?.code, "CAPABILITY_UNAVAILABLE");
    await w.call(w.person, "yamakan.project.undo", {
      projectId: w.id,
      expectedRevision: await w.revision(),
    });
    assert.equal((await w.head()).clips.length, 0);
    await w.call(w.person, "yamakan.project.applyBatch", {
      projectId: w.id,
      expectedRevision: await w.revision(),
      operations: [w.titleClip(6)],
    });
  } finally {
    if (was === undefined) delete process.env.YAMAKAN_AG_DOCS_OFF;
    else process.env.YAMAKAN_AG_DOCS_OFF = was;
  }
});

test("a proposal cannot be staged as an upload", async () => {
  const w = await workspace();
  assert.throws(
    () =>
      w.store.reserveDocumentUpload({
        projectId: w.id,
        principalId: "browser-ui",
        requestId: randomUUID(),
        kind: "editProposal",
        schemaVersion: 1,
        declaredBytes: 10,
        bodySha256: "0".repeat(64),
      }),
    /proposals are not staged/,
  );
});

test("a shot's id is an id too: filing refuses it, and an undo bringing it back is blocked plainly", async () => {
  const w = await workspace();
  const sceneId = randomUUID();
  const shotId = randomUUID();
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [
      { type: "scene.add", sceneId, name: "Scene" },
      { type: "shot.add", sceneId, shotId, name: "Shot", clipIds: [] },
    ],
  });
  const taken = await w.refused(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: shotId,
    operations: [w.titleClip()],
  });
  assert.equal(taken?.code, "VALIDATION");
  assert.equal(
    taken?.message,
    "This id is already used in the project; choose another.",
  );
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [{ type: "shot.remove", shotId }],
  });
  await w.call(w.agent, "yamakan.proposal.create", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: shotId,
    operations: [w.titleClip()],
  });
  const blocked = await w.refused(w.person, "yamakan.project.undo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  assert.equal(blocked?.code, "REVISION_CONFLICT");
  assert.match(blocked!.message, /pending proposal uses an id/);
});

test("130 operations applied as a proposal leave the timeline a batch would", async () => {
  const w = await workspace();
  const operations = Array.from({ length: 130 }, (_, i) =>
    i < 65
      ? w.titleClip(i)
      : { type: "track.update", trackId: w.trackId, name: `Name ${i}` },
  );
  const before = fromEditView(await w.head());
  const expected = applyInSlices(before, operations as never);
  const filed = await w.file(w.agent, operations);
  await w.apply(w.person, filed);
  const after = fromEditView(await w.head());
  assert.equal(timelineHash(after), timelineHash(expected));
});

test("the review names shots and tracks, never ids, and says why Apply is off", () => {
  const project = {
    tracks: [{ id: "t1", name: "Main" }],
    clips: [
      { id: "c1", trackId: "t1" },
      { id: "c2", trackId: "t1" },
    ],
    scenes: [
      {
        id: "s1",
        name: "Opening",
        shots: [{ id: "h1", name: "Wide", clipIds: ["c1"] }],
      },
    ],
  };
  assert.deepEqual(
    whereOf(
      {
        index: 0,
        type: "clip.trim",
        trackId: null,
        clipId: "c1",
        startTicks: null,
      },
      project,
    ),
    { kind: "shot", name: "Wide" },
  );
  assert.deepEqual(
    whereOf(
      {
        index: 1,
        type: "clip.move",
        trackId: null,
        clipId: "c2",
        startTicks: 705_600_000,
      },
      project,
    ),
    { kind: "track", name: "Main", seconds: "1.00" },
  );
  assert.equal(operationKey("clip.add"), "proposal.op.clipAdd");
  assert.equal(operationKey("shot.update"), "proposal.op.sceneChange");
  assert.equal(
    operationKey("timeline.rippleDelete"),
    "proposal.op.timelineChange",
  );
  assert.equal(applyBlocked({ current: true, expired: false }), null);
  assert.equal(applyBlocked({ current: false, expired: false }), "stale");
  assert.equal(applyBlocked({ current: true, expired: true }), "expired");
  assert.equal(refusalKey("SCOPE_DENIED", "x"), "proposal.refused.own");
  assert.equal(
    refusalKey(
      "REVISION_CONFLICT",
      "The proposal has expired; propose it again.",
    ),
    "proposal.refused.expired",
  );
  assert.equal(
    refusalKey("REVISION_CONFLICT", "other"),
    "proposal.refused.stale",
  );
  assert.equal(proposalList({ proposals: [{ proposalId: "p" }] }), null);
  assert.deepEqual(
    proposalList({ proposals: [{ proposalId: "p", unreadable: true }] }),
    [{ proposalId: "p", unreadable: true }],
  );
  for (const key of [
    "proposal.op.clipAdd",
    "proposal.refused.own",
    "agents.mode.proposeOnly",
  ] as const) {
    assert.ok(MESSAGES.en[key], key);
    assert.ok(MESSAGES.ar[key] && MESSAGES.ar[key] !== MESSAGES.en[key], key);
  }
});

test("the page's token form sends a propose-only mode only when asked", () => {
  const base = {
    label: "",
    scopes: new Set(["project:read"] as const),
    end: "7" as const,
  };
  const direct = agentCreateInput(base);
  assert.ok(direct.ok && !("mode" in direct.input));
  const only = agentCreateInput({ ...base, proposeOnly: true });
  assert.ok(only.ok && only.input.mode === "proposeOnly");
});

test("undoing the edit that made a proposal stale makes it current again, and it applies", async () => {
  const w = await workspace();
  const filed = await w.file();
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [w.titleClip(7)],
  });
  let [listed] = (
    await w.call(w.person, "yamakan.proposal.list", { projectId: w.id })
  ).proposals;
  assert.equal(listed.current, false);
  await w.call(w.person, "yamakan.project.undo", {
    projectId: w.id,
    expectedRevision: await w.revision(),
  });
  [listed] = (
    await w.call(w.person, "yamakan.proposal.list", { projectId: w.id })
  ).proposals;
  assert.equal(listed.current, true);
  await w.apply(w.person, filed);
  assert.equal((await w.head()).clips.length, 1);
});

// MPR-701: every revision names who made it, so an export's history can say who filed a proposal
// and who settled it, with no request id and after the undo history is gone.
test("each revision names its principal, with no request id and after the undo history is cleared", async () => {
  const w = await workspace();
  const applied = await w.file();
  await w.apply(w.person, applied);
  const discarded = await w.file(w.other, [w.titleClip(3)]);
  await w.call(w.person, "yamakan.proposal.discard", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    proposalId: discarded.proposalId,
  });
  const side = new DatabaseSync(path.join(w.store.root, "workspace.sqlite"));
  side.prepare("DELETE FROM edit_history WHERE project_id = ?").run(w.id);
  side.close();
  const rows = w.store.read(
    (db) =>
      db
        .prepare(
          "SELECT operation, principal_id AS principal FROM revisions WHERE project_id = ? ORDER BY revision",
        )
        .all(w.id) as { operation: string; principal: string | null }[],
  );
  assert.deepEqual(
    rows.map((r) => [r.operation, r.principal]),
    [
      ["project.create", "browser-ui"],
      ["project.applyBatch", "browser-ui"],
      ["proposal.create", "agent:filer"],
      ["proposal.apply", "browser-ui"],
      ["proposal.create", "agent:other"],
      ["proposal.discard", "browser-ui"],
    ],
  );
});

test("revisions made before the step take their receipt's principal; the others stay unnamed", async () => {
  const w = await workspace();
  await execute(
    { ...w.person, requestId: "with-an-id" } as never,
    "yamakan.project.applyBatch",
    {
      projectId: w.id,
      expectedRevision: await w.revision(),
      operations: [w.titleClip(2)],
    },
  );
  const root = w.store.root;
  const file = path.join(root, "workspace.sqlite");
  // As a workspace at step 21 had it: no column, so nothing named.
  w.store.close();
  const raw = new DatabaseSync(file);
  raw.exec(
    "ALTER TABLE revisions DROP COLUMN principal_id; PRAGMA user_version = 21;",
  );
  raw.close();
  const reopened = new ProjectStore(root);
  handles.push(reopened);
  await reopened.initialize();
  const rows = reopened.read(
    (db) =>
      db
        .prepare(
          "SELECT operation, receipt_id AS receipt, principal_id AS principal FROM revisions WHERE project_id = ? ORDER BY revision",
        )
        .all(w.id) as {
        operation: string;
        receipt: number | null;
        principal: string | null;
      }[],
  );
  assert.deepEqual(
    rows.map((r) => [r.operation, r.receipt !== null, r.principal]),
    [
      ["project.create", false, null],
      ["project.applyBatch", false, null],
      ["project.applyBatch", true, "browser-ui"],
    ],
  );
  // A workspace that already has the column is not altered twice.
  reopened.close();
  const again = new DatabaseSync(file);
  again.exec("PRAGMA user_version = 21");
  again.close();
  const third = new ProjectStore(root);
  handles.push(third);
  await third.initialize();
  const version = third.read(
    (db) =>
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
  );
  assert.equal(version, 22);
});

test("the job loop runs for no principal, whoever's command started it", async () => {
  const w = await workspace();
  await w.call(w.person, "yamakan.project.applyBatch", {
    projectId: w.id,
    expectedRevision: await w.revision(),
    operations: [w.titleClip(5)],
  });
  const queue = new JobSupervisor(w.store);
  handles.push(queue);
  await queue.start();
  // Who each claim of the loop runs for.
  const seen: (string | undefined)[] = [];
  const transaction = w.store.transaction.bind(w.store);
  w.store.transaction = ((fn: (db: never) => unknown) => {
    if (String(fn).includes("SELECT generation FROM supervisor"))
      seen.push(actingPrincipal.getStore());
    return transaction(fn as never);
  }) as typeof w.store.transaction;
  const job = await actingPrincipal.run("agent:starter", () =>
    queue.submit(w.id, "loop-principal"),
  );
  for (let i = 0; i < 200; i++) {
    if (
      ["COMPLETED", "FAILED", "CANCELLED"].includes(queue.status(job.id).state)
    )
      break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(seen.length > 0, "the loop claimed the job");
  assert.deepEqual([...new Set(seen)], [undefined]);
});

// MPR-303 live sync: a page follows what changed elsewhere by a cursor, without reading the project.
test("a cursor over a project's changes shows a proposal filed elsewhere, and only that project's", async () => {
  const w = await workspace();
  const start = (await w.call(w.person, "yamakan.project.changes", {
    projectId: w.id,
  })) as { revision: number; cursor: number; events: unknown[] };
  assert.equal(start.events.length, 0, "a first call scans nothing");
  assert.equal(start.revision, await w.revision());
  // Another project's edit, then an agent's proposal on this one.
  const other = await w.call(w.person, "yamakan.project.create", {
    name: "Other",
  });
  const filed = await w.file(w.agent);
  const next = (await w.call(w.person, "yamakan.project.changes", {
    projectId: w.id,
    afterEventId: start.cursor,
  })) as {
    revision: number;
    cursor: number;
    events: { revision: number; operation: string }[];
    more: boolean;
  };
  assert.deepEqual(
    next.events.map((e) => e.operation),
    ["proposal.create"],
  );
  assert.equal(next.revision, filed.revision);
  assert.ok(next.cursor > start.cursor);
  assert.equal(next.more, false);
  // Asked again from the new cursor: nothing new.
  const again = (await w.call(w.person, "yamakan.project.changes", {
    projectId: w.id,
    afterEventId: next.cursor,
  })) as { events: unknown[] };
  assert.equal(again.events.length, 0);
  // The other project's own stream holds its creation, not this one's proposal.
  const theirs = (await w.call(w.person, "yamakan.project.changes", {
    projectId: other.id,
    afterEventId: start.cursor,
  })) as { events: { operation: string }[] };
  assert.ok(!theirs.events.some((e) => e.operation === "proposal.create"));
  // An unknown project is NOT_FOUND.
  assert.equal(
    (
      await w.refused(w.agent, "yamakan.project.changes", {
        projectId: randomUUID(),
      })
    )?.code,
    "NOT_FOUND",
  );
});
