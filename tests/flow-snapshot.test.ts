// MPR-302: the version-2 Flow snapshot of a run, as the production plan view reads it: what each
// stage needs and promises, its output as the project holds it now, and whether its approval
// stands, expired or no longer matches the project, and why.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProjectStore } from "../core/store.ts";
import { JobSupervisor } from "../core/jobs.ts";
import {
  browserScopes,
  cliScopes,
  execute,
  type CommandContext,
} from "../core/command/registry.ts";
import { toCommandError } from "../core/command/errors.ts";
import {
  FRAMEWORK_SMOKE_MANIFEST,
  builtinManifest,
} from "../core/director/manifest.ts";
import { PRODUCTION_PIPELINE } from "../core/director/production-pipeline.ts";
import { CINEMA_BLENDER_PIPELINE } from "../core/director/cinema-pipeline.ts";
import {
  bumpDirectorEpoch,
  latestRunId,
  loadRunView,
} from "../core/director/runtime.ts";
import { assertApprovalStillValid } from "../core/director/stages.ts";
import { flowSnapshot, type FlowSnapshot } from "../core/flow/snapshot.ts";

const bases: string[] = [];
const handles: { close(): unknown }[] = [];
after(async () => {
  for (const h of handles.reverse()) await h.close();
  await Promise.all(bases.map((b) => rm(b, { recursive: true, force: true })));
});

const HOUR = 3_600_000;

async function workspace(shotsPerScene = 1, scenes = 1) {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-flow-snapshot-"));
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
    name: "Flow",
  });
  const projectId: string = project.id;
  const sceneIds = Array.from({ length: scenes }, () => randomUUID());
  const shotIds = sceneIds.map(() =>
    Array.from({ length: shotsPerScene }, () => randomUUID()),
  );
  const story = (sceneText: string) => ({
    format: "yamakan.story",
    formatVersion: 2,
    title: "Flow",
    brief: { logline: "Words first." },
    scenes: sceneIds.map((id, i) => ({
      id,
      name: `Scene ${i + 1}`,
      sceneText,
      shots: shotIds[i].map((shotId, j) => ({
        id: shotId,
        name: `Shot ${j + 1}`,
        durationTicks: 705_600_000,
        notes: "",
        referencePacks: [],
        takes: [],
        selectedTakeId: null,
        intent: { framing: "wide" },
      })),
    })),
  });
  const documentId = randomUUID();
  let contentHash: string | null = null;
  const save = async (sceneText: string) => {
    await call(agent, "yamakan.story.save", {
      projectId,
      expectedRevision: (await store.load(projectId)).revision,
      documentId,
      expectedContentHash: contentHash,
      story: story(sceneText),
    });
    contentHash =
      store.listDocuments(projectId).find((d) => d.id === documentId)
        ?.contentHash ?? null;
  };
  const snapshot = (ctx: CommandContext = agent): Promise<FlowSnapshot> =>
    call(ctx, "yamakan.flow.snapshot", {
      projectId,
      pipelineName: PRODUCTION_PIPELINE,
    });
  const start = () =>
    call(agent, "yamakan.director.start", {
      projectId,
      pipelineName: PRODUCTION_PIPELINE,
    });
  const output = async (runId: string, stage: string) =>
    call(agent, "yamakan.director.stageOutput", { runId, stage });
  const version = async (runId: string) =>
    (await loadRunView(store, runId)).run.version;
  const advance = async (
    runId: string,
    stage: string,
    status: string,
    outputHash: string | null,
  ) =>
    call(agent, "yamakan.director.advance", {
      runId,
      stage,
      status,
      outputHash,
      expectedVersion: await version(runId),
    });
  const submit = async (runId: string, stage: string) => {
    const out = await output(runId, stage);
    assert.equal(out.ready, true, `${stage} is ready`);
    await advance(runId, stage, "awaiting_human", out.outputHash);
    return out.outputHash as string;
  };
  const approve = async (runId: string, stage: string, outputHash: string) =>
    call(person, "yamakan.director.approve", {
      runId,
      stage,
      outputHash,
      ttlMs: HOUR,
      expectedVersion: await version(runId),
    });
  const completeBrief = async (runId: string) => {
    const brief = await output(runId, "brief");
    await advance(runId, "brief", "completed", brief.outputHash);
  };
  return {
    store,
    person,
    agent,
    call,
    refused,
    projectId,
    save,
    snapshot,
    start,
    output,
    advance,
    submit,
    approve,
    completeBrief,
  };
}

const stage = (snap: FlowSnapshot, name: string) =>
  snap.stages.find((s) => s.name === name)!;

test("the two-argument call keeps every version-1 field and fills the new ones as having nothing", () => {
  const snap = flowSnapshot(FRAMEWORK_SMOKE_MANIFEST, null);
  assert.equal(snap.format, "yamakan.flow-snapshot");
  assert.equal(snap.formatVersion, 2);
  assert.equal(snap.enabled, true);
  assert.equal(snap.readOnly, true);
  assert.equal(snap.pipelineName, FRAMEWORK_SMOKE_MANIFEST.name);
  assert.equal(snap.pipelineVersion, FRAMEWORK_SMOKE_MANIFEST.version);
  assert.equal(snap.runId, null);
  assert.equal(snap.projectId, null);
  assert.equal(snap.runVersion, null);
  assert.equal(snap.next, null);
  assert.equal(typeof snap.generatedAtMs, "number");
  assert.equal(snap.stages.length, FRAMEWORK_SMOKE_MANIFEST.stages.length);
  for (const s of snap.stages) {
    for (const key of [
      "name",
      "status",
      "requiresApproval",
      "humanApproved",
      "outputHash",
      "produces",
    ])
      assert.ok(key in s, key);
    assert.equal(s.status, "not_started");
    assert.equal(s.humanApproved, false);
    assert.equal(s.outputHash, null);
    assert.equal(s.current, null);
    assert.equal(s.summary, null);
    assert.equal(s.approval.state, s.requiresApproval ? "none" : "notRequired");
    assert.equal(s.approval.staleReason, null);
  }
});

test("a project with no run answers the nine stages of the manifest, and a project with no story says so on brief", async () => {
  const w = await workspace();
  const empty = await w.snapshot();
  assert.equal(empty.runId, null);
  assert.deepEqual(
    empty.stages.map((s) => s.name),
    builtinManifest(PRODUCTION_PIPELINE).stages.map((s) => s.name),
  );
  const run = await w.start();
  const snap = await w.snapshot();
  assert.equal(snap.runId, run.id);
  assert.equal(snap.projectId, w.projectId);
  assert.equal(snap.runVersion, 1);
  assert.deepEqual(snap.next, { kind: "stage", stage: "brief" });
  const brief = stage(snap, "brief");
  assert.equal(brief.outputKind, "storyBrief");
  assert.equal(brief.current?.ready, false);
  assert.deepEqual(
    brief.current?.problems.map((p) => p.code),
    ["STORY_MISSING"],
  );
  // A record stage is asked for when it is next; the snapshot leaves it out.
  assert.equal(stage(snap, "model_selection").outputKind, "routePlan");
  assert.equal(stage(snap, "model_selection").current, null);
  assert.ok(stage(snap, "script").requiredArtifactsIn.length > 0);
  assert.ok(stage(snap, "script").successCriteria.length > 0);
});

test("every approval state and reason, read from a real run", async () => {
  const w = await workspace();
  await w.save("Words.");
  const run = await w.start();
  await w.completeBrief(run.id);
  let snap = await w.snapshot();
  assert.equal(stage(snap, "brief").approval.state, "notRequired");
  assert.equal(stage(snap, "script").approval.state, "none");
  assert.equal(stage(snap, "script").current?.ready, true);

  // awaiting, then approved with its expiry.
  const scriptHash = await w.submit(run.id, "script");
  snap = await w.snapshot();
  assert.equal(stage(snap, "script").approval.state, "awaiting");
  await w.approve(run.id, "script", scriptHash);
  snap = await w.snapshot();
  const approved = stage(snap, "script").approval;
  assert.equal(approved.state, "approved");
  assert.equal(approved.approvedOutputHash, scriptHash);
  assert.ok(approved.expiresAtMs! > snap.generatedAtMs);

  // expired, with the time moved past the expiry.
  const view = await loadRunView(w.store, run.id);
  const manifest = builtinManifest(PRODUCTION_PIPELINE);
  const later = flowSnapshot(manifest, view.run, {
    nowMs: approved.expiresAtMs!,
    next: null,
    approvals: view.approvals,
  });
  assert.equal(stage(later, "script").approval.state, "expired");

  // stale after an upstream advance: the storyboard approval goes when the script is re-advanced.
  const boardHash = await w.submit(run.id, "storyboard");
  await w.approve(run.id, "storyboard", boardHash);
  await w.advance(run.id, "script", "in_progress", null);
  snap = await w.snapshot();
  assert.equal(stage(snap, "script").approval.state, "none");
  const board = stage(snap, "storyboard").approval;
  assert.equal(stage(snap, "storyboard").status, "pending");
  assert.equal(board.state, "stale");
  assert.equal(board.staleReason, "upstreamChanged");
  assert.equal(board.approvedOutputHash, boardHash);

  // stale after the section changed: the approved script no longer matches the story.
  await w.approve(run.id, "script", await w.submit(run.id, "script"));
  await w.save("Other words.");
  snap = await w.snapshot();
  const changed = stage(snap, "script").approval;
  assert.equal(stage(snap, "script").status, "failed");
  assert.equal(changed.state, "stale");
  assert.equal(changed.staleReason, "outputChanged");
  assert.equal(changed.approvedOutputHash, scriptHash);

  // Submitting again and approving restores it.
  const again = await w.submit(run.id, "script");
  await w.approve(run.id, "script", again);
  snap = await w.snapshot();
  assert.equal(stage(snap, "script").approval.state, "approved");

  // stale after a restore: an approval from an earlier epoch no longer counts.
  w.store.transaction((db) => bumpDirectorEpoch(db));
  snap = await w.snapshot();
  const restored = stage(snap, "script").approval;
  assert.equal(stage(snap, "script").status, "awaiting_human");
  assert.equal(restored.state, "stale");
  assert.equal(restored.staleReason, "restored");
});

test("a stage reads approved exactly when its approval would still be accepted", async () => {
  const w = await workspace();
  await w.save("Words.");
  const run = await w.start();
  await w.completeBrief(run.id);
  const scriptHash = await w.submit(run.id, "script");
  await w.approve(run.id, "script", scriptHash);
  const boardHash = await w.submit(run.id, "storyboard");
  await w.approve(run.id, "storyboard", boardHash);
  await w.submit(run.id, "shot_list");
  await w.save("Changed.");
  const view = await loadRunView(w.store, run.id);
  const manifest = builtinManifest(PRODUCTION_PIPELINE);
  const expiry = view.run.receipts.find(
    (r) => r.stage === "storyboard",
  )?.approvalExpiresAtMs;
  for (const nowMs of [Date.now(), expiry ?? Date.now()]) {
    const snap = flowSnapshot(manifest, view.run, {
      nowMs,
      next: null,
      approvals: view.approvals,
    });
    for (const s of snap.stages) {
      const receipt = view.run.receipts.find((r) => r.stage === s.name);
      let valid = false;
      if (s.requiresApproval && receipt)
        try {
          assertApprovalStillValid(receipt, receipt.outputHash ?? "", nowMs);
          valid = true;
        } catch {
          valid = false;
        }
      assert.equal(s.approval.state === "approved", valid, s.name);
    }
  }
});

test("projectId finds the newest production run even after later Blender runs, which read no outputs", async () => {
  const w = await workspace();
  const production = await w.start();
  const blender: string[] = [];
  for (let i = 0; i < 6; i++)
    blender.push(
      (
        await w.call(w.agent, "yamakan.director.start", {
          projectId: w.projectId,
          pipelineName: CINEMA_BLENDER_PIPELINE,
        })
      ).id,
    );
  assert.equal(
    await latestRunId(w.store, w.projectId, PRODUCTION_PIPELINE),
    production.id,
  );
  assert.equal(
    await latestRunId(w.store, w.projectId, CINEMA_BLENDER_PIPELINE),
    blender.at(-1),
  );
  assert.equal((await w.snapshot()).runId, production.id);
  const cinema: FlowSnapshot = await w.call(w.agent, "yamakan.flow.snapshot", {
    runId: blender[0],
  });
  assert.equal(cinema.pipelineName, CINEMA_BLENDER_PIPELINE);
  for (const s of cinema.stages) {
    assert.equal(s.outputKind, null);
    assert.equal(s.current, null);
  }
  // Another project has no production run.
  const other = await w.call(w.person, "yamakan.project.create", {
    name: "Other",
  });
  assert.equal(await latestRunId(w.store, other.id, PRODUCTION_PIPELINE), null);
});

test("an agent reads the same plan but its approval is refused, and the stage stays awaiting", async () => {
  const w = await workspace();
  await w.save("Words.");
  const run = await w.start();
  await w.completeBrief(run.id);
  const scriptHash = await w.submit(run.id, "script");
  const forAgent = await w.snapshot(w.agent);
  const forPerson = await w.snapshot(w.person);
  assert.deepEqual(
    { ...forAgent, generatedAtMs: 0 },
    { ...forPerson, generatedAtMs: 0 },
  );
  const refusal = await w.refused(w.agent, "yamakan.director.approve", {
    runId: run.id,
    stage: "script",
    outputHash: scriptHash,
    ttlMs: HOUR,
    expectedVersion: forAgent.runVersion,
  });
  assert.equal(refusal?.code, "SCOPE_DENIED");
  assert.equal(refusal?.message, "This command requires the browser session.");
  assert.equal(stage(await w.snapshot(), "script").approval.state, "awaiting");
});

test("at the story limits the production snapshot carries the shot list's envelope and stays under 64 KiB", async () => {
  const w = await workspace(100, 2);
  await w.save("Words.");
  const run = await w.start();
  await w.completeBrief(run.id);
  const snap = await w.snapshot();
  assert.deepEqual(stage(snap, "shot_list").summary, {
    shots: 200,
    totalDurationTicks: 200 * 705_600_000,
  });
  for (const s of snap.stages)
    if (s.name !== "shot_list") assert.equal(s.summary, null);
  for (const s of snap.stages)
    assert.ok((s.current?.problems.length ?? 0) <= 8, s.name);
  assert.ok(
    Buffer.byteLength(JSON.stringify(snap)) < 64 * 1024,
    String(Buffer.byteLength(JSON.stringify(snap))),
  );
  assert.equal(run.id, snap.runId);
});

test("an approval from before a restore is said as restored, even when the section or an earlier stage changed since", async () => {
  const w = await workspace();
  await w.save("Words.");
  const run = await w.start();
  await w.completeBrief(run.id);
  const scriptHash = await w.submit(run.id, "script");
  await w.approve(run.id, "script", scriptHash);
  const boardHash = await w.submit(run.id, "storyboard");
  await w.approve(run.id, "storyboard", boardHash);
  w.store.transaction((db) => bumpDirectorEpoch(db));
  // The script's section changes after the restore: still restored, as the card orders it.
  await w.save("After the restore.");
  let snap = await w.snapshot();
  assert.equal(stage(snap, "script").status, "failed");
  assert.equal(stage(snap, "script").approval.state, "stale");
  assert.equal(stage(snap, "script").approval.staleReason, "restored");
  // An earlier stage is submitted again after the restore: the storyboard still reads restored.
  await w.advance(run.id, "script", "in_progress", null);
  snap = await w.snapshot();
  assert.equal(stage(snap, "storyboard").status, "pending");
  assert.equal(stage(snap, "storyboard").approval.staleReason, "restored");
  assert.equal(
    stage(snap, "storyboard").approval.approvedOutputHash,
    boardHash,
  );
});

test("the snapshot refuses a mismatched run, an unknown project and a project without a pipeline", async () => {
  const w = await workspace();
  const run = await w.start();
  const other = await w.call(w.person, "yamakan.project.create", {
    name: "Other",
  });
  const refused = (args: object) =>
    w.refused(w.agent, "yamakan.flow.snapshot", args);
  assert.equal(
    (await refused({ runId: run.id, pipelineName: CINEMA_BLENDER_PIPELINE }))
      ?.code,
    "VALIDATION",
  );
  assert.equal(
    (await refused({ runId: run.id, projectId: other.id }))?.code,
    "VALIDATION",
  );
  assert.equal((await refused({ projectId: w.projectId }))?.code, "VALIDATION");
  assert.equal(
    (
      await refused({
        projectId: "00000000-0000-4000-8000-000000000000",
        pipelineName: PRODUCTION_PIPELINE,
      })
    )?.code,
    "NOT_FOUND",
  );
  // A project with no run names itself, with the manifest's stages.
  const empty: FlowSnapshot = await w.call(w.agent, "yamakan.flow.snapshot", {
    projectId: other.id,
    pipelineName: PRODUCTION_PIPELINE,
  });
  assert.equal(empty.runId, null);
  assert.equal(empty.projectId, other.id);
});
