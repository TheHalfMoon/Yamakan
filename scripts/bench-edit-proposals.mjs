/**
 * MPR-303: filing and applying a proposal at the limits (640 operations on a 200-clip project),
 * timed over HTTP against the real service with nothing else running, many rounds: the first
 * (cold) request apart, then the warm ones' median, p90, p95 and maximum. The edit-proposals
 * qualification times the same work with a browser open beside it; this is the same work without
 * that load, so the two together say what the service costs and what the host adds.
 *
 * Usage: node scripts/bench-edit-proposals.mjs [receipt.json] (ROUNDS, default 31)
 */
import { execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readHost } from "./qualify-host.mjs";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ??
  at("docs/evidence/qualification/edit-proposals-bench.json");
const rounds = Math.max(3, Number(process.env.ROUNDS ?? 31));
const root = mkdtempSync(path.join(tmpdir(), "yamakan-bench-proposals-"));
const workspace = path.join(root, "workspace");
const port = 24479;
const base = `http://127.0.0.1:${port}`;
const SECOND = 705_600_000;
const TARGET_MS = 150;

const service = fork(at("server/main.ts"), [], {
  env: {
    ...process.env,
    YAMAKAN_WORKSPACE: workspace,
    YAMAKAN_PORT: String(port),
  },
  silent: true,
  windowsHide: true,
});
let failure = null;
let result = null;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Startup timeout")),
      30_000,
    );
    service.stdout.on("data", (c) => {
      if (String(c).includes("Yamakan is running")) {
        clearTimeout(timer);
        resolve();
      }
    });
    service.once("exit", (code) => reject(new Error(`Service exited ${code}`)));
  });
  const token = readFileSync(path.join(workspace, "token"), "utf8").trim();
  const call = async (operation, parameters) => {
    const res = await fetch(`${base}/api/v1/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ apiVersion: 1, operation, parameters }),
    });
    const body = await res.json();
    if (body.error) throw new Error(`${operation}: ${body.error.message}`);
    return body.result;
  };
  const project = await call("yamakan.project.create", { name: "Bench" });
  const trackId = randomUUID();
  const setup = [{ type: "track.add", trackId, name: "Main", kind: "video" }];
  for (let i = 0; i < 200; i++)
    setup.push({
      type: "clip.add",
      clipId: randomUUID(),
      trackId,
      assetId: null,
      title: `Card ${i}`,
      startTicks: i * SECOND,
      durationTicks: SECOND,
      sourceStartTicks: 0,
    });
  let revision = project.revision;
  for (let i = 0; i < setup.length; i += 64)
    revision = (
      await call("yamakan.project.applyBatch", {
        projectId: project.id,
        expectedRevision: revision,
        operations: setup.slice(i, i + 64),
      })
    ).revision;
  const clipIds = setup
    .filter((o) => o.type === "clip.add")
    .map((o) => o.clipId);
  const file = [];
  const apply = [];
  for (let round = 0; round < rounds; round++) {
    // The same work each round: every clip moved 200 s later or back, then 440 renames.
    const operations = [
      ...clipIds.map((clipId, i) => ({
        type: "clip.move",
        clipId,
        startTicks: (i + (round % 2 === 0 ? 200 : 0)) * SECOND,
      })),
      ...Array.from({ length: 640 - clipIds.length }, (_, i) => ({
        type: "track.update",
        trackId,
        name: `Main ${round}-${i}`,
      })),
    ];
    const proposalId = randomUUID();
    let t0 = performance.now();
    const filed = await call("yamakan.proposal.create", {
      projectId: project.id,
      expectedRevision: revision,
      proposalId,
      operations,
    });
    file.push(Math.round((performance.now() - t0) * 10) / 10);
    t0 = performance.now();
    revision = (
      await call("yamakan.proposal.apply", {
        projectId: project.id,
        expectedRevision: filed.revision,
        proposalId,
        proposalHash: filed.proposalHash,
      })
    ).revision;
    apply.push(Math.round((performance.now() - t0) * 10) / 10);
  }
  const stats = (xs) => {
    const warm = xs.slice(1).sort((a, b) => a - b);
    const pick = (q) =>
      warm[Math.min(warm.length - 1, Math.ceil(q * warm.length) - 1)];
    return {
      coldMs: xs[0],
      warmRounds: warm.length,
      medianMs: pick(0.5),
      p90Ms: pick(0.9),
      p95Ms: pick(0.95),
      maxMs: warm[warm.length - 1],
      medianWithinTarget: pick(0.5) <= TARGET_MS,
      p95WithinTarget: pick(0.95) <= TARGET_MS,
      allMs: xs,
    };
  };
  result = {
    work: "640 operations (200 clip moves, 440 track renames) on a 200-clip project",
    measuredAs:
      "one HTTP request each from this script to the local service, which runs alone (no browser); the first round is cold",
    targetMs: TARGET_MS,
    file: stats(file),
    apply: stats(apply),
  };
  console.log(
    JSON.stringify({
      file: { ...result.file, allMs: undefined },
      apply: { ...result.apply, allMs: undefined },
    }),
  );
} catch (e) {
  failure = e instanceof Error ? e.message : String(e);
  console.error(failure);
} finally {
  service.kill();
  await new Promise((r) =>
    service.exitCode !== null ? r() : service.once("exit", r),
  );
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left in the temporary folder.
  }
}
mkdirSync(path.dirname(receiptOut), { recursive: true });
writeFileSync(
  receiptOut,
  `${JSON.stringify({ task: "MPR-303", bench: "edit-proposals", gitHead, dirty, host, rounds, failure, result }, null, 2)}\n`,
);
console.log(failure ? "FAIL" : "DONE", receiptOut);
process.exitCode = failure ? 1 : 0;
