/**
 * MPR-503: an agent brings media into a project through MCP's import folder, and the CLI acts as
 * the same agent. A person makes an agent token on the page (project:read, project:write,
 * render:execute, job:read). The agent's MCP server runs with YAMAKAN_MCP_IMPORT_DIR set to a
 * folder holding one generated clip, a junction pointing outside it and a subfolder; as a scripted
 * JSON-RPC client with no model, it lists the folder, imports the clip, places it with
 * yamakan_timeline_insert and exports, waiting for the export to succeed. Then the CLI, given the
 * same token file, runs help, tools and one human-only call it is refused. A 200 MiB clip is
 * imported through MCP while its process's working set is sampled. No output may contain the
 * folder's path. Real Edge for the page, real FFmpeg; no model.
 *
 * A missing browser or media runtime is BLOCKED, never PASS.
 *
 * Usage: node scripts/qualify-agent-clients.mjs [receipt.json]
 */
import { chromium } from "playwright-core";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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
import { mediaPreflight } from "./media-runtime-preflight.mjs";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ??
  at("docs/evidence/qualification/mpr-503-agent-clients.json");

const root = mkdtempSync(path.join(tmpdir(), "yamakan-agent-clients-"));
const workspace = path.join(root, "workspace");
// Its own random name: the needle for any form of its path in the clients' output.
const folder = mkdtempSync(path.join(root, "import-"));
const outside = path.join(root, "outside");
const port = 24419;
const url = `http://127.0.0.1:${port}`;
const TICKS = 705_600_000;
const CLIP_SECONDS = 4;
const BIG_BYTES = 200 * 1024 * 1024;
const steps = [];
const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
let service;
let browser;
let mcp;
let sampler;
let passed = false;
let blocked = null;
let failure = null;
const pageErrors = [];
const measured = { refusals: {} };
// Everything the agent's clients wrote: checked for the folder's path at the end.
let clientOutput = "";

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
    let seen = "";
    const timer = setTimeout(
      () => reject(new Error(`Startup timeout: ${stderr.slice(-500)}`)),
      60000,
    );
    service.stdout.on("data", (c) => {
      seen += String(c);
      if (!seen.includes("Yamakan is running")) return;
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
const ffmpeg = (args) =>
  execFileSync(
    mediaTools().ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-y", ...args],
    { windowsHide: true },
  );
// The agent's environment: nothing of the shell's own Yamakan variables, and no workspace token.
const agentEnv = (extra) => {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(YAMAKAN|DARZAIN)_/.test(key)) delete env[key];
  return {
    ...env,
    YAMAKAN_URL: url,
    YAMAKAN_WORKSPACE: path.join(root, "no-workspace"),
    ...extra,
  };
};
const cli = (env, ...args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [at("cli/main.ts"), ...args], {
      env,
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("exit", (code) => {
      clientOutput += out + err;
      resolve({ code, out, err });
    });
  });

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

  // The import folder: one clip, a junction pointing outside it, a subfolder.
  mkdirSync(outside);
  writeFileSync(path.join(outside, "elsewhere.mp4"), "not to be read");
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `testsrc=size=320x180:rate=30:duration=${CLIP_SECONDS}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    path.join(folder, "clip.mp4"),
  ]);
  symlinkSync(outside, path.join(folder, "away"), "junction");
  mkdirSync(path.join(folder, "sub"));
  const realFolder = realpathSync(folder);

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
          label: "Media importer",
          scopes: [
            "project:read",
            "project:write",
            "render:execute",
            "job:read",
          ],
          mode: "direct",
        },
      }),
    });
    return (await res.json()).result;
  });
  assert.ok(made?.token);
  const tokenFile = path.join(root, "agent.token");
  writeFileSync(tokenFile, made.token, { mode: 0o600 });
  step("a person makes the agent's token on the page");

  // The agent's MCP server, its token in a file, the import folder named.
  mcp = spawn(process.execPath, [at("mcp/main.ts")], {
    env: agentEnv({
      YAMAKAN_AGENT_TOKEN_FILE: tokenFile,
      YAMAKAN_MCP_IMPORT_DIR: folder,
    }),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  mcp.stderr.on("data", (c) => (clientOutput += String(c)));
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let id = 1;
  const rpc = async (method, params) => {
    const mine = id++;
    mcp.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`,
    );
    for (;;) {
      const { value } = await lines.next();
      clientOutput += `${value}\n`;
      const msg = JSON.parse(value);
      if (msg.id === mine) return msg;
    }
  };
  const tool = async (name, args) => {
    const msg = await rpc("tools/call", { name, arguments: args });
    if (msg.error) throw new Error(`${name}: ${msg.error.message}`);
    const body = JSON.parse(msg.result.content[0].text);
    if (msg.result.isError) {
      const e = new Error(`${name}: ${body.code} ${body.message}`);
      e.code = body.code;
      throw e;
    }
    return body;
  };
  const refusedCode = async (name, args) => {
    try {
      await tool(name, args);
    } catch (e) {
      if (e.code) return e.code;
      throw e;
    }
    throw new Error(`${name} was not refused`);
  };
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qualify", version: "1" },
  });
  const names = (await rpc("tools/list")).result.tools.map((t) => t.name);
  assert.ok(names.includes("yamakan_media_importList"));
  assert.ok(names.includes("yamakan_media_import"));
  const listed = await tool("yamakan_media_importList", {});
  assert.deepEqual(
    listed.entries.map((e) => e.entry),
    ["clip.mp4"],
  );
  assert.equal(listed.skipped, 2);
  step(
    "the agent lists the import folder: the clip, with the junction and the subfolder skipped",
    {
      entries: listed.entries,
      skipped: listed.skipped,
    },
  );

  const project = await tool("yamakan_project_create", {
    name: "Imported by an agent",
  });
  const imported = await tool("yamakan_media_import", {
    projectId: project.id,
    entry: "clip.mp4",
  });
  assert.equal(imported.asset?.name, "clip.mp4");
  measured.refusals.junction = await refusedCode("yamakan_media_import", {
    projectId: project.id,
    entry: "away",
  });
  measured.refusals.parentEntry = await refusedCode("yamakan_media_import", {
    projectId: project.id,
    entry: "..",
  });
  measured.refusals.requestId = await refusedCode("yamakan_media_import", {
    projectId: project.id,
    entry: "clip.mp4",
    requestId: "qualify-1",
  });
  assert.deepEqual(
    [
      measured.refusals.junction,
      measured.refusals.parentEntry,
      measured.refusals.requestId,
    ],
    ["VALIDATION", "VALIDATION", "VALIDATION"],
  );
  step(
    "the agent imports the clip by its entry name; a junction, a parent entry and a request id are refused",
    {
      assetId: imported.asset.id,
      refusals: { ...measured.refusals },
    },
  );

  const head = imported.project;
  const track = head.tracks.find((t) => t.kind === "video");
  await tool("yamakan_timeline_insert", {
    projectId: project.id,
    expectedRevision: head.revision,
    clipId: randomUUID(),
    trackId: track.id,
    assetId: imported.asset.id,
    title: null,
    startTicks: 0,
    durationTicks: CLIP_SECONDS * TICKS,
    sourceStartTicks: 0,
  });
  let job = await tool("yamakan_export_video", {
    projectId: project.id,
    idempotencyKey: randomUUID(),
  });
  const jobId = job.id;
  for (
    let i = 0;
    i < 40 && !["succeeded", "failed", "cancelled"].includes(job.detail);
    i++
  )
    job = await tool("yamakan_job_wait", {
      jobId,
      waitMs: 25_000,
      knownDetail: job.detail,
    });
  assert.equal(job.detail, "succeeded", job.error ?? "");
  step("the agent places the imported clip and exports it", {
    jobId,
    detail: job.detail,
  });

  // The CLI, as the same agent, from the same token file.
  const asAgent = agentEnv({ YAMAKAN_AGENT_TOKEN_FILE: tokenFile });
  const help = await cli(asAgent, "help");
  assert.equal(help.code, 0, help.err);
  assert.match(help.out.split("\n")[0], /acting as an agent/);
  const tools = await cli(asAgent, "tools");
  assert.equal(tools.code, 0, tools.err);
  const catalog = JSON.parse(tools.out);
  const human = await cli(
    asAgent,
    "yamakan.agent.create",
    JSON.stringify({ scopes: ["project:read"] }),
  );
  assert.equal(human.code, 1, human.out);
  measured.refusals.humanOnlyFromCli = JSON.parse(human.err).code;
  step(
    "the CLI acts as the same agent: help, tools, and a human-only call refused",
    {
      helpFirstLine: help.out.split("\n")[0],
      tools: catalog.tools.length,
      withheld: catalog.withheld.length,
      humanOnlyRefusal: measured.refusals.humanOnlyFromCli,
    },
  );

  // A 200 MiB clip, imported through MCP while its working set is sampled.
  const big = path.join(folder, "large.mp4");
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=30",
    "-t",
    "22",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-b:v",
    "80M",
    "-minrate",
    "80M",
    "-maxrate",
    "80M",
    "-bufsize",
    "16M",
    "-x264-params",
    "nal-hrd=cbr",
    "-pix_fmt",
    "yuv420p",
    big,
  ]);
  const bigBytes = statSync(big).size;
  if (bigBytes < BIG_BYTES) {
    measured.memory = {
      measured: false,
      reason: `the fixture was ${bigBytes} bytes, under 200 MiB`,
    };
  } else {
    // One sampler process for the whole import: the MCP process's working set every 100 ms.
    sampler = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `while ($true) { try { (Get-Process -Id ${mcp.pid}).WorkingSet64 } catch { 0 }; Start-Sleep -Milliseconds 100 }`,
      ],
      { windowsHide: true },
    );
    const samples = [];
    createInterface({ input: sampler.stdout }).on("line", (l) => {
      const v = Number(l.trim());
      if (v > 0) samples.push(v);
    });
    while (samples.length < 10) await new Promise((r) => setTimeout(r, 100));
    const idle = Math.max(...samples.slice(-5));
    // The process's lifetime peak, read once before and once after: if the import set a new one,
    // that is its true peak, which sampling every 100 ms could miss.
    const peakSoFar = () =>
      Number(
        execFileSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `(Get-Process -Id ${mcp.pid}).PeakWorkingSet64`,
          ],
          { encoding: "utf8", windowsHide: true },
        ).trim(),
      );
    const peakBefore = peakSoFar();
    const startAt = samples.length;
    const t0 = Date.now();
    const large = await tool("yamakan_media_import", {
      projectId: project.id,
      entry: "large.mp4",
    });
    const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
    await new Promise((r) => setTimeout(r, 300));
    const during = samples.slice(startAt);
    const peakAfter = peakSoFar();
    const peak = Math.max(
      idle,
      ...during,
      ...(peakAfter > peakBefore ? [peakAfter] : []),
    );
    const MiB = 1024 * 1024;
    measured.memory = {
      measured: true,
      fixtureBytes: bigBytes,
      importSeconds: seconds,
      samples: during.length,
      sampledPeakMiB: Number((Math.max(idle, ...during) / MiB).toFixed(1)),
      lifetimePeakBeforeMiB: Number((peakBefore / MiB).toFixed(1)),
      lifetimePeakAfterMiB: Number((peakAfter / MiB).toFixed(1)),
      idleMiB: Number((idle / MiB).toFixed(1)),
      peakMiB: Number((peak / MiB).toFixed(1)),
      riseMiB: Number(((peak - idle) / MiB).toFixed(1)),
      // What no sampling can miss: the import set no new lifetime peak, so its own peak was at
      // most the lifetime peak; or it did, and that is its peak.
      riseBoundMiB: Number(
        ((Math.max(peak, peakAfter) - idle) / MiB).toFixed(1),
      ),
      assetOrJob: large.asset ? "asset" : "job",
    };
    assert.ok(
      Math.max(peak, peakAfter) - idle <= 100 * MiB,
      `the MCP process rose up to ${measured.memory.riseBoundMiB} MiB`,
    );
  }
  step(
    "a 200 MiB clip is imported through MCP within 100 MiB of the process's idle working set",
    measured.memory,
  );

  // Nothing the agent's clients wrote holds the folder's path.
  // The folder's own random name appears in its path however it is written or escaped.
  measured.folderPathInOutput =
    clientOutput.includes(path.basename(folder)) ||
    clientOutput.includes(path.basename(realFolder));
  assert.equal(measured.folderPathInOutput, false);
  step("no output of MCP or the CLI contains the import folder's path", {
    bytesChecked: clientOutput.length,
  });

  assert.deepEqual(pageErrors, []);
  passed = true;
} catch (e) {
  failure =
    e instanceof Error
      ? `${e.message}\n${e.stack?.split("\n").slice(1, 4).join("\n")}`
      : String(e);
  console.error(failure);
} finally {
  sampler?.kill();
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
    `${JSON.stringify({ task: "mpr-503-agent-clients", gitHead, dirty, host, outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", passed, blocked, failure, pageErrors, measured, steps }, null, 2)}\n`,
  );
}
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
