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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const rounds = Number(process.env.ROUNDS ?? 31);
if (!Number.isInteger(rounds) || rounds < 3 || rounds > 1000)
  throw new Error("ROUNDS must be a whole number from 3 to 1000.");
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
// Its error output is read, so the service never waits on a full pipe.
let stderr = "";
service.stderr.on("data", (c) => (stderr = (stderr + String(c)).slice(-2000)));
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Startup timeout: ${stderr.slice(-300)}`)),
      30_000,
    );
    // The signal may arrive split across chunks.
    let out = "";
    service.stdout.on("data", (c) => {
      out = (out + String(c)).slice(-4000);
      if (out.includes("Yamakan is running")) {
        clearTimeout(timer);
        resolve();
      }
    });
    service.once("exit", (code) => reject(new Error(`Service exited ${code}`)));
  });
  // The same principals as the qualification: a person's page session (from the launch link) and
  // a propose-only agent token the person makes. Filing is the agent's, applying the person's.
  const { writeLaunchLink } = await import("../core/launch.ts");
  const { secret } = await writeLaunchLink(workspace, base);
  const session = (
    await (
      await fetch(`${base}/api/v1/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ launch: secret }),
      })
    ).json()
  ).session;
  if (!/^[a-f0-9]{64}$/.test(session ?? ""))
    throw new Error("No page session.");
  const send = async (headers, operation, parameters) => {
    const res = await fetch(`${base}/api/v1/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ apiVersion: 1, operation, parameters }),
    });
    const body = await res.json();
    if (body.error) throw new Error(`${operation}: ${body.error.message}`);
    return body.result;
  };
  const asPerson = (operation, parameters) =>
    send({ "X-Yamakan-Session": session, Origin: base }, operation, parameters);
  const agentToken = (
    await asPerson("yamakan.agent.create", {
      label: "Bench proposer",
      scopes: ["project:read", "project:write"],
      mode: "proposeOnly",
    })
  ).token;
  const asAgent = (operation, parameters) =>
    send({ Authorization: `Bearer ${agentToken}` }, operation, parameters);
  const call = asPerson;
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
  const startRevision = revision;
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
    const filed = await asAgent("yamakan.proposal.create", {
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
  // The work happened: one revision per filing and per apply, every clip where the last round put
  // it, and the track's last name.
  const final = await call("yamakan.project.open", { projectId: project.id });
  if (final.revision !== revision || revision !== startRevision + 2 * rounds)
    throw new Error("The head is not one revision per filing and per apply.");
  const lastShift = (rounds - 1) % 2 === 0 ? 200 : 0;
  const frames = (ticks) => ticks / SECOND;
  if (final.clips.length !== 200)
    throw new Error("The clips are not all there.");
  const fps = final.frameRate ? final.frameRate.num / final.frameRate.den : 30;
  for (const [i, clipId] of clipIds.entries()) {
    const clip = final.clips.find((c) => c.id === clipId);
    if (
      !clip ||
      Math.round(clip.startFrame / fps) !== frames((i + lastShift) * SECOND)
    )
      throw new Error("The last round's moves are not on the timeline.");
  }
  if (
    final.tracks.find((t) => t.id === trackId)?.name !==
    `Main ${rounds - 1}-439`
  )
    throw new Error("The last round's renames are not on the timeline.");
  // Percentiles by nearest rank over the warm rounds; the median is the middle value, or the mean
  // of the two middle values for an even count.
  const stats = (xs) => {
    const warm = xs.slice(1).sort((a, b) => a - b);
    const pick = (q) =>
      warm[Math.min(warm.length - 1, Math.ceil(q * warm.length) - 1)];
    const mid = warm.length / 2;
    const median =
      warm.length % 2
        ? warm[Math.floor(mid)]
        : Math.round(((warm[mid - 1] + warm[mid]) / 2) * 10) / 10;
    return {
      coldMs: xs[0],
      warmRounds: warm.length,
      medianMs: median,
      p90Ms: pick(0.9),
      p95Ms: pick(0.95),
      maxMs: warm[warm.length - 1],
      medianWithinTarget: median <= TARGET_MS,
      p95WithinTarget: pick(0.95) <= TARGET_MS,
      allMs: xs,
    };
  };
  result = {
    work: "640 operations (200 clip moves, 440 track renames) on a 200-clip project",
    measuredAs:
      "one HTTP request each to the local service, which runs alone (no browser): filing with a propose-only agent token, applying with a person's page session, as the qualification does; the first round is cold",
    statistics:
      "median: middle value, or the mean of the two middle values; p90 and p95 by nearest rank; over the warm rounds",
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
