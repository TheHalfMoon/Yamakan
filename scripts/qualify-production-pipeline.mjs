/**
 * MPR-301: the production pipeline, end to end, with the real service, real media, a real export,
 * real Edge for the person and real agent tokens. The agent journey the founder asked for, in one
 * run: an agent is given the work and inspects the project; a propose-only agent proposes the
 * edit and is refused every way around review (REST, MCP, approval, export); a person reviews and
 * authorises it on the page's session; it is applied; the cut is previewed, rendered and
 * exported; the export's provenance is verified, and names the proposal and who settled it. The
 * nine Director stages are walked beside it: the agent advances each, the person approves four,
 * the agent's approval is refused, and a script changed after approval turns that approval stale.
 *
 * Usage: node scripts/qualify-production-pipeline.mjs [receipt.json]
 */
import { chromium } from "playwright-core";
import { execFileSync, fork, spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { writeLaunchLink } from "../core/launch.ts";
import { mediaTools } from "../core/process/workers.ts";
import { readHost } from "./qualify-host.mjs";
import { canonicalJson } from "../core/hash/canonical.ts";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ?? at("docs/evidence/qualification/production-pipeline.json");
const root = mkdtempSync(path.join(tmpdir(), "yamakan-production-"));
const workspace = path.join(root, "workspace");
const port = 24421;
const url = `http://127.0.0.1:${port}`;
const SECOND = 705_600_000;
const steps = [];
const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
const sha = (b) => createHash("sha256").update(b).digest("hex");
let service;
let browser;
let mcp;
let passed = false;
let blocked = null;
let failure = null;
const pageErrors = [];
const timing = {};

const ffmpeg = (...args) =>
  execFileSync(
    mediaTools().ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-y", ...args],
    { windowsHide: true },
  );
const asToken = async (token, operation, parameters) => {
  const res = await fetch(`${url}/api/v1/call`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ apiVersion: 1, operation, parameters }),
  });
  const body = await res.json();
  return body.error
    ? { refused: { code: body.error.code, message: body.error.message } }
    : { result: body.result };
};
const must = async (token, operation, parameters) => {
  const r = await asToken(token, operation, parameters);
  if (r.refused)
    throw new Error(`${operation}: ${r.refused.code} ${r.refused.message}`);
  return r.result;
};
const upload = async (token, projectId, file, name, type) => {
  const res = await fetch(`${url}/api/v1/projects/${projectId}/assets`, {
    method: "POST",
    headers: {
      "Content-Type": type,
      "X-Asset-Name": name,
      Authorization: `Bearer ${token}`,
    },
    body: readFileSync(file),
  });
  const body = await res.json();
  const asset = body.result?.asset ?? body.asset ?? body.result ?? body;
  assert.ok(asset?.id, JSON.stringify(body).slice(0, 300));
  return asset;
};
function startMcp(token) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("YAMAKAN_")),
  );
  const child = spawn(process.execPath, [at("mcp/main.ts")], {
    env: {
      ...env,
      YAMAKAN_URL: url,
      YAMAKAN_WORKSPACE: workspace,
      YAMAKAN_AGENT_TOKEN: token,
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
    new Promise((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(
        () => reject(new Error(`MCP ${method} did not answer`)),
        30_000,
      );
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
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
      if (reply.error) return { protocolError: reply.error };
      const value = JSON.parse(reply.result.content[0].text);
      return reply.result.isError ? { refused: value } : { result: value };
    },
  };
}

try {
  try {
    mediaTools();
  } catch (e) {
    blocked = "FFmpeg is not available on this host.";
    throw e;
  }
  execFileSync("npm", ["run", "build"], {
    stdio: "inherit",
    windowsHide: true,
    shell: true,
  });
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
  service.stderr.on("data", (c) => (stderr += String(c)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Startup timeout: ${stderr.slice(-400)}`)),
      30_000,
    );
    service.stdout.on("data", (c) => {
      if (String(c).includes("Yamakan is running")) {
        clearTimeout(timer);
        resolve();
      }
    });
    service.once("exit", (code) =>
      reject(new Error(`Service exited ${code}: ${stderr.slice(-400)}`)),
    );
  });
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
  const page = await browser.newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(
    readFileSync(path.join(workspace, "launch"), "utf8").split("\n")[0].trim(),
  );
  await page.waitForFunction(() => location.hash === "");
  // The person, on the page's own session.
  const asPerson = (operation, parameters) =>
    page.evaluate(
      async ([operation, parameters]) => {
        const stored = JSON.parse(
          sessionStorage.getItem("yamakan.session") ?? "null",
        );
        const headers = { "Content-Type": "application/json" };
        if (stored?.session) headers["X-Yamakan-Session"] = stored.session;
        const res = await fetch("/api/v1/call", {
          method: "POST",
          headers,
          body: JSON.stringify({ apiVersion: 1, operation, parameters }),
        });
        const body = await res.json();
        return body.error
          ? { refused: { code: body.error.code, message: body.error.message } }
          : { result: body.result };
      },
      [operation, parameters],
    );
  const person = async (operation, parameters) => {
    const r = await asPerson(operation, parameters);
    if (r.refused)
      throw new Error(`${operation}: ${r.refused.code} ${r.refused.message}`);
    return r.result;
  };

  // The person gives two agents their tokens: one that acts, one that may only propose.
  const producerMade = await person("yamakan.agent.create", {
    label: "Producer",
    scopes: ["project:read", "project:write", "render:execute", "job:read"],
  });
  const producer = producerMade.token;
  const principalOf = (made) =>
    made.agentId.startsWith("agent:") ? made.agentId : `agent:${made.agentId}`;
  const editorMade = await person("yamakan.agent.create", {
    label: "Editor (proposes only)",
    scopes: ["project:read", "project:write", "render:execute", "job:read"],
    mode: "proposeOnly",
  });
  const editor = editorMade.token;
  step(
    "the person gives a producing agent and a propose-only editing agent their tokens",
    {
      editorMode: editorMade.mode,
      producerPrincipal: principalOf(producerMade),
      editorPrincipal: principalOf(editorMade),
    },
  );

  // Real media, made here.
  const clips = ["0x3060a0", "0xa04030", "0x30a060"].map((colour, i) => {
    const file = path.join(root, `shot-${i}.mp4`);
    ffmpeg(
      "-f",
      "lavfi",
      "-i",
      `color=c=${colour}:s=320x180:r=30:d=2`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      file,
    );
    return file;
  });
  const tone = path.join(root, "tone.wav");
  ffmpeg("-f", "lavfi", "-i", "sine=frequency=330:duration=6", tone);

  // The agent is given the work: a project, its media and its story.
  const project = await must(producer, "yamakan.project.create", {
    name: "Short film",
  });
  const projectId = project.id;
  const takes = [];
  for (const [i, file] of clips.entries())
    takes.push(
      await upload(producer, projectId, file, `shot-${i}.mp4`, "video/mp4"),
    );
  const sound = await upload(
    producer,
    projectId,
    tone,
    "tone.wav",
    "audio/wav",
  );
  const storyId = randomUUID();
  const sceneId = randomUUID();
  const shotIds = takes.map(() => randomUUID());
  const takeIds = takes.map(() => randomUUID());
  const story = (sceneText) => ({
    format: "yamakan.story",
    formatVersion: 2,
    title: "Short film",
    brief: {
      logline: "Three colours, one after another.",
      audience: "Qualification",
      tone: "Calm",
    },
    scenes: [
      {
        id: sceneId,
        name: "Colours",
        sceneText,
        shots: takes.map((asset, i) => ({
          id: shotIds[i],
          name: `Colour ${i + 1}`,
          durationTicks: 2 * SECOND,
          notes: "",
          referencePacks: [],
          takes: [{ id: takeIds[i], assetId: asset.id, sourceStartTicks: 0 }],
          selectedTakeId: takeIds[i],
          intent: {
            framing: "wide",
            action: `Colour ${i + 1} fills the frame.`,
          },
        })),
      },
    ],
  });
  const head = async () =>
    must(producer, "yamakan.project.open", { projectId });
  const storyHash = () =>
    asToken(producer, "yamakan.document.get", {
      projectId,
      documentId: storyId,
    }).then((r) => r.result?.contentHash ?? null);
  await must(producer, "yamakan.story.save", {
    projectId,
    expectedRevision: (await head()).revision,
    documentId: storyId,
    expectedContentHash: null,
    story: story("Blue, then red, then green."),
  });
  // The agent inspects what it was given.
  const inspected = await head();
  assert.equal(inspected.assets.length, 4);
  step("the agent is given the work and inspects the project", {
    projectId,
    assets: inspected.assets.length,
    revision: inspected.revision,
  });

  // The production run: the agent advances, the person approves.
  const run = await must(producer, "yamakan.director.start", {
    projectId,
    pipelineName: "production",
  });
  let version = run.version;
  const output = (stage) =>
    must(producer, "yamakan.director.stageOutput", { runId: run.id, stage });
  const hashes = {};
  const refusals = {};
  const advance = async (stage, status) => {
    const out = await output(stage);
    assert.equal(out.ready, true, `${stage}: ${JSON.stringify(out.problems)}`);
    hashes[stage] = out.outputHash;
    version = (
      await must(producer, "yamakan.director.advance", {
        runId: run.id,
        stage,
        status,
        outputHash: out.outputHash,
      })
    ).version;
    return out.outputHash;
  };
  const approve = async (stage) => {
    const r = await person("yamakan.director.approve", {
      runId: run.id,
      stage,
      outputHash: hashes[stage],
      ttlMs: 3_600_000,
      expectedVersion: version,
    });
    version = r.version;
  };
  await advance("brief", "completed");
  await advance("script", "awaiting_human");
  refusals.agentApproval = (
    await asToken(producer, "yamakan.director.approve", {
      runId: run.id,
      stage: "script",
      outputHash: hashes.script,
      ttlMs: 3_600_000,
      expectedVersion: version,
    })
  ).refused;
  assert.equal(refusals.agentApproval?.code, "SCOPE_DENIED");
  refusals.agentSelfComplete = (
    await asToken(producer, "yamakan.director.advance", {
      runId: run.id,
      stage: "script",
      status: "completed",
      outputHash: hashes.script,
    })
  ).refused;
  assert.equal(refusals.agentSelfComplete?.code, "VALIDATION");
  await approve("script");
  for (const stage of ["storyboard", "shot_list"]) {
    await advance(stage, "awaiting_human");
    await approve(stage);
  }
  await advance("model_selection", "completed");
  await advance("generation", "completed");
  step(
    "brief to generation: the agent advances, the person approves script, storyboard and shot list, the agent's own approval is refused",
    {
      refusals: {
        approval: refusals.agentApproval,
        selfComplete: refusals.agentSelfComplete,
      },
    },
  );

  // The edit is proposed by the propose-only agent, which is refused every way around review.
  const now = await must(editor, "yamakan.project.open", { projectId });
  const video = now.tracks.find((t) => t.kind === "video").id;
  const audio = now.tracks.find((t) => t.kind === "audio").id;
  const operations = [
    ...takes.map((asset, i) => ({
      type: "clip.add",
      clipId: randomUUID(),
      trackId: video,
      assetId: asset.id,
      title: null,
      startTicks: 2 * i * SECOND,
      durationTicks: 2 * SECOND,
      sourceStartTicks: 0,
    })),
    {
      type: "clip.add",
      clipId: randomUUID(),
      trackId: audio,
      assetId: sound.id,
      title: null,
      startTicks: 0,
      durationTicks: 6 * SECOND,
      sourceStartTicks: 0,
    },
  ];
  const proposalId = randomUUID();
  const filed = await must(editor, "yamakan.proposal.create", {
    projectId,
    expectedRevision: now.revision,
    proposalId,
    note: "Assemble the three shots and the sound.",
    operations,
  });
  const direct = (
    await asToken(editor, "yamakan.project.applyBatch", {
      projectId,
      expectedRevision: filed.revision,
      operations,
    })
  ).refused;
  const ownApply = (
    await asToken(editor, "yamakan.proposal.apply", {
      projectId,
      expectedRevision: filed.revision,
      proposalId,
      proposalHash: filed.proposalHash,
    })
  ).refused;
  const exportTry = (
    await asToken(editor, "yamakan.export.video", {
      projectId,
      idempotencyKey: "editor",
    })
  ).refused;
  const approveTry = (
    await asToken(editor, "yamakan.director.approve", {
      runId: run.id,
      stage: "sound",
      outputHash: hashes.generation,
      ttlMs: 1000,
      expectedVersion: version,
    })
  ).refused;
  mcp = startMcp(editor);
  await mcp.raw("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qualify", version: "1" },
  });
  const tools =
    (await mcp.raw("tools/list", {})).result?.tools?.map((t) => t.name) ?? [];
  // The same MCP connection works: it lists the filing tool and reads the project.
  assert.ok(tools.includes("yamakan_proposal_create"), JSON.stringify(tools));
  const readViaMcp = await mcp.call("yamakan.project.open", { projectId });
  assert.equal(readViaMcp.result?.id, projectId, JSON.stringify(readViaMcp));
  const viaMcp = await mcp.call("yamakan.project.applyBatch", {
    projectId,
    expectedRevision: filed.revision,
    operations,
  });
  const applyViaMcp = await mcp.call("yamakan.proposal.apply", {
    projectId,
    expectedRevision: filed.revision,
    proposalId,
    proposalHash: filed.proposalHash,
  });
  for (const r of [direct, ownApply, exportTry])
    assert.equal(r?.code, "SCOPE_DENIED", JSON.stringify(r));
  assert.equal(approveTry?.code, "SCOPE_DENIED");
  for (const r of [viaMcp, applyViaMcp])
    assert.equal(r.refused?.code, "SCOPE_DENIED", JSON.stringify(r));
  assert.ok(
    !tools.includes("yamakan_project_applyBatch"),
    "MCP does not offer the direct edit",
  );
  assert.equal(
    (await head()).revision,
    filed.revision,
    "nothing changed but the filing",
  );
  step(
    "a propose-only agent files the edit; REST, MCP, its own apply, an export and an approval are all refused",
    {
      proposalHash: filed.proposalHash,
      refusals: {
        restApplyBatch: direct,
        restOwnApply: ownApply,
        restExport: exportTry,
        restApprove: approveTry,
        mcpApplyBatch: viaMcp.refused,
        mcpOwnApply: applyViaMcp.refused,
      },
      mcpOffersApplyBatch: tools.includes("yamakan_project_applyBatch"),
      cli: "The CLI runs only as this workspace's own local client, with its token file; it takes no agent token.",
    },
  );

  // The person reviews it and authorises it: read, then applied as one revision.
  const read = await person("yamakan.proposal.read", { projectId, proposalId });
  assert.equal(read.current, true);
  assert.equal(read.description?.totals.clipsAdded, 4);
  const applied = await person("yamakan.proposal.apply", {
    projectId,
    expectedRevision: (await head()).revision,
    proposalId,
    proposalHash: filed.proposalHash,
  });
  assert.equal(applied.revision, filed.revision + 1);
  await advance("editing", "completed");
  step(
    "the person reviews the proposal and applies it as one revision; the agent records the edit",
    {
      authorLabel: read.authorLabel ?? null,
      revision: applied.revision,
    },
  );

  // Preview: a frame of the cut, rendered by the export's own plan.
  const frame = await fetch(
    `${url}/api/v1/projects/${projectId}/preview?revision=${applied.revision}&kind=frame&start=45`,
    {
      headers: { Authorization: `Bearer ${producer}` },
    },
  );
  assert.equal(frame.status, 200);
  const png = Buffer.from(await frame.arrayBuffer());
  assert.equal(png.subarray(1, 4).toString("ascii"), "PNG");
  step("a frame of the cut is previewed", {
    bytes: png.length,
    planHash: frame.headers.get("x-plan-hash"),
  });

  // The final cut, approved by the person.
  await advance("sound", "awaiting_human");
  await approve("sound");

  // Rendered and exported, at the agent's request; the export stage takes its manifest.
  const job = await must(producer, "yamakan.export.video", {
    projectId,
    idempotencyKey: "cut",
  });
  let status = job;
  for (
    let i = 0;
    i < 1500 && !["COMPLETED", "FAILED", "CANCELLED"].includes(status.state);
    i++
  ) {
    await new Promise((r) => setTimeout(r, 200));
    status = await must(producer, "yamakan.job.status", { jobId: job.id });
  }
  assert.equal(status.state, "COMPLETED", status.error ?? "");
  const exportOut = await output("export");
  assert.equal(exportOut.ready, true, JSON.stringify(exportOut.problems));
  hashes.export = exportOut.outputHash;
  version = (
    await must(producer, "yamakan.director.advance", {
      runId: run.id,
      stage: "export",
      status: "completed",
      outputHash: exportOut.outputHash,
    })
  ).version;
  const flow = await must(producer, "yamakan.director.next", { runId: run.id });
  step(
    "the approved cut is rendered and exported, and the export stage completes with its manifest",
    {
      jobId: job.id,
      manifestSha256: status.manifestSha256,
      next: flow,
      stageHashes: { ...hashes },
    },
  );

  // Provenance: verified, and it names the proposal and who settled it.
  const verified = await must(producer, "yamakan.export.verify", {
    jobId: job.id,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified.checks));
  const { manifest } = await must(producer, "yamakan.export.manifest", {
    jobId: job.id,
  });
  assert.equal(manifest.manifestHash, hashes.export);
  const p = manifest.history.proposals.find((x) => x.documentId === proposalId);
  assert.equal(p?.outcome, "applied");
  assert.equal(p?.settledBy, "browser-ui");
  assert.equal(p?.filedBy, principalOf(editorMade));
  const artifact = await fetch(`${url}/api/v1/jobs/${job.id}/artifact`, {
    headers: { Authorization: `Bearer ${producer}` },
  });
  assert.equal(
    sha(Buffer.from(await artifact.arrayBuffer())),
    manifest.subject.sha256,
  );
  step(
    "the export's provenance verifies, and names the proposal, the agent that filed it and the person who applied it",
    {
      checks: verified.checks.map((c) => [c.check, c.ok]),
      proposal: p,
    },
  );

  // A script changed after its approval turns that approval stale.
  await must(producer, "yamakan.story.save", {
    projectId,
    expectedRevision: (await head()).revision,
    documentId: storyId,
    expectedContentHash: await storyHash(),
    story: story("Blue, then red, then green, then black."),
  });
  const after = await must(producer, "yamakan.director.stageOutput", {
    runId: run.id,
    stage: "script",
  });
  const nextAfter = await must(producer, "yamakan.director.next", {
    runId: run.id,
  });
  const stale = (
    await asToken(producer, "yamakan.director.advance", {
      runId: run.id,
      stage: "editing",
      status: "completed",
      outputHash: (await output("editing")).outputHash,
    })
  ).refused;
  assert.notEqual(after.outputHash, hashes.script);
  assert.equal(nextAfter?.stage, "script", JSON.stringify(nextAfter));
  // The run, read as an agent reads it: the script's stage failed, its approval gone.
  const runAfter = await must(producer, "yamakan.director.run", {
    runId: run.id,
  });
  const scriptAfter = runAfter.stages.find((s) => s.stage === "script");
  assert.equal(scriptAfter?.status, "failed", JSON.stringify(scriptAfter));
  assert.equal(scriptAfter?.humanApproved, false);
  assert.match(stale?.message ?? "", /PREREQUISITE VIOLATION/);
  step(
    "a script changed after approval turns its approval stale; a later stage is refused",
    {
      approvedScript: hashes.script,
      scriptNow: after.outputHash,
      next: nextAfter,
      scriptStage: scriptAfter,
      refusal: stale,
    },
  );

  // What a run read costs (target 50 ms), read repeatedly through the service.
  const times = [];
  for (let i = 0; i < 21; i++) {
    const t0 = performance.now();
    await must(producer, "yamakan.director.next", { runId: run.id });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const ms = (x) => Math.round(x * 10) / 10;
  timing.smallRunReadMedianMs = ms(times[10]);
  timing.smallRunReadMaxMs = ms(times[20]);

  // The card's scale: a story at its limits (200 shots in two scenes of 100, its text near the
  // 96 KiB text limit) with every shot's take ready, a 200-clip timeline of that media, and a run
  // whose section stages are all advanced and approved, so each read recomputes every section.
  const big = await must(producer, "yamakan.project.create", {
    name: "At the limits",
  });
  const bigMedia = await upload(
    producer,
    big.id,
    clips[0],
    "limits.mp4",
    "video/mp4",
  );
  const bigTrack = randomUUID();
  const setup = [
    { type: "track.add", trackId: bigTrack, name: "Main", kind: "video" },
  ];
  for (let i = 0; i < 200; i++)
    setup.push({
      type: "clip.add",
      clipId: randomUUID(),
      trackId: bigTrack,
      assetId: bigMedia.id,
      title: null,
      startTicks: i * SECOND,
      durationTicks: SECOND,
      sourceStartTicks: 0,
    });
  let bigRevision = (
    await must(producer, "yamakan.project.open", { projectId: big.id })
  ).revision;
  for (let i = 0; i < setup.length; i += 64)
    bigRevision = (
      await must(producer, "yamakan.project.applyBatch", {
        projectId: big.id,
        expectedRevision: bigRevision,
        operations: setup.slice(i, i + 64),
      })
    ).revision;
  // About 87 KB of text, under the 96 KiB limit: two scene scripts near their 4,000-character cap and
  // 200 shot actions of about 416 bytes.
  const words = (n, seed) =>
    Array.from({ length: n }, (_, k) => `word${(seed + k) % 997}`).join(" ");
  const bigScenes = [0, 1].map((n) => ({
    id: randomUUID(),
    name: `Scene ${n + 1}`,
    sceneText: words(480, n * 480),
    shots: Array.from({ length: 100 }, (_, i) => {
      const take = randomUUID();
      return {
        id: randomUUID(),
        name: `Shot ${n * 100 + i + 1}`,
        durationTicks: SECOND,
        notes: "",
        referencePacks: [],
        takes: [{ id: take, assetId: bigMedia.id, sourceStartTicks: 0 }],
        selectedTakeId: take,
        intent: { framing: "wide", action: words(52, n * 100 + i) },
      };
    }),
  }));
  const bigStory = {
    format: "yamakan.story",
    formatVersion: 2,
    title: "At the limits",
    brief: {
      logline: "Two hundred shots.",
      audience: "Qualification",
      tone: "Even",
    },
    scenes: bigScenes,
  };
  const storyTextBytes = Buffer.byteLength(
    [
      bigStory.brief.logline,
      bigStory.brief.audience,
      bigStory.brief.tone,
      ...bigScenes.flatMap((sc) => [
        sc.sceneText,
        ...sc.shots.map((sh) => sh.intent.framing + sh.intent.action),
      ]),
    ].join(""),
  );
  const bigStoryId = randomUUID();
  await must(producer, "yamakan.story.save", {
    projectId: big.id,
    expectedRevision: bigRevision,
    documentId: bigStoryId,
    expectedContentHash: null,
    story: bigStory,
  });
  const bigRun = await must(producer, "yamakan.director.start", {
    projectId: big.id,
    pipelineName: "production",
  });
  let bigVersion = bigRun.version;
  const bigHashes = {};
  const bigAdvance = async (stage, status) => {
    const out = await must(producer, "yamakan.director.stageOutput", {
      runId: bigRun.id,
      stage,
    });
    assert.equal(out.ready, true, `${stage}: ${JSON.stringify(out.problems)}`);
    bigHashes[stage] = out.outputHash;
    bigVersion = (
      await must(producer, "yamakan.director.advance", {
        runId: bigRun.id,
        stage,
        status,
        outputHash: out.outputHash,
      })
    ).version;
    if (status === "awaiting_human")
      bigVersion = (
        await person("yamakan.director.approve", {
          runId: bigRun.id,
          stage,
          outputHash: out.outputHash,
          ttlMs: 3_600_000,
          expectedVersion: bigVersion,
        })
      ).version;
  };
  // The route plan for 200 shots, timed before its stage is advanced.
  const planTimes = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    await must(producer, "yamakan.director.stageOutput", {
      runId: bigRun.id,
      stage: "model_selection",
    });
    planTimes.push(performance.now() - t0);
  }
  planTimes.sort((a, b) => a - b);
  await bigAdvance("brief", "completed");
  await bigAdvance("script", "awaiting_human");
  await bigAdvance("storyboard", "awaiting_human");
  await bigAdvance("shot_list", "awaiting_human");
  await bigAdvance("model_selection", "completed");
  await bigAdvance("generation", "completed");
  await bigAdvance("editing", "completed");
  await bigAdvance("sound", "awaiting_human");
  // Every section stage has its attempt: each read recomputes all seven sections from the head.
  const bigNext = await must(producer, "yamakan.director.next", {
    runId: bigRun.id,
  });
  assert.equal(bigNext?.stage, "export", JSON.stringify(bigNext));
  const bigTimes = [];
  for (let i = 0; i < 21; i++) {
    const t0 = performance.now();
    await must(producer, "yamakan.director.next", { runId: bigRun.id });
    bigTimes.push(performance.now() - t0);
  }
  bigTimes.sort((a, b) => a - b);
  timing.scale =
    "a story at its limits (2 scenes, 200 shots, each with a ready take) and a 200-clip timeline of that media; brief to sound advanced and approved, so a read recomputes all seven sections";
  timing.storyTextBytes = storyTextBytes;
  // The stored story, as its size limit measures it: the canonical bytes of the document.
  const storedStory = await must(producer, "yamakan.document.get", {
    projectId: big.id,
    documentId: bigStoryId,
  });
  timing.storyDocumentBytes = Buffer.byteLength(
    canonicalJson(storedStory.content),
  );
  timing.storyDocumentLimitBytes = 256 * 1024;
  timing.storyTextLimitBytes = 96 * 1024;
  timing.runReadMedianMs = ms(bigTimes[10]);
  timing.runReadMaxMs = ms(bigTimes[20]);
  timing.runReadTargetMs = 50;
  timing.routePlanMedianMs = ms(planTimes[2]);
  timing.routePlanMaxMs = ms(planTimes[4]);
  timing.routePlanTargetMs = 250;
  timing.stageHashesAtScale = bigHashes;
  step(
    "a run read and a route plan, timed at the story limits with a 200-clip timeline",
    timing,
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
  mcp?.child.kill();
  await browser?.close().catch(() => {});
  if (service && service.exitCode === null) {
    const gone = new Promise((r) => service.once("exit", r));
    service.kill();
    await gone;
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left in the temporary folder.
  }
  mkdirSync(path.dirname(receiptOut), { recursive: true });
  writeFileSync(
    receiptOut,
    `${JSON.stringify({ task: "MPR-301", gitHead, dirty, host, outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", passed, blocked, failure, pageErrors, steps }, null, 2)}\n`,
  );
}
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
