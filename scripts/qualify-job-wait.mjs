/**
 * MPR-502: an agent follows an export through a restart of the service, over MCP, with the real
 * service and the real MCP server. A person makes an agent token on the page (project:read,
 * project:write, render:execute, job:read, job:control). The agent's MCP server, as a scripted
 * JSON-RPC client with no model, creates a project, uploads a generated clip with the same token,
 * places it with yamakan_timeline_insert, saves the revision cursor, starts yamakan_export_video and
 * waits with yamakan_job_wait and a progress token. The script restarts the service during the
 * export; the client waits again until it succeeds, then reads yamakan_events_read from the cursor
 * it saved before the restart. Real Edge for the page, real FFmpeg; no model.
 *
 * A missing browser or media runtime is BLOCKED, never PASS.
 *
 * Usage: node scripts/qualify-job-wait.mjs [receipt.json]
 */
import { chromium } from "playwright-core";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { writeLaunchLink } from "../core/launch.ts";
import { mediaTools } from "../core/process/workers.ts";
import { readHost } from "./qualify-host.mjs";
import { YamakanClient } from "../sdk/client.ts";
import { waitForJob } from "../sdk/wait.ts";
import { mediaPreflight } from "./media-runtime-preflight.mjs";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ?? at("docs/evidence/qualification/mpr-502-job-wait.json");

const root = mkdtempSync(path.join(tmpdir(), "yamakan-job-wait-"));
const workspace = path.join(root, "workspace");
const port = 24405;
const url = `http://127.0.0.1:${port}`;
const TICKS = 705_600_000;
const CLIP_SECONDS = 40;
// The SDK's export is of the clip placed this many times (600 s, the timeline's ten-minute limit), so
// it takes at least the card's 60 seconds.
const LONG_COPIES = 15;
const steps = [];
const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
let service;
let browser;
let mcp;
let passed = false;
let blocked = null;
let failure = null;
const pageErrors = [];
const measured = {};

const start = async () => {
  service = fork(at("server/main.ts"), [], {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: workspace,
      YAMAKAN_PORT: String(port),
    },
    silent: true,
    windowsHide: true,
  });
  let stderr = "";
  service.stderr.on(
    "data",
    (c) => (stderr = (stderr + String(c)).slice(-2000)),
  );
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Startup timeout: ${stderr.slice(-500)}`)),
      60000,
    );
    service.stdout.on("data", (c) => {
      if (!String(c).includes("Yamakan is running")) return;
      clearTimeout(timer);
      resolve();
    });
    service.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Service exited ${code}: ${stderr.slice(-500)}`));
    });
  });
};
const stop = async (child) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, "exit");
  child.kill();
  await gone;
};

try {
  const pre = mediaPreflight({
    recordTool: (exe) => ({
      present: existsSync(exe),
      name: path.basename(exe),
    }),
  });
  measured.mediaRuntime = pre?.mediaRuntime ?? null;
  if (pre?.mediaRuntime?.valid === false) {
    blocked = "The media runtime is not valid on this host.";
    throw new Error(blocked);
  }
  execFileSync("npm", ["run", "build"], {
    stdio: "inherit",
    windowsHide: true,
    shell: true,
  });
  await start();
  await writeLaunchLink(workspace, url);
  try {
    browser = await chromium.launch({
      channel: process.env.YAMAKAN_BROWSER_CHANNEL || "msedge",
      headless: true,
    });
  } catch (e) {
    blocked = "The browser does not start on this host.";
    throw e;
  }
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const launch = readFileSync(path.join(workspace, "launch"), "utf8")
    .split("\n")[0]
    .trim();
  await page.goto(launch);
  await page.waitForFunction(() => location.hash === "");
  const made = await page.evaluate(async () => {
    const stored = JSON.parse(
      sessionStorage.getItem("yamakan.session") ?? "null",
    );
    const res = await fetch("/api/v1/call", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Yamakan-Session": stored.session,
      },
      body: JSON.stringify({
        apiVersion: 1,
        operation: "yamakan.agent.create",
        parameters: {
          label: "Export follower",
          scopes: [
            "project:read",
            "project:write",
            "render:execute",
            "job:read",
            "job:control",
          ],
          mode: "direct",
        },
      }),
    });
    return (await res.json()).result;
  });
  const token = made.token;
  assert.ok(token);
  step("a person makes the agent's token on the page");

  // The agent's MCP server: its token in a file, read for every call.
  const tokenFile = path.join(root, "agent.token");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const {
    YAMAKAN_MCP_LOCAL_CLIENT: _a,
    YAMAKAN_AGENT_TOKEN: _b,
    ...env
  } = process.env;
  mcp = spawn(process.execPath, [at("mcp/main.ts")], {
    env: {
      ...env,
      YAMAKAN_WORKSPACE: path.join(root, "no-workspace"),
      YAMAKAN_AGENT_TOKEN_FILE: tokenFile,
      YAMAKAN_URL: url,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let id = 1;
  const progress = [];
  // A request and its answer; progress notifications that come before it are kept.
  const rpc = async (method, params) => {
    const mine = id++;
    mcp.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`,
    );
    for (;;) {
      const { value } = await lines.next();
      const msg = JSON.parse(value);
      if (msg.method === "notifications/progress") progress.push(msg.params);
      if (msg.id === mine) return msg;
    }
  };
  const tool = async (name, args, meta) => {
    const msg = await rpc("tools/call", {
      name,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    });
    if (msg.error) throw new Error(`${name}: ${msg.error.message}`);
    const body = JSON.parse(msg.result.content[0].text);
    if (msg.result.isError) {
      const e = new Error(`${name}: ${body.code} ${body.message}`);
      e.code = body.code;
      throw e;
    }
    return body;
  };
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qualify", version: "1" },
  });

  // A project with a generated clip, uploaded with the agent's own token and placed by it.
  const clip = path.join(root, "clip.mp4");
  execFileSync(
    mediaTools().ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=640x360:rate=30:duration=${CLIP_SECONDS}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      clip,
    ],
    { windowsHide: true },
  );
  const project = await tool("yamakan_project_create", {
    name: "Followed export",
  });
  const bytes = readFileSync(clip);
  const uploaded = await (
    await fetch(`${url}/api/v1/projects/${project.id}/assets`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Asset-Name": "clip.mp4",
        "Content-Length": String(statSync(clip).size),
      },
      body: bytes,
    })
  ).json();
  const asset = uploaded.asset;
  assert.ok(asset?.id, JSON.stringify(uploaded).slice(0, 300));
  const head = uploaded.project;
  const track = head.tracks.find((t) => t.kind === "video");
  let placed = await tool("yamakan_timeline_insert", {
    projectId: project.id,
    expectedRevision: head.revision,
    clipId: randomUUID(),
    trackId: track.id,
    assetId: asset.id,
    title: null,
    startTicks: 0,
    durationTicks: CLIP_SECONDS * TICKS,
    sourceStartTicks: 0,
  });
  const cursor = await tool("yamakan_events_read", { projectId: project.id });
  step(
    "the agent uploads a clip with its own token, places it, and saves the revision cursor",
    {
      cursor: { next: cursor.next, epoch: cursor.epoch },
    },
  );

  // The export, waited on with a progress token, the service restarted while it runs.
  const job = await tool("yamakan_export_video", {
    projectId: project.id,
    idempotencyKey: randomUUID(),
  });
  let seen = { detail: job.detail ?? "queued", progress: job.progress ?? 0 };
  let calls = 0;
  let restarted = false;
  let jobIdAfter = null;
  const t0 = Date.now();
  const restartedAt = { progress: null, detail: null };
  while (
    !["succeeded", "failed", "cancelled", "reconciliationRequired"].includes(
      seen.detail,
    )
  ) {
    assert.ok(
      Date.now() - t0 < 15 * 60_000,
      "the export finished within 15 minutes",
    );
    if (!restarted && seen.detail === "running" && seen.progress > 0) {
      restartedAt.progress = seen.progress;
      restartedAt.detail = seen.detail;
      await stop(service);
      await start();
      restarted = true;
    }
    try {
      const view = await tool(
        "yamakan_job_wait",
        {
          jobId: job.id,
          waitMs: 25_000,
          knownDetail: seen.detail,
          knownProgress: seen.progress,
        },
        { progressToken: "export" },
      );
      calls++;
      if (restarted) jobIdAfter = view.id;
      seen = view;
    } catch (e) {
      // A refusal from the service is the agent's to see; only an unreachable service (it is
      // restarting) is tried again shortly, as a client would.
      if (e.code) throw e;
      calls++;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
  assert.equal(seen.detail, "succeeded", seen.error ?? "");
  assert.ok(restarted, "the service was restarted during the export");
  assert.equal(jobIdAfter, job.id);
  const values = progress
    .filter((p) => p.progressToken === "export")
    .map((p) => p.progress);
  assert.ok(values.length > 0, "progress was reported");
  measured.export = {
    jobIdBefore: job.id,
    jobIdAfter,
    seconds,
    serviceCallsWhileWaiting: calls,
    progressValues: values,
    restartedAt,
  };
  step(
    "the agent follows the export through a restart of the service until it succeeds",
    measured.export,
  );

  // The revision cursor saved before the restart still reads on.
  const after = await tool("yamakan_events_read", {
    projectId: project.id,
    after: cursor.next,
    epoch: cursor.epoch,
  });
  assert.equal(after.reset, false);
  step("the cursor saved before the restart reads on after it", {
    events: after.events.length,
    next: after.next,
    reset: after.reset,
  });

  // The SDK, as an agent that does not ask for progress: a second export, at least 60 seconds
  // long, its calls counted. The clip is placed again end to end so the export takes that long.
  for (let i = 1; i < LONG_COPIES; i++)
    placed = await tool("yamakan_timeline_insert", {
      projectId: project.id,
      expectedRevision: placed.revision,
      clipId: randomUUID(),
      trackId: track.id,
      assetId: asset.id,
      title: null,
      startTicks: i * CLIP_SECONDS * TICKS,
      durationTicks: CLIP_SECONDS * TICKS,
      sourceStartTicks: 0,
    });
  let sdkCalls = 0;
  const agentClient = new YamakanClient({ baseUrl: url, token });
  const counted = {
    call: (...args) => {
      sdkCalls++;
      return agentClient.call(...args);
    },
  };
  const second = await tool("yamakan_export_video", {
    projectId: project.id,
    idempotencyKey: randomUUID(),
  });
  const t1 = Date.now();
  const followed = await waitForJob(counted, second.id, {
    timeoutMs: 15 * 60_000,
  });
  const secondSeconds = Number(((Date.now() - t1) / 1000).toFixed(1));
  assert.equal(followed.finished, true);
  assert.equal(followed.job.detail, "succeeded", followed.job.error ?? "");
  // The card's bound is for an export of at least 60 seconds: a shorter one proves nothing.
  assert.ok(
    secondSeconds >= 60,
    `the SDK's export took ${secondSeconds}s, under the 60 s the card measures; raise LONG_COPIES`,
  );
  // At most 10 calls for a 60-second export: one per change of state, and one per 25 s otherwise.
  assert.ok(
    sdkCalls <= 10 + Math.floor(Math.max(0, secondSeconds - 60) / 25),
    `${sdkCalls} calls in ${secondSeconds}s`,
  );
  measured.sdkWithoutProgress = {
    timelineSeconds: LONG_COPIES * CLIP_SECONDS,
    seconds: secondSeconds,
    serviceCalls: sdkCalls,
  };
  step(
    "the SDK follows an export without asking for progress in few calls",
    measured.sdkWithoutProgress,
  );

  assert.deepEqual(pageErrors, []);
  passed = true;
} catch (e) {
  failure =
    e instanceof Error
      ? `${e.message}\n${e.stack?.split("\n").slice(1, 4).join("\n")}`
      : String(e);
  console.error(failure);
} finally {
  if (mcp) {
    const done = once(mcp, "exit");
    mcp.stdin.end();
    await done;
  }
  await browser?.close().catch(() => {});
  await stop(service);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left in the temporary folder.
  }
  mkdirSync(path.dirname(receiptOut), { recursive: true });
  writeFileSync(
    receiptOut,
    `${JSON.stringify({ task: "mpr-502-job-wait", gitHead, dirty, host, outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", passed, blocked, failure, pageErrors, measured, steps }, null, 2)}\n`,
  );
}
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
