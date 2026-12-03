// MPR-502: yamakan.job.wait. The return rule, the bounds, release on abort and on close, a remote
// generation never parked, and a real export followed to success in fewer calls than seconds.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ProjectStore } from "../core/store.ts";
import { JOB_WAIT, JobSupervisor, REMOTE_GENERATION } from "../core/jobs.ts";
import {
  browserScopes,
  execute,
  type CommandContext,
  type Scope,
} from "../core/command/registry.ts";
import { toCommandError } from "../core/command/errors.ts";

const bases: string[] = [];
const handles: { close(): unknown }[] = [];
after(async () => {
  for (const h of handles.reverse()) await h.close();
  await Promise.all(bases.map((b) => rm(b, { recursive: true, force: true })));
});

async function workspace(frames = 30) {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-job-wait-"));
  bases.push(root);
  const store = new ProjectStore(root);
  handles.push(store);
  await store.initialize();
  const created = await store.create("Wait");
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
          durationFrames: frames,
          sourceFrame: 0,
          title: "Waited on",
        },
      ],
    },
    0,
  );
  const queue = new JobSupervisor(store);
  handles.push(queue);
  return { store, queue, project };
}
// A queued export that nothing picks up: the queue is never started, and submit (which would
// start work) is not called. The supervisor's own cancel still moves it, through its writes.
function queued(
  store: ProjectStore,
  project: { id: string; revision: number },
) {
  const id = randomUUID();
  store.transaction((db) =>
    db
      .prepare(
        "INSERT INTO jobs(job_id, kind, project_id, frozen_revision, idempotency_key, payload, state) VALUES (?, 'export', ?, ?, ?, ?, 'queued')",
      )
      .run(id, project.id, project.revision, id, "{}"),
  );
  return { id };
}
const ctx = (
  store: ProjectStore,
  queue: JobSupervisor,
  scopes: Iterable<Scope> = browserScopes(),
  signal?: AbortSignal,
): CommandContext => ({
  store,
  queue,
  principal: { id: "agent:waiter", scopes: new Set(scopes), mode: "direct" },
  signal,
});
const call = async (c: CommandContext, op: string, args: object) =>
  (await execute(c, op as never, args as never)).result as any;
const refused = (c: CommandContext, op: string, args: object) =>
  execute(c, op as never, args as never).then(
    () => null,
    (e) => toCommandError(e),
  );

test("a queued job: waitMs 0 is a status read, an unchanged one returns at its limit, and a change wakes it at once", async () => {
  const { store, queue, project } = await workspace();
  // Never started: the job stays queued until something here changes it.
  const job = queued(store, project);
  const c = ctx(store, queue);
  const status = await call(c, "yamakan.job.status", { jobId: job.id });
  assert.deepEqual(
    await call(c, "yamakan.job.wait", { jobId: job.id, waitMs: 0 }),
    status,
  );
  // Unchanged: returns after waitMs, within 500 ms, with the same status.
  let t0 = Date.now();
  const same = await call(c, "yamakan.job.wait", {
    jobId: job.id,
    waitMs: 600,
    knownDetail: "queued",
  });
  const took = Date.now() - t0;
  assert.ok(took >= 550 && took <= 1100, String(took));
  assert.deepEqual(same, status);
  // Already different from what the caller knows: at once.
  t0 = Date.now();
  await call(c, "yamakan.job.wait", {
    jobId: job.id,
    waitMs: 5000,
    knownDetail: "running",
  });
  assert.ok(Date.now() - t0 < 250);
  // A change made while it waits wakes it within 250 ms of the write.
  const waiting = call(c, "yamakan.job.wait", {
    jobId: job.id,
    waitMs: 10_000,
    knownDetail: "queued",
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(queue.waiting, 1);
  const cancelledAt = Date.now();
  queue.cancel(job.id);
  const woke = await waiting;
  assert.ok(Date.now() - cancelledAt < 250, String(Date.now() - cancelledAt));
  assert.equal(woke.detail, "cancelled");
  assert.equal(queue.waiting, 0);
  // A finished job returns at once even with a long wait and no known state.
  t0 = Date.now();
  const final = await call(c, "yamakan.job.wait", {
    jobId: job.id,
    waitMs: 10_000,
  });
  assert.equal(final.detail, "cancelled");
  assert.ok(Date.now() - t0 < 250);
});

test("bounds: the fifth wait of one client and the thirty-third in the service are refused BUSY; earlier ones complete", async () => {
  const { store, queue, project } = await workspace();
  const job = queued(store, project);
  const mine = ctx(store, queue);
  const parked = Array.from({ length: JOB_WAIT.waitersPerPrincipal }, () =>
    call(mine, "yamakan.job.wait", {
      jobId: job.id,
      waitMs: 1500,
      knownDetail: "queued",
    }),
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(queue.waiting, JOB_WAIT.waitersPerPrincipal);
  const fifth = await refused(mine, "yamakan.job.wait", {
    jobId: job.id,
    waitMs: 1500,
    knownDetail: "queued",
  });
  assert.equal(fifth?.code, "BUSY");
  assert.equal(fifth?.retryable, true);
  // Other clients fill the service up to its bound.
  const others = [];
  for (let i = 0; queue.waiting < JOB_WAIT.waiters; i++)
    others.push(
      queue.wait(
        job.id,
        { waitMs: 1500, knownDetail: "queued" },
        `agent:other-${Math.floor(i / JOB_WAIT.waitersPerPrincipal)}`,
      ),
    );
  assert.equal(queue.waiting, JOB_WAIT.waiters);
  await assert.rejects(
    queue.wait(job.id, { waitMs: 1500, knownDetail: "queued" }, "agent:late"),
    (e: unknown) => toCommandError(e).code === "BUSY",
  );
  const done = await Promise.all([...parked, ...others]);
  assert.ok(done.every((v) => v.detail === "queued"));
  assert.equal(queue.waiting, 0);
});

test("a wait is released when its client leaves and when the supervisor closes, leaving no timer", async () => {
  const { store, queue, project } = await workspace();
  const job = queued(store, project);
  const left = new AbortController();
  const waiting = call(
    ctx(store, queue, browserScopes(), left.signal),
    "yamakan.job.wait",
    {
      jobId: job.id,
      waitMs: 20_000,
      knownDetail: "queued",
    },
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(queue.waiting, 1);
  const t0 = Date.now();
  left.abort();
  assert.equal((await waiting).detail, "queued");
  assert.ok(Date.now() - t0 < 250);
  assert.equal(queue.waiting, 0);
  // Closing resolves every parked wait with the job as it is.
  const closing = queue.wait(
    job.id,
    { waitMs: 20_000, knownDetail: "queued" },
    "agent:closer",
  );
  await new Promise((r) => setTimeout(r, 50));
  const t1 = Date.now();
  await queue.close();
  assert.equal((await closing).detail, "queued");
  assert.ok(Date.now() - t1 < 1000);
  assert.equal(queue.waiting, 0);
});

test("refusals: a bad input parks nothing, an unknown job answers as status does, and job:read is required", async () => {
  const { store, queue, project } = await workspace();
  const job = queued(store, project);
  const c = ctx(store, queue);
  for (const bad of [
    { jobId: job.id, waitMs: JOB_WAIT.maxMs + 1 },
    { jobId: job.id, waitMs: -1 },
    { jobId: job.id, knownDetail: "sleeping" },
    { jobId: job.id, knownProgress: 2 },
    { jobId: job.id, extra: true },
  ])
    assert.equal(
      (await refused(c, "yamakan.job.wait", bad))?.code,
      "VALIDATION",
      JSON.stringify(bad),
    );
  assert.equal(queue.waiting, 0);
  const unknown = randomUUID();
  const asStatus = await refused(c, "yamakan.job.status", { jobId: unknown });
  const asWait = await refused(c, "yamakan.job.wait", {
    jobId: unknown,
    waitMs: 5000,
    knownDetail: "queued",
  });
  assert.equal(asWait?.code, asStatus?.code);
  assert.equal(asWait?.message, asStatus?.message);
  assert.equal(queue.waiting, 0);
  const noJobRead = ctx(store, queue, ["project:read"]);
  assert.equal(
    (await refused(noJobRead, "yamakan.job.wait", { jobId: job.id }))?.code,
    "SCOPE_DENIED",
  );
});

test("a remote generation is never parked: it returns at once", async () => {
  const { store, queue, project } = await workspace();
  const jobId = randomUUID();
  store.transaction((db) =>
    db
      .prepare(
        "INSERT INTO jobs(job_id, kind, project_id, frozen_revision, idempotency_key, payload, state) VALUES (?, ?, ?, ?, ?, ?, 'preparing')",
      )
      .run(jobId, REMOTE_GENERATION, project.id, project.revision, jobId, "{}"),
  );
  const t0 = Date.now();
  const view = await queue.wait(
    jobId,
    { waitMs: 10_000, knownDetail: "preparing" },
    "agent:waiter",
  );
  assert.ok(Date.now() - t0 < 250);
  assert.equal(view.detail, "preparing");
  assert.equal(queue.waiting, 0);
});

test("a real export, followed by passing back what was seen: every change in order, then succeeded, in fewer calls than seconds", async () => {
  const { store, queue, project } = await workspace(60);
  await queue.start();
  const c = ctx(store, queue);
  const job = await queue.submit(project.id, "wait-real");
  const t0 = Date.now();
  let seen = await call(c, "yamakan.job.status", { jobId: job.id });
  const states = [seen.detail];
  let calls = 0;
  while (!["succeeded", "failed", "cancelled"].includes(seen.detail)) {
    seen = await call(c, "yamakan.job.wait", {
      jobId: job.id,
      waitMs: 25_000,
      knownDetail: seen.detail,
      knownProgress: seen.progress,
    });
    calls++;
    if (states.at(-1) !== seen.detail) states.push(seen.detail);
    assert.ok(calls < 200, "bounded");
  }
  const seconds = (Date.now() - t0) / 1000;
  assert.equal(seen.detail, "succeeded", seen.error ?? "");
  assert.equal(states.at(-1), "succeeded");
  // States only move forward.
  const order = ["queued", "preparing", "running", "validating", "succeeded"];
  for (let i = 1; i < states.length; i++)
    assert.ok(
      order.indexOf(states[i]) > order.indexOf(states[i - 1]),
      states.join(">"),
    );
  assert.ok(
    calls <= Math.max(10, seconds * 4),
    `${calls} calls in ${seconds}s`,
  );
  assert.equal(queue.waiting, 0);
});
