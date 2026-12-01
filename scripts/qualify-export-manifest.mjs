/**
 * MPR-701: an export's provenance manifest with the real service, real FFmpeg and real exports.
 * A video and a still are imported, two clips and a title placed; it exports once and as a
 * two-variant batch, downloads each MP4 through the artifact route, reads each manifest over REST
 * and over MCP, recomputes every hash itself, reads the report in English and Arabic, verifies each
 * export against the workspace, then changes the video, the manifest and a media file in turn and
 * sees each found; last, it kills the service during an export and checks the restarted one.
 * No browser, no model, no network beyond 127.0.0.1.
 *
 * Usage: node scripts/qualify-export-manifest.mjs [receipt.json]
 */
import { execFileSync, fork, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mediaTools } from "../core/process/workers.ts";
import {
  REPORT_CLOSING,
  manifestHashOf,
  manifestText,
  verifyExportFiles,
  verifyExportManifest,
} from "../core/export-manifest.ts";
import { readHost } from "./qualify-host.mjs";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ?? at("docs/evidence/qualification/export-manifest.json");
const root = mkdtempSync(path.join(tmpdir(), "yamakan-export-manifest-"));
const workspace = path.join(root, "workspace");
const port = 24411;
const base = `http://127.0.0.1:${port}`;
const SECOND = 705_600_000;
const checks = [];
const check = (name, status, detail = {}) => {
  checks.push({ name, status, ...detail });
  console.log(`${status === "PASS" ? "ok" : status} - ${name}`);
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
let service = null;
let mcp = null;
let failure = null;
let blocked = null;
let tools = null;

async function startService() {
  const child = fork(at("server/main.ts"), [], {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: workspace,
      YAMAKAN_PORT: String(port),
    },
    silent: true,
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += String(c)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Startup timeout: ${stderr.slice(-400)}`)),
      30_000,
    );
    child.stdout.on("data", (c) => {
      if (!String(c).includes("Yamakan is running")) return;
      clearTimeout(timer);
      resolve();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Service exited ${code}: ${stderr.slice(-400)}`));
    });
  });
  return child;
}
const stopped = (child) =>
  child.exitCode !== null
    ? Promise.resolve()
    : new Promise((r) => child.once("exit", r));
const token = () => readFileSync(path.join(workspace, "token"), "utf8").trim();
async function call(operation, parameters) {
  const res = await fetch(`${base}/api/v1/call`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token()}`,
    },
    body: JSON.stringify({ apiVersion: 1, operation, parameters }),
  });
  const body = await res.json();
  return body.error ? { refused: body.error } : { result: body.result };
}
async function must(operation, parameters) {
  const r = await call(operation, parameters);
  if (r.refused)
    throw new Error(`${operation}: ${r.refused.code} ${r.refused.message}`);
  return r.result;
}
async function upload(projectId, file, name, type) {
  const res = await fetch(`${base}/api/v1/projects/${projectId}/assets`, {
    method: "POST",
    headers: {
      "Content-Type": type,
      "X-Asset-Name": name,
      Authorization: `Bearer ${token()}`,
    },
    body: readFileSync(file),
  });
  const body = await res.json();
  const asset = body.result?.asset ?? body.asset ?? body.result ?? body;
  assert.ok(asset?.id, JSON.stringify(body).slice(0, 300));
  return asset;
}
async function settled(jobId, ms = 180_000) {
  for (let t = 0; t < ms; t += 200) {
    const job = await must("yamakan.job.status", { jobId });
    if (["COMPLETED", "FAILED", "CANCELLED"].includes(job.state)) return job;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`job ${jobId} did not settle`);
}
async function artifact(jobId) {
  const res = await fetch(`${base}/api/v1/jobs/${jobId}/artifact`, {
    headers: { Authorization: `Bearer ${token()}` },
  });
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}
function startMcp() {
  const child = spawn(process.execPath, [at("mcp/main.ts")], {
    // As the local client with the workspace's own token: an agent token this shell holds is not used.
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) => !k.startsWith("YAMAKAN_AGENT_TOKEN"),
        ),
      ),
      YAMAKAN_URL: base,
      YAMAKAN_WORKSPACE: workspace,
      YAMAKAN_MCP_LOCAL_CLIENT: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let next = 1;
  const raw = (method, params) =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  return {
    child,
    raw,
    call: async (op, args) => {
      const reply = await raw("tools/call", {
        name: op.replaceAll(".", "_"),
        arguments: args,
      });
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      return {
        isError: reply.result.isError === true,
        value: JSON.parse(reply.result.content[0].text),
      };
    },
  };
}
const ffmpeg = (...args) =>
  execFileSync(
    mediaTools().ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-y", ...args],
    { windowsHide: true },
  );
const projectFile = (projectId, ...parts) =>
  path.join(workspace, "projects", projectId, ...parts);

// One export of a project, checked from outside: its bytes, its manifest over REST and MCP, its
// hashes recomputed here, its report in both languages, and the workspace's verification of it.
async function checkExport(label, jobId, expected) {
  const job = await settled(jobId);
  assert.equal(job.state, "COMPLETED", job.error ?? "");
  const video = await artifact(jobId);
  const viaRest = await must("yamakan.export.manifest", { jobId });
  const viaMcp = await mcp.call("yamakan.export.manifest", { jobId });
  assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp.value));
  assert.deepEqual(
    viaMcp.value,
    viaRest,
    "REST and MCP give the same manifest",
  );
  const m = viaRest.manifest;
  // Every hash, recomputed here from the bytes.
  assert.equal(
    sha(Buffer.from(manifestText(m), "utf8")),
    viaRest.sha256,
    "the stored bytes are the manifest's text",
  );
  assert.equal(
    job.manifestSha256,
    viaRest.sha256,
    "the job states the manifest's hash",
  );
  assert.equal(manifestHashOf(m), m.manifestHash, "the manifest's own hash");
  assert.equal(
    m.subject.sha256,
    sha(video),
    "the manifest names the video the route serves",
  );
  assert.equal(m.subject.bytes, video.length);
  const onDisk = readFileSync(
    projectFile(
      expected.projectId,
      "exports",
      jobId,
      `manifest-${m.subject.attempt}.json`,
    ),
  );
  assert.equal(sha(onDisk), viaRest.sha256);
  verifyExportManifest(onDisk.toString("utf8"));
  const files = verifyExportFiles({
    manifestText: onDisk.toString("utf8"),
    videoSha256: sha(video),
    videoBytes: video.length,
  });
  assert.equal(files.ok, true, JSON.stringify(files.checks));
  assert.equal(m.subject.width, expected.width);
  assert.equal(m.subject.height, expected.height);
  assert.equal(m.project.revision, expected.revision);
  assert.deepEqual(m.clips.map((c) => c.origin).sort(), expected.origins);
  assert.equal(m.media.length, expected.media);
  // Nothing the project's person typed or named, and no path.
  for (const forbidden of [
    "Holiday",
    "still.png",
    "clip.mp4",
    workspace,
    "Users\\",
    "/home/",
    "http",
  ])
    assert.ok(
      !onDisk.toString("utf8").includes(forbidden),
      `the manifest holds ${forbidden}`,
    );
  const reports = {};
  for (const language of ["en", "ar"]) {
    const rest = await must("yamakan.export.provenanceReport", {
      jobId,
      language,
    });
    const viaMcpReport = await mcp.call("yamakan.export.provenanceReport", {
      jobId,
      language,
    });
    assert.deepEqual(viaMcpReport.value, rest);
    assert.ok(rest.text.endsWith(REPORT_CLOSING[language]));
    assert.ok(rest.text.length <= 65536);
    reports[language] = {
      sections: rest.report.sections.length,
      characters: rest.text.length,
    };
  }
  assert.match(
    (await must("yamakan.export.provenanceReport", { jobId, language: "ar" }))
      .text,
    /تقرير المصدر/,
  );
  const refused = await call("yamakan.export.provenanceReport", {
    jobId,
    prompts: "text",
  });
  assert.equal(refused.refused?.code, "VALIDATION");
  const verified = await must("yamakan.export.verify", { jobId });
  assert.equal(verified.ok, true, JSON.stringify(verified.checks));
  tools ??= m.tools;
  check(
    `${label}: manifest written, bound to the video, read over REST and MCP, verified`,
    "PASS",
    {
      jobId,
      attempt: m.subject.attempt,
      videoSha256: m.subject.sha256,
      videoBytes: m.subject.bytes,
      manifestSha256: viaRest.sha256,
      manifestBytes: onDisk.length,
      manifestHash: m.manifestHash,
      size: `${m.subject.width}x${m.subject.height}`,
      clips: m.clips.length,
      media: m.media.map((x) => ({ origin: x.origin, kind: x.kind })),
      notRecorded: m.notRecorded.map((n) => `${n.subject}.${n.field}`),
      reports,
      verifyChecks: verified.checks.map((c) => c.check),
      promptTextRefusal: refused.refused.code,
    },
  );
  return {
    m,
    video,
    manifestFile: projectFile(
      expected.projectId,
      "exports",
      jobId,
      `manifest-${m.subject.attempt}.json`,
    ),
  };
}

try {
  try {
    mediaTools();
  } catch (e) {
    blocked = `FFmpeg is not available here: ${e instanceof Error ? e.message : e}`;
    throw e;
  }
  service = await startService();
  mcp = startMcp();
  const init = await mcp.raw("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qualify", version: "1" },
  });
  assert.ok(init.result, JSON.stringify(init.error));

  // The fixtures, made here: a two-second video with sound, and a still.
  const clipFile = path.join(root, "clip.mp4");
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=30:d=2",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:duration=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    clipFile,
  );
  const stillFile = path.join(root, "still.png");
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "color=c=0x3060a0:s=320x180:d=1",
    "-frames:v",
    "1",
    stillFile,
  );

  const created = await must("yamakan.project.create", {
    name: "Holiday provenance",
  });
  const projectId = created.id;
  const video = await upload(projectId, clipFile, "clip.mp4", "video/mp4");
  const still = await upload(projectId, stillFile, "still.png", "image/png");
  const head = await must("yamakan.project.open", { projectId });
  const track = head.tracks.find((t) => t.kind === "video");
  const placed = await must("yamakan.project.applyBatch", {
    projectId,
    expectedRevision: head.revision,
    operations: [
      {
        type: "clip.add",
        clipId: randomUUID(),
        trackId: track.id,
        assetId: video.id,
        title: null,
        startTicks: 0,
        durationTicks: 2 * SECOND,
        sourceStartTicks: 0,
      },
      {
        type: "clip.add",
        clipId: randomUUID(),
        trackId: track.id,
        assetId: still.id,
        title: null,
        startTicks: 2 * SECOND,
        durationTicks: SECOND,
        sourceStartTicks: 0,
      },
      {
        type: "clip.add",
        clipId: randomUUID(),
        trackId: track.id,
        assetId: null,
        title: "Provenance",
        startTicks: 3 * SECOND,
        durationTicks: SECOND,
        sourceStartTicks: 0,
      },
    ],
  });
  check("a video, a still and a title placed", "PASS", {
    revision: placed.revision,
  });

  const expected = (width, height) => ({
    projectId,
    width,
    height,
    revision: placed.revision,
    origins: ["imported", "imported", "title"],
    media: 2,
  });
  const t0 = performance.now();
  const single = await must("yamakan.export.video", {
    projectId,
    idempotencyKey: "single",
  });
  const one = await checkExport(
    "single export",
    single.id,
    expected(head.width ?? 320, head.height ?? 180),
  );
  const singleMs = Math.round(performance.now() - t0);

  // A two-variant batch: each variant is its own job with its own manifest.
  const batch = await must("yamakan.export.batch", {
    projectId,
    idempotencyKey: "batch",
    variants: [
      { name: "wide", width: 320, height: 180 },
      { name: "square", width: 180, height: 180 },
    ],
  });
  const batchId = batch.batchId ?? batch.id;
  let status = await must("yamakan.export.batchStatus", { projectId, batchId });
  for (
    let i = 0;
    i < 900 && status.state !== "COMPLETED" && status.state !== "FAILED";
    i++
  ) {
    await new Promise((r) => setTimeout(r, 200));
    status = await must("yamakan.export.batchStatus", { projectId, batchId });
  }
  assert.equal(status.state, "COMPLETED", JSON.stringify(status).slice(0, 400));
  for (const output of status.outputs) {
    assert.ok(output.manifestSha256, "each batch output states its manifest");
    await checkExport(
      `batch variant ${output.variant.name}`,
      output.id,
      expected(output.variant.width, output.variant.height),
    );
  }

  // A changed video is found; put back, it verifies again.
  const videoFile = projectFile(
    projectId,
    "exports",
    single.id,
    "render-1.mp4",
  );
  const originalVideo = readFileSync(videoFile);
  const changedVideo = Buffer.from(originalVideo);
  changedVideo[Math.floor(changedVideo.length / 2)] ^= 0x01;
  writeFileSync(videoFile, changedVideo);
  const afterVideo = await must("yamakan.export.verify", { jobId: single.id });
  const independent = verifyExportFiles({
    manifestText: readFileSync(one.manifestFile, "utf8"),
    videoSha256: sha(changedVideo),
    videoBytes: changedVideo.length,
  });
  writeFileSync(videoFile, originalVideo);
  assert.equal(afterVideo.ok, false);
  assert.equal(afterVideo.checks.find((c) => c.check === "video").ok, false);
  assert.equal(independent.ok, false);
  check(
    "one changed byte of the video is found, by the service and from the two files alone",
    "PASS",
    {
      serviceChecks: afterVideo.checks.filter((c) => !c.ok).map((c) => c.check),
      fileChecks: independent.checks.filter((c) => !c.ok).map((c) => c.check),
    },
  );

  // A changed manifest is refused, and verification says so.
  const originalManifest = readFileSync(one.manifestFile);
  writeFileSync(
    one.manifestFile,
    Buffer.from(
      originalManifest
        .toString("utf8")
        .replace('"revision": ', '"revision":  '),
    ),
  );
  const readChanged = await call("yamakan.export.manifest", {
    jobId: single.id,
  });
  const verifyChanged = await must("yamakan.export.verify", {
    jobId: single.id,
  });
  writeFileSync(
    one.manifestFile,
    Buffer.from(
      originalManifest
        .toString("utf8")
        .replace(/"durationFrames": \d+/, '"durationFrames": 1'),
    ),
  );
  const forged = await call("yamakan.export.manifest", { jobId: single.id });
  writeFileSync(one.manifestFile, originalManifest);
  assert.equal(readChanged.refused?.code, "RECOVERY_REQUIRED");
  assert.equal(verifyChanged.ok, false);
  assert.equal(forged.refused?.code, "RECOVERY_REQUIRED");
  check(
    "a manifest changed after it was written is refused, whitespace or a field",
    "PASS",
    {
      whitespace: readChanged.refused.code,
      field: forged.refused.code,
      verify: verifyChanged.checks.filter((c) => !c.ok).map((c) => c.check),
    },
  );

  // A media file replaced in the store under its own name is found.
  const stillObject = projectFile(
    projectId,
    "objects",
    "sha256",
    still.hash.slice(0, 2),
    still.hash,
  );
  assert.ok(existsSync(stillObject), "the still is in the content store");
  const originalStill = readFileSync(stillObject);
  const otherStill = path.join(root, "other.png");
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=320x180:d=1",
    "-frames:v",
    "1",
    otherStill,
  );
  const substitute = readFileSync(otherStill);
  // Same size, so a size check alone would pass.
  const sameSize = Buffer.alloc(originalStill.length);
  substitute.copy(sameSize, 0, 0, Math.min(substitute.length, sameSize.length));
  writeFileSync(stillObject, sameSize);
  const afterSwap = await must("yamakan.export.verify", { jobId: single.id });
  writeFileSync(stillObject, originalStill);
  assert.equal(afterSwap.ok, false);
  assert.equal(
    afterSwap.checks.find((c) => c.check === "mediaFiles").ok,
    false,
  );
  assert.equal(
    (await must("yamakan.export.verify", { jobId: single.id })).ok,
    true,
  );
  check(
    "a media file replaced in the store is found; restored, the export verifies again",
    "PASS",
    {
      failed: afterSwap.checks.filter((c) => !c.ok).map((c) => c.check),
    },
  );

  // A longer export, interrupted by killing the service; the restarted service retries it.
  const longer = await must("yamakan.project.applyBatch", {
    projectId,
    expectedRevision: placed.revision,
    operations: Array.from({ length: 20 }, (_, i) => ({
      type: "clip.add",
      clipId: randomUUID(),
      trackId: track.id,
      assetId: video.id,
      title: null,
      startTicks: (4 + 2 * i) * SECOND,
      durationTicks: 2 * SECOND,
      sourceStartTicks: 0,
    })),
  });
  const killed = await must("yamakan.export.video", {
    projectId,
    idempotencyKey: "killed",
  });
  let running = false;
  for (let i = 0; i < 600 && !running; i++) {
    const s = await must("yamakan.job.status", { jobId: killed.id });
    running = s.state === "RUNNING" && s.progress > 0;
    if (running) break;
    if (s.state === "COMPLETED")
      throw new Error("The export finished before it could be interrupted.");
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(running, "the export started before it was interrupted");
  service.kill("SIGKILL");
  await stopped(service);
  mcp.child.kill();
  const folder = projectFile(projectId, "exports", killed.id);
  const leftBefore = existsSync(folder) ? readdirSync(folder) : [];
  service = await startService();
  mcp = startMcp();
  await mcp.raw("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qualify", version: "1" },
  });
  const afterRestart = existsSync(folder) ? readdirSync(folder) : [];
  assert.ok(
    !afterRestart.some((n) => /^(render|manifest)-1\./.test(n)),
    `nothing of the killed attempt is left: ${afterRestart}`,
  );
  const retried = await checkExport(
    "export retried after the service was killed",
    killed.id,
    {
      ...expected(head.width ?? 320, head.height ?? 180),
      revision: longer.revision,
      origins: [
        ...Array(20).fill("imported"),
        "imported",
        "imported",
        "title",
      ].sort(),
    },
  );
  const names = readdirSync(folder).sort();
  assert.deepEqual(names, [
    `manifest-${retried.m.subject.attempt}.json`,
    `render-${retried.m.subject.attempt}.mp4`,
  ]);
  assert.ok(retried.m.subject.attempt >= 2);
  check(
    "killed during an export: the restart leaves no file of the dead attempt, and the retry writes its own manifest",
    "PASS",
    {
      leftAtKill: leftBefore,
      afterRestart,
      final: names,
    },
  );
  check("timing", "PASS", { singleExportWallMs: singleMs });
} catch (e) {
  failure =
    e instanceof Error
      ? `${e.message}\n${e.stack?.split("\n").slice(1, 4).join("\n")}`
      : String(e);
  console.error(failure);
} finally {
  mcp?.child.kill();
  if (service && service.exitCode === null) {
    service.kill();
    await stopped(service);
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left in the temporary folder.
  }
}
const passed = failure === null && checks.length > 0;
mkdirSync(path.dirname(receiptOut), { recursive: true });
writeFileSync(
  receiptOut,
  `${JSON.stringify(
    {
      task: "MPR-701",
      gitHead,
      dirty,
      host,
      outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL",
      passed,
      blocked,
      failure,
      tools,
      checks,
    },
    null,
    2,
  )}\n`,
);
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
