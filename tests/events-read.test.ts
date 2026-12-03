// MPR-502: yamakan.events.read, the cursor over committed revisions: paging, more, the project
// filter under its scan bound, a reset after a restore's new epoch, and the scope.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EVENT_LIMITS, ProjectStore } from "../core/store.ts";
import { JobSupervisor } from "../core/jobs.ts";
import {
  browserScopes,
  execute,
  type CommandContext,
  type Scope,
} from "../core/command/registry.ts";
import { toCommandError } from "../core/command/errors.ts";
import { bumpDirectorEpoch } from "../core/director/runtime.ts";

const bases: string[] = [];
const handles: { close(): unknown }[] = [];
after(async () => {
  for (const h of handles.reverse()) await h.close();
  await Promise.all(bases.map((b) => rm(b, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-events-"));
  bases.push(root);
  const store = new ProjectStore(root);
  handles.push(store);
  await store.initialize();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  const c = (scopes: Iterable<Scope> = browserScopes()): CommandContext => ({
    store,
    queue,
    principal: { id: "agent:reader", scopes: new Set(scopes), mode: "direct" },
  });
  const read = async (args: object, scopes?: Iterable<Scope>) =>
    (await execute(c(scopes), "yamakan.events.read" as never, args as never))
      .result as any;
  return { store, queue, c, read };
}

test("committed revisions come in event order, page by page, never skipping one", async () => {
  const w = await workspace();
  const a = await w.store.create("A");
  let head = a;
  for (let i = 0; i < 6; i++)
    head = await w.store.save({ ...head, name: `A${i}` }, head.revision);
  const all = await w.read({});
  assert.equal(all.format, "yamakan.events");
  assert.equal(all.formatVersion, 1);
  assert.equal(all.reset, false);
  assert.equal(typeof all.epoch, "number");
  assert.ok(all.events.length >= 7);
  assert.equal(all.more, false);
  for (const e of all.events) assert.equal(e.kind, "revision");
  const ids = all.events.map((e: { eventId: number }) => e.eventId);
  assert.deepEqual(
    ids,
    [...ids].sort((x: number, y: number) => x - y),
  );
  // Two at a time from the start covers exactly the same events.
  const paged: number[] = [];
  let after = 0;
  for (let i = 0; i < 20; i++) {
    const page = await w.read({ after, limit: 2 });
    paged.push(...page.events.map((e: { eventId: number }) => e.eventId));
    after = page.next;
    if (!page.more) break;
  }
  assert.deepEqual(paged, ids);
  // Nothing new: the same cursor comes back.
  const empty = await w.read({ after: all.next });
  assert.deepEqual(empty.events, []);
  assert.equal(empty.next, all.next);
  assert.equal(empty.more, false);
});

test("the project filter scans at most its bound, and its cursor still moves past the other project's rows", async () => {
  const w = await workspace();
  const mine = await w.store.create("Mine");
  const otherId = randomUUID();
  // More rows of another project than one call may scan, then one of mine.
  w.store.transaction((db) => {
    const insert = db.prepare(
      "INSERT INTO outbox(project_id, revision, operation) VALUES (?, ?, ?)",
    );
    for (let i = 0; i < EVENT_LIMITS.scan + 10; i++)
      insert.run(otherId, i + 1, "seed");
  });
  const saved = await w.store.save({ ...mine, name: "Mine 2" }, mine.revision);
  const first = await w.read({ projectId: mine.id });
  // Exactly the bound was scanned: the cursor stands on the 5,000th row.
  const boundId = w.store.read(
    (db) =>
      (
        db
          .prepare(
            "SELECT event_id FROM outbox ORDER BY event_id LIMIT 1 OFFSET ?",
          )
          .get(EVENT_LIMITS.scan - 1) as { event_id: number }
      ).event_id,
  );
  assert.equal(first.next, boundId);
  // The first page holds my creation, scans its bound and says there is more.
  assert.ok(
    first.events.every((e: { projectId: string }) => e.projectId === mine.id),
  );
  assert.equal(first.more, true);
  const second = await w.read({ projectId: mine.id, after: first.next });
  assert.ok(second.next > first.next);
  const revisions = [...first.events, ...second.events].map(
    (e: { revision: number }) => e.revision,
  );
  assert.ok(revisions.includes(saved.revision), JSON.stringify(revisions));
  assert.equal(second.more, false);
});

test("a cursor from another epoch is reset and starts from the beginning", async () => {
  const w = await workspace();
  await w.store.create("Epoch");
  const before = await w.read({});
  w.store.transaction((db) => bumpDirectorEpoch(db));
  const after = await w.read({ after: before.next, epoch: before.epoch });
  assert.equal(after.reset, true);
  assert.notEqual(after.epoch, before.epoch);
  assert.deepEqual(
    after.events.map((e: { eventId: number }) => e.eventId),
    before.events.map((e: { eventId: number }) => e.eventId),
  );
  const same = await w.read({ after: before.next, epoch: after.epoch });
  assert.equal(same.reset, false);
});

test("bad input is refused, and project:read is required", async () => {
  const w = await workspace();
  for (const bad of [
    { after: -1 },
    { limit: EVENT_LIMITS.page + 1 },
    { limit: 0 },
    { epoch: 0 },
    { projectId: "not-an-id" },
    { cursor: 1 },
  ])
    assert.equal(
      await execute(w.c(), "yamakan.events.read" as never, bad as never).then(
        () => null,
        (e) => toCommandError(e).code,
      ),
      "VALIDATION",
      JSON.stringify(bad),
    );
  assert.equal(
    await execute(
      w.c(["job:read"]),
      "yamakan.events.read" as never,
      {} as never,
    ).then(
      () => null,
      (e) => toCommandError(e).code,
    ),
    "SCOPE_DENIED",
  );
});
