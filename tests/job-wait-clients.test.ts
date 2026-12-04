// MPR-502: the clients of yamakan.job.wait and yamakan.events.read. The SDK helpers against stub
// clients (an older service, BUSY, a network failure, the time running out, the page rule), then
// the CLI's wait verb and its exit codes, and MCP's progress notifications against a real service.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createServer, type AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { YamakanClient, YamakanError } from "../sdk/client.ts";
import { followEvents, waitForJob } from "../sdk/wait.ts";

type Answer = (op: string, args: any) => unknown;
// A client whose calls are answered by a function: a value, or a thrown error.
const stub = (answer: Answer) => {
  const calls: { op: string; args: any }[] = [];
  const client = {
    call: async (op: string, args: any) => {
      calls.push({ op, args });
      return answer(op, args);
    },
  } as unknown as YamakanClient;
  return { client, calls };
};
const job = (detail: string, progress = 0) => ({
  id: "j",
  projectId: "p",
  revision: 1,
  state: detail === "succeeded" ? "COMPLETED" : "RUNNING",
  detail,
  progress,
  error: null,
  artifact: null,
  planHash: null,
  manifestSha256: null,
  loudness: null,
});

test("waitForJob passes back what it saw, reports each change once, and ends at a finished job", async () => {
  const sequence = [
    job("queued"),
    job("running", 0.3),
    job("running", 0.6),
    job("succeeded", 1),
  ];
  const { client, calls } = stub(() => sequence.shift());
  const updates: string[] = [];
  const { job: last, finished } = await waitForJob(client, "j", {
    onUpdate: (j) => updates.push(`${j.detail}:${j.progress}`),
  });
  assert.equal(finished, true);
  assert.equal(last?.detail, "succeeded");
  assert.deepEqual(updates, [
    "queued:0",
    "running:0.3",
    "running:0.6",
    "succeeded:1",
  ]);
  assert.ok(calls.every((c) => c.op === "yamakan.job.wait"));
  assert.equal(calls[0]!.args.knownDetail, undefined);
  assert.equal(calls[1]!.args.knownDetail, "queued");
  assert.equal(calls[2]!.args.knownProgress, 0.3);
  assert.ok(calls.every((c) => c.args.waitMs <= 25_000));
  assert.equal(
    calls[0]!.args.waitMs,
    0,
    "the first call reads the job at once",
  );
});

test("a job the service never parks is asked for about once a second, never in a tight loop", async () => {
  // A remote generation (or a service shutting down) answers at once, unchanged.
  const { client, calls } = stub(() => job("preparing", 0.1));
  const t0 = Date.now();
  const out = await waitForJob(client, "j", { timeoutMs: 3500 });
  assert.equal(out.finished, false);
  assert.ok(Date.now() - t0 >= 3000);
  assert.ok(calls.length <= 6, `${calls.length} calls in 3.5 s`);
});

test("without onUpdate, progress is not passed back: only a change of state ends a wait", async () => {
  const sequence = [
    job("running", 0.2),
    job("validating", 0.9),
    job("succeeded", 1),
  ];
  const { client, calls } = stub(() => sequence.shift());
  assert.equal((await waitForJob(client, "j")).finished, true);
  assert.ok(calls.every((c) => c.args.knownProgress === undefined));
  assert.equal(calls[1]!.args.knownDetail, "running");
});

test("against a service without the command it reads the status instead; BUSY and a network failure are retried", async () => {
  // An older service: the wait is an unknown operation, so status is read once a second.
  const older = [job("running", 0.5), job("succeeded", 1)];
  const old = stub((op) => {
    if (op === "yamakan.job.wait")
      throw new YamakanError("VALIDATION", "Unknown operation.", false, null);
    return older.shift();
  });
  const t0 = Date.now();
  const done = await waitForJob(old.client, "j");
  assert.equal(done.finished, true);
  assert.deepEqual(
    old.calls.map((c) => c.op),
    ["yamakan.job.wait", "yamakan.job.status", "yamakan.job.status"],
  );
  assert.ok(Date.now() - t0 >= 900, "status is read about once a second");
  // BUSY, then a failure to reach the service, then a failed identity check (a service stopped
  // or starting), then the answer.
  let n = 0;
  const flaky = stub(() => {
    n++;
    if (n === 1) throw new YamakanError("BUSY", "busy", true, null);
    if (n === 2) throw new TypeError("fetch failed");
    if (n === 3)
      throw new YamakanError("UNAVAILABLE", "not proved", true, null);
    return job("succeeded", 1);
  });
  assert.equal((await waitForJob(flaky.client, "j")).finished, true);
  assert.equal(n, 4);
  // Any other refusal is the caller's.
  const refused = stub(() => {
    throw new YamakanError("SCOPE_DENIED", "no", false, null);
  });
  await assert.rejects(
    waitForJob(refused.client, "j"),
    (e: unknown) => e instanceof YamakanError && e.code === "SCOPE_DENIED",
  );
});

test("waitForJob stops at its time limit with finished false and the last status seen", async () => {
  const { client } = stub(async (_op, args) => {
    await new Promise((r) => setTimeout(r, Math.min(args.waitMs, 100)));
    return job("running", 0.2);
  });
  const t0 = Date.now();
  const out = await waitForJob(client, "j", { timeoutMs: 400 });
  assert.equal(out.finished, false);
  assert.equal(out.job?.detail, "running");
  assert.ok(Date.now() - t0 < 1500);
});

test("followEvents passes the cursor and epoch back and sleeps only when nothing is waiting", async () => {
  const pages = [
    { events: [{ eventId: 1 }], next: 1, epoch: 3, reset: false, more: true },
    { events: [], next: 7, epoch: 3, reset: false, more: true },
    { events: [{ eventId: 8 }], next: 8, epoch: 3, reset: false, more: false },
    { events: [], next: 8, epoch: 3, reset: false, more: false },
  ];
  const { client, calls } = stub(() => pages.shift());
  const stop = new AbortController();
  const seen: number[] = [];
  const t0 = Date.now();
  const times: number[] = [];
  await assert.rejects(
    (async () => {
      for await (const page of followEvents(client, {
        intervalMs: 500,
        signal: stop.signal,
      })) {
        times.push(Date.now() - t0);
        seen.push(page.next);
        if (seen.length === 4) stop.abort();
      }
    })(),
  );
  assert.deepEqual(seen, [1, 7, 8, 8]);
  assert.deepEqual(
    calls.map((c) => [c.args.after, c.args.epoch]),
    [
      [0, undefined],
      [1, 3],
      [7, 3],
      [8, 3],
    ],
  );
  // No sleep while more was waiting or a page held events.
  assert.ok(times[2]! < 300, String(times));
});

// ---- The CLI and MCP against a real service.

const bases: string[] = [];
after(() =>
  Promise.all(bases.map((b) => rm(b, { recursive: true, force: true }))),
);
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
const at = (file: string) =>
  fileURLToPath(new URL(`../${file}`, import.meta.url));

async function service() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-wait-clients-"));
  bases.push(root);
  const port = await freePort();
  const env = {
    ...process.env,
    YAMAKAN_WORKSPACE: root,
    YAMAKAN_PORT: String(port),
    YAMAKAN_URL: `http://127.0.0.1:${port}`,
    YAMAKAN_MCP_LOCAL_CLIENT: "1",
  };
  const server = fork(at("server/main.ts"), [], {
    env,
    silent: true,
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("startup timeout")), 30000);
    server.stdout?.on("data", (c) => {
      if (String(c).includes("Yamakan is running")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const { readFile } = await import("node:fs/promises");
  const token = (await readFile(path.join(root, "token"), "utf8")).trim();
  const client = new YamakanClient({ baseUrl: env.YAMAKAN_URL, token });
  const stop = async () => {
    const done = once(server, "exit");
    server.kill();
    await done;
  };
  return { env, client, stop };
}

async function exportJob(client: YamakanClient, frames = 30) {
  const created = await client.call("yamakan.project.create", { name: "Wait" });
  const project = await client.call("yamakan.project.save", {
    project: {
      ...created,
      width: 320,
      height: 180,
      clips: [
        {
          id: randomUUID(),
          trackId: created.tracks[0]!.id,
          assetId: null,
          startFrame: 0,
          durationFrames: frames,
          sourceFrame: 0,
          title: "Waited on",
        },
      ],
    },
    expectedRevision: created.revision,
  } as never);
  return client.call("yamakan.export.video", {
    projectId: (project as { id: string }).id,
    idempotencyKey: randomUUID(),
  });
}

const cli = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, [at("cli/main.ts"), ...args], {
      env,
      windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("exit", (code) => resolve({ code, out }));
  });

test("the CLI's wait: 0 for a job that succeeds, 2 when the time runs out first, 1 when the call is refused", async () => {
  const s = await service();
  try {
    const job = await exportJob(s.client, 300);
    const done = await cli(s.env, "wait", job.id, "300");
    assert.equal(done.code, 0, done.out);
    assert.match(done.out, /"detail": "succeeded"/);
    // The time runs out first: exit 2 with the last status printed. The CLI's own start counts
    // against its one second, so the export is near the ten-minute limit (567 s at 30 fps) to
    // outlast it on a fast host (300 and 3,000 frames did not), and is cancelled after.
    const long = await exportJob(s.client, 17_000);
    const short = await cli(s.env, "wait", long.id, "1");
    assert.equal(short.code, 2, short.out);
    assert.match(short.out, /"detail"/);
    await s.client.call("yamakan.job.cancel", { jobId: long.id });
    const unknown = await cli(s.env, "wait", randomUUID(), "5");
    assert.equal(unknown.code, 1, unknown.out);
  } finally {
    await s.stop();
  }
});

test("MCP: a wait with a progress token sends rising progress, then the status as the result; without one, none", async () => {
  const s = await service();
  const mcp = spawn(process.execPath, [at("mcp/main.ts")], {
    env: s.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines = createInterface({ input: mcp.stdout! })[Symbol.asyncIterator]();
  let id = 1;
  const send = (method: string, params: object) =>
    mcp.stdin!.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: id++, method, params })}\n`,
    );
  // Reads until the answer to this request, keeping the notifications that came before it.
  const answer = async (want: number) => {
    const notes: any[] = [];
    for (;;) {
      const { value } = await lines.next();
      const msg = JSON.parse(value as string);
      if (msg.id === want) return { msg, notes };
      notes.push(msg);
    }
  };
  try {
    const job = await exportJob(s.client, 300);
    const asked = id;
    send("tools/call", {
      name: "yamakan_job_wait",
      arguments: { jobId: job.id, waitMs: 25_000, knownDetail: "queued" },
      _meta: { progressToken: "tok-1" },
    });
    let { msg, notes } = await answer(asked);
    // Keep waiting (as a client would) until the export finishes, gathering progress.
    const all = [...notes];
    const perCall = [notes];
    let result = JSON.parse(msg.result.content[0].text);
    for (let i = 0; i < 40 && result.detail !== "succeeded"; i++) {
      const next = id;
      send("tools/call", {
        name: "yamakan_job_wait",
        arguments: {
          jobId: job.id,
          waitMs: 25_000,
          knownDetail: result.detail,
          knownProgress: result.progress,
        },
        _meta: { progressToken: "tok-1" },
      });
      ({ msg, notes } = await answer(next));
      all.push(...notes);
      perCall.push(notes);
      result = JSON.parse(msg.result.content[0].text);
    }
    assert.equal(result.detail, "succeeded");
    assert.ok(all.length > 0, "progress was reported");
    for (const n of all) {
      assert.equal(n.method, "notifications/progress");
      assert.equal(n.params.progressToken, "tok-1");
      assert.equal(n.params.total, 1);
      assert.equal(typeof n.params.message, "string");
    }
    // Within one call the values only rise, and none is sent after its answer.
    for (const notesOfCall of perCall) {
      const values = notesOfCall.map((n: any) => n.params.progress);
      for (let i = 1; i < values.length; i++)
        assert.ok(values[i] > values[i - 1], JSON.stringify(values));
      assert.ok(values.every((v: number) => v >= 0 && v <= 1));
    }
    // Without a token: one plain call and no notification before its answer.
    const plain = id;
    send("tools/call", {
      name: "yamakan_job_wait",
      arguments: { jobId: job.id, waitMs: 1000 },
    });
    const bare = await answer(plain);
    assert.deepEqual(bare.notes, []);
    assert.equal(
      JSON.parse(bare.msg.result.content[0].text).detail,
      "succeeded",
    );
  } finally {
    const done = once(mcp, "exit");
    mcp.stdin!.end();
    await done;
    await s.stop();
  }
});

// A workspace whose agent token was made by a person before the service starts, a service that can
// be restarted on the same port, and a long export.
async function restartable() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-wait-restart-"));
  bases.push(root);
  const { ProjectStore } = await import("../core/store.ts");
  const { JobSupervisor } = await import("../core/jobs.ts");
  const { browserScopes, execute } =
    await import("../core/command/registry.ts");
  const store = new ProjectStore(root);
  await store.initialize();
  const queue = new JobSupervisor(store);
  const made = (
    await execute(
      {
        store,
        queue,
        principal: { id: "browser-ui", scopes: browserScopes() },
      },
      "yamakan.agent.create" as never,
      {
        scopes: ["project:read", "project:write", "render:execute", "job:read"],
      } as never,
    )
  ).result as { token: string };
  await queue.close();
  store.close();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    YAMAKAN_WORKSPACE: root,
    YAMAKAN_PORT: String(port),
    YAMAKAN_URL: base,
  };
  let server: ReturnType<typeof fork> | null = null;
  const start = async () => {
    server = fork(at("server/main.ts"), [], {
      env,
      silent: true,
      windowsHide: true,
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("startup timeout")),
        60000,
      );
      server!.stdout?.on("data", (c) => {
        if (String(c).includes("Yamakan is running")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  };
  const stop = async () => {
    if (!server || server.exitCode !== null) return;
    const done = once(server, "exit");
    server.kill();
    await done;
  };
  await start();
  const agent = new YamakanClient({ baseUrl: base, token: made.token });
  const running = async (jobId: string) => {
    for (let i = 0; i < 600; i++) {
      const j = await agent.call("yamakan.job.status", { jobId });
      if (j.detail === "running" && j.progress > 0) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("the export never ran");
  };
  return { env, agent, start, stop, running };
}

test("waitForJob, with an agent token, follows an export through a restart of the service made while it waits", async () => {
  const r = await restartable();
  try {
    const job = await exportJob(r.agent, 3000);
    const updates: string[] = [];
    const following = waitForJob(r.agent, job.id, {
      timeoutMs: 10 * 60_000,
      onUpdate: (j) => updates.push(j.detail),
    });
    await r.running(job.id);
    // The service goes away while the wait is held, and comes back.
    await r.stop();
    await new Promise((res) => setTimeout(res, 1500));
    await r.start();
    const out = await following;
    assert.equal(out.finished, true);
    assert.equal(out.job?.detail, "succeeded", out.job?.error ?? "");
    assert.equal(out.job?.id, job.id);
    assert.ok(updates.includes("running"));
  } finally {
    await r.stop();
  }
});

test("the CLI's wait follows an export through a restart of the service and exits 0", async () => {
  const r = await restartable();
  try {
    const job = await exportJob(r.agent, 3000);
    const waiting = cli(r.env, "wait", job.id, "600");
    await r.running(job.id);
    await r.stop();
    await new Promise((res) => setTimeout(res, 1500));
    await r.start();
    const done = await waiting;
    assert.equal(done.code, 0, done.out);
    assert.match(done.out, /"detail": "succeeded"/);
  } finally {
    await r.stop();
  }
});
