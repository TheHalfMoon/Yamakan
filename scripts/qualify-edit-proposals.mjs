/**
 * MPR-303: an agent's edits as a proposal a person applies, with the real service and the real
 * page. A person makes a propose-only token on the page; a scripted client (no model) files a
 * 70-operation proposal with it and is refused direct changes; the page shows the proposal, the
 * person opens its description and applies it with the keyboard, then undoes it; a second
 * proposal is made stale by an edit and its refusal recorded; a direct agent is refused applying
 * its own; two proposals are discarded on the page in turn; 640 operations on a 200-clip project
 * are filed and applied in five rounds, each timed against the card's 150 ms target (recorded,
 * not enforced); the page is read in Arabic. Real Edge, no media, no model.
 *
 * Usage: node scripts/qualify-edit-proposals.mjs [receipt.json]
 */
import { chromium } from "playwright-core";
import { execFileSync, fork } from "node:child_process";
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
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { writeLaunchLink } from "../core/launch.ts";
import { readHost } from "./qualify-host.mjs";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ?? at("docs/evidence/qualification/edit-proposals.json");

const root = mkdtempSync(path.join(tmpdir(), "yamakan-edit-proposals-"));
const workspace = path.join(root, "workspace");
const port = 24393;
const url = `http://127.0.0.1:${port}`;
const steps = [];
const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
let service;
let browser;
let passed = false;
let blocked = null;
let failure = null;
const pageErrors = [];

const SECOND = 705_600_000;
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

try {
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
      () => reject(new Error(`Startup timeout: ${stderr.slice(-500)}`)),
      20000,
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
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1050 },
  });
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(
    readFileSync(path.join(workspace, "launch"), "utf8").split("\n")[0].trim(),
  );
  await page.waitForFunction(() => location.hash === "");
  // The page's own session, for what the person does that is not on the page under test.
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

  // A token that may only propose, made by the person on the page.
  await page.getByRole("tab", { name: "Finish", exact: true }).click();
  await page.locator("details.agent-tools > summary").click();
  await page.getByTestId("agent-access").waitFor();
  const makeToken = async (label, proposeOnly) => {
    await page.getByTestId("agent-access-label").fill(label);
    for (const scope of ["project:write"])
      await page.getByTestId(`agent-access-scope-${scope}`).check();
    if (proposeOnly)
      await page.getByTestId("agent-access-mode-propose-only").check();
    await page.getByTestId("agent-access-end").selectOption("7");
    await page.getByTestId("agent-access-create").click();
    const box = page.getByTestId("agent-access-token");
    await box.waitFor();
    const token = await box.inputValue();
    await page.getByTestId("agent-access-done").click();
    return token;
  };
  const proposer = await makeToken("qualify proposer", true);
  const direct = await makeToken("qualify direct", false);
  await page.getByTestId("agent-access-row-propose-only").first().waitFor();
  step("a person makes a propose-only token and a direct one on the page");

  // The project, made and opened on the page, with one track.
  await page.getByRole("tab", { name: "Edit", exact: true }).click();
  await page.getByLabel("Project name", { exact: true }).fill("Proposals");
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click();
  await page.getByRole("heading", { name: "Proposals", exact: true }).waitFor();
  const projectId = (await asPerson("yamakan.project.list", {})).result[0].id;
  const open = async () =>
    (await asPerson("yamakan.project.open", { projectId })).result;
  const trackId = randomUUID();
  // The page's own track control is not under test: the person's edit goes through the service,
  // and the page is reloaded onto the new head.
  const reload = async () => {
    await page.reload();
    await page.waitForFunction(() => location.hash === "");
    await page
      .getByRole("button", { name: /Proposals/ })
      .first()
      .click();
    await page
      .getByRole("heading", { name: "Proposals", exact: true })
      .waitFor();
    await page.getByRole("tab", { name: "Edit", exact: true }).click();
  };
  assert.ok(
    (
      await asPerson("yamakan.project.applyBatch", {
        projectId,
        expectedRevision: (await open()).revision,
        operations: [
          { type: "track.add", trackId, name: "Main", kind: "video" },
        ],
      })
    ).result,
  );
  const clip = (i) => ({
    type: "clip.add",
    clipId: randomUUID(),
    trackId,
    assetId: null,
    title: `Card ${i}`,
    startTicks: i * SECOND,
    durationTicks: SECOND,
    sourceStartTicks: 0,
  });

  // The agent files 70 operations, and is refused changing anything itself.
  const operations = Array.from({ length: 70 }, (_, i) => clip(i));
  const beforeFiling = await open();
  const filedId = randomUUID();
  const filed = await asToken(proposer, "yamakan.proposal.create", {
    projectId,
    expectedRevision: beforeFiling.revision,
    proposalId: filedId,
    note: "Seventy title cards",
    operations,
  });
  assert.ok(filed.result, JSON.stringify(filed.refused));
  const afterFiling = await open();
  assert.equal(afterFiling.clips.length, beforeFiling.clips.length);
  const listed = (await asPerson("yamakan.proposal.list", { projectId })).result
    .proposals;
  assert.equal(listed[0].current, true);
  assert.equal(listed[0].expired, false);
  const refusedBatch = await asToken(proposer, "yamakan.project.applyBatch", {
    projectId,
    expectedRevision: afterFiling.revision,
    operations: [clip(80)],
  });
  const refusedApply = await asToken(proposer, "yamakan.proposal.apply", {
    projectId,
    expectedRevision: afterFiling.revision,
    proposalId: filedId,
    proposalHash: filed.result.proposalHash,
  });
  const refusedExport = await asToken(proposer, "yamakan.export.video", {
    projectId,
  });
  for (const r of [refusedBatch, refusedApply, refusedExport])
    assert.equal(r.refused?.message, "This agent may only propose changes.");
  step(
    "a propose-only agent files 70 operations, the timeline unchanged, and is refused direct changes",
    {
      revisionBefore: beforeFiling.revision,
      revisionAfterFiling: afterFiling.revision,
      proposalHash: filed.result.proposalHash,
      refusals: {
        applyBatch: refusedBatch.refused,
        apply: refusedApply.refused,
        exportVideo: refusedExport.refused,
      },
    },
  );

  // A direct agent files one and is refused applying its own.
  const ownId = randomUUID();
  const own = await asToken(direct, "yamakan.proposal.create", {
    projectId,
    expectedRevision: afterFiling.revision,
    proposalId: ownId,
    operations: [clip(90)],
  });
  const selfApply = await asToken(direct, "yamakan.proposal.apply", {
    projectId,
    expectedRevision: own.result.revision,
    proposalId: ownId,
    proposalHash: own.result.proposalHash,
  });
  assert.equal(
    selfApply.refused?.message,
    "An agent cannot apply its own proposal.",
  );
  assert.equal((await open()).revision, own.result.revision);
  await asToken(direct, "yamakan.proposal.discard", {
    projectId,
    expectedRevision: own.result.revision,
    proposalId: ownId,
  });
  step(
    "a direct agent is refused applying its own proposal, the head unchanged",
    {
      refusal: selfApply.refused,
    },
  );

  // The person reads it on the page and applies it with the keyboard, then undoes it.
  await reload();
  const review = page.getByTestId("proposal-review");
  await review.waitFor();
  await page.getByTestId(`proposal-row-${filedId}`).waitFor();
  await page.getByTestId(`proposal-open-${filedId}`).focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("proposal-description").waitFor();
  const described = await page.getByTestId("proposal-description").innerText();
  assert.match(described, /Clips added: 70/);
  assert.doesNotMatch(described, new RegExp(trackId));
  const beforeApply = await open();
  await page.getByTestId("proposal-apply").focus();
  await page.keyboard.press("Enter");
  await page
    .getByTestId("proposal-message")
    .getByText(/Applied as revision/)
    .waitFor();
  const applied = await open();
  assert.equal(applied.revision, beforeApply.revision + 1);
  assert.equal(applied.clips.length, beforeApply.clips.length + 70);
  assert.equal(
    (await asPerson("yamakan.proposal.list", { projectId })).result.proposals
      .length,
    0,
  );
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await undo.focus();
  await page.keyboard.press("Enter");
  for (
    let i = 0;
    i < 60 && (await open()).clips.length !== beforeApply.clips.length;
    i++
  )
    await page.waitForTimeout(100);
  const undone = await open();
  assert.equal(undone.clips.length, beforeApply.clips.length);
  step(
    "the person reads the description, applies it with the keyboard, and undoes it",
    {
      revisionApplied: applied.revision,
      revisionUndone: undone.revision,
      clipsApplied: applied.clips.length,
      clipsUndone: undone.clips.length,
    },
  );

  // A second proposal made stale by the person's own edit.
  const staleId = randomUUID();
  const stale = await asToken(proposer, "yamakan.proposal.create", {
    projectId,
    expectedRevision: undone.revision,
    proposalId: staleId,
    operations: [clip(100)],
  });
  await asPerson("yamakan.project.applyBatch", {
    projectId,
    expectedRevision: stale.result.revision,
    operations: [clip(120)],
  });
  const staleApply = await asPerson("yamakan.proposal.apply", {
    projectId,
    expectedRevision: (await open()).revision,
    proposalId: staleId,
    proposalHash: stale.result.proposalHash,
  });
  assert.equal(staleApply.refused?.code, "REVISION_CONFLICT");
  // A third, current one, for the second discard below.
  const thirdId = randomUUID();
  await asToken(proposer, "yamakan.proposal.create", {
    projectId,
    expectedRevision: (await open()).revision,
    proposalId: thirdId,
    operations: [clip(140)],
  });
  await reload();
  await page.getByTestId(`proposal-open-${staleId}`).click();
  await page.getByTestId("proposal-description").waitFor();
  assert.equal(await page.getByTestId("proposal-apply").isDisabled(), true);
  step(
    "an edit makes the second proposal stale: refused, and Apply is off on the page",
    {
      refusal: staleApply.refused,
    },
  );

  // Two discards on the page, one after the other with no reload: each makes a revision the
  // editor takes, so the second is not refused as stale.
  const beforeDiscards = await open();
  for (const id of [staleId, thirdId]) {
    await page.getByTestId(`proposal-discard-${id}`).click();
    await page.getByTestId(`proposal-row-${id}`).waitFor({ state: "detached" });
    assert.match(
      await page.getByTestId("proposal-message").innerText(),
      /Discarded./,
    );
  }
  const afterDiscards = await open();
  assert.equal(afterDiscards.revision, beforeDiscards.revision + 2);
  assert.equal(afterDiscards.clips.length, beforeDiscards.clips.length);
  assert.equal(
    (await asPerson("yamakan.proposal.list", { projectId })).result.proposals
      .length,
    0,
  );
  step("two proposals discarded on the page in turn, without a reload", {
    revisionBefore: beforeDiscards.revision,
    revisionAfter: afterDiscards.revision,
  });

  // Live sync, with no reload: an agent files a proposal elsewhere; the page shows it by itself,
  // follows the new head, and applies it without being refused as stale.
  const syncedId = randomUUID();
  const beforeSync = await open();
  const filedElsewhere = await asToken(proposer, "yamakan.proposal.create", {
    projectId,
    expectedRevision: beforeSync.revision,
    proposalId: syncedId,
    note: "Filed while the page was open",
    operations: [clip(150)],
  });
  assert.ok(filedElsewhere.result, JSON.stringify(filedElsewhere.refused));
  const seenAt = performance.now();
  await page
    .getByTestId(`proposal-row-${syncedId}`)
    .waitFor({ timeout: 10_000 });
  const appearedMs = Math.round(performance.now() - seenAt);
  // The editor has followed the filing's head before Apply is pressed.
  await page
    .getByRole("status")
    .getByText(`now showing revision ${filedElsewhere.result.revision}.`)
    .waitFor({ timeout: 10_000 });
  await page.getByTestId(`proposal-open-${syncedId}`).click();
  await page.getByTestId("proposal-description").waitFor();
  await page.getByTestId("proposal-apply").click();
  await page
    .getByTestId("proposal-message")
    .getByText(/Applied as revision/)
    .waitFor({ timeout: 10_000 });
  const afterSync = await open();
  assert.equal(afterSync.revision, filedElsewhere.result.revision + 1);
  step(
    "a proposal filed elsewhere appears on the open page by itself and applies without a reload",
    {
      appearedWithinMs: appearedMs,
      revisionFiled: filedElsewhere.result.revision,
      revisionApplied: afterSync.revision,
    },
  );

  // At the limits: 640 operations on a 200-clip project, filed and applied, each timed as one
  // request through the service (target 150 ms each; a target, not a gate).
  const limits = (await asPerson("yamakan.project.create", { name: "Limits" }))
    .result;
  const limitsTrack = randomUUID();
  const limitsOpen = async () =>
    (await asPerson("yamakan.project.open", { projectId: limits.id })).result;
  const limitsClips = [
    { type: "track.add", trackId: limitsTrack, name: "Main", kind: "video" },
    ...Array.from({ length: 200 }, (_, i) => ({
      ...clip(i),
      trackId: limitsTrack,
    })),
  ];
  for (let i = 0; i < limitsClips.length; i += 64) {
    const added = await asPerson("yamakan.project.applyBatch", {
      projectId: limits.id,
      expectedRevision: (await limitsOpen()).revision,
      operations: limitsClips.slice(i, i + 64),
    });
    assert.ok(added.result, JSON.stringify(added.refused));
  }
  const full = await limitsOpen();
  assert.equal(full.clips.length, 200);
  // Each round moves every clip 200 s later or back again (the timeline stays under its ten
  // minutes), then renames the track to fill 640: the same work each round, on a 200-clip project.
  // The page's view counts frames, so each clip's start in ticks is taken from the operation that
  // added it.
  const ROUNDS = 5;
  const addedAt = new Map(
    limitsClips
      .filter((op) => op.type === "clip.add")
      .map((op) => [op.clipId, op.startTicks]),
  );
  const atLimit = (round) => [
    ...full.clips.map((c) => ({
      type: "clip.move",
      clipId: c.id,
      startTicks: addedAt.get(c.id) + (round % 2 === 0 ? 200 * SECOND : 0),
    })),
    ...Array.from({ length: 640 - full.clips.length }, (_, i) => ({
      type: "track.update",
      trackId: limitsTrack,
      name: `Main ${round}-${i}`,
    })),
  ];
  const timed = async (run) => {
    const t0 = performance.now();
    const answer = await run();
    return { answer, ms: Math.round((performance.now() - t0) * 10) / 10 };
  };
  // Applied with the page's session, but sent from here as filing is, so both times are one
  // HTTP request and nothing of the browser.
  const session = await page.evaluate(
    () =>
      JSON.parse(sessionStorage.getItem("yamakan.session") ?? "null")?.session,
  );
  assert.ok(session, "the page has a session");
  const asSession = async (operation, parameters) => {
    const res = await fetch(`${url}/api/v1/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Yamakan-Session": session,
        // The service takes a session only from its own page's origin.
        Origin: url,
      },
      body: JSON.stringify({ apiVersion: 1, operation, parameters }),
    });
    const body = await res.json();
    return body.error
      ? { refused: { code: body.error.code, message: body.error.message } }
      : { result: body.result };
  };
  const fileMs = [];
  const applyMs = [];
  let head = full;
  for (let round = 0; round < ROUNDS; round++) {
    const operations = atLimit(round);
    const limitId = randomUUID();
    const filedAt = await timed(() =>
      asToken(proposer, "yamakan.proposal.create", {
        projectId: limits.id,
        expectedRevision: head.revision,
        proposalId: limitId,
        operations,
      }),
    );
    assert.ok(filedAt.answer.result, JSON.stringify(filedAt.answer.refused));
    const appliedAt = await timed(() =>
      asSession("yamakan.proposal.apply", {
        projectId: limits.id,
        expectedRevision: filedAt.answer.result.revision,
        proposalId: limitId,
        proposalHash: filedAt.answer.result.proposalHash,
      }),
    );
    assert.ok(
      appliedAt.answer.result,
      JSON.stringify(appliedAt.answer.refused),
    );
    fileMs.push(filedAt.ms);
    applyMs.push(appliedAt.ms);
    const next = await limitsOpen();
    assert.equal(next.revision, filedAt.answer.result.revision + 1);
    assert.equal(next.clips.length, 200);
    assert.equal(
      next.tracks.find((t) => t.id === limitsTrack)?.name,
      `Main ${round}-${operations.length - full.clips.length - 1}`,
    );
    // Every clip moved by one and the same number of frames: later on an even round, back to
    // where it began on an odd one.
    const shifts = new Set(
      full.clips.map(
        (c) => next.clips.find((n) => n.id === c.id)?.startFrame - c.startFrame,
      ),
    );
    assert.equal(shifts.size, 1);
    const [shift] = shifts;
    if (round % 2 === 0) assert.ok(shift > 0, `shift ${shift}`);
    else assert.equal(shift, 0);
    head = next;
  }
  const median = (xs) =>
    [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  step("640 operations on a 200-clip project, filed and applied, timed", {
    operations: 640,
    mix: {
      "clip.move": full.clips.length,
      "track.update": 640 - full.clips.length,
    },
    operationBytes: Buffer.byteLength(JSON.stringify(atLimit(0))),
    clips: head.clips.length,
    rounds: ROUNDS,
    fileMs,
    applyMs,
    fileMedianMs: median(fileMs),
    applyMedianMs: median(applyMs),
    targetMs: 150,
    fileMedianWithinTarget: median(fileMs) <= 150,
    applyMedianWithinTarget: median(applyMs) <= 150,
    measuredAs:
      "one HTTP request each from this script to the local service, five rounds on the same project with no warm-up (the first is cold): filing with the propose-only token, applying with the page's session token",
  });

  // In Arabic.
  await page.locator(".language").first().click();
  await page.waitForFunction(() => document.documentElement.dir === "rtl");
  const title = await page.locator("#proposal-review-title").innerText();
  assert.equal(title, "تعديلات مقترحة");
  step("the review reads in Arabic, right to left");

  assert.deepEqual(pageErrors, []);
  passed = true;
} catch (e) {
  failure = e instanceof Error ? e.message : String(e);
  console.error(failure);
} finally {
  await browser?.close().catch(() => {});
  if (service && service.exitCode === null) {
    const gone = new Promise((resolve) => service.once("exit", resolve));
    service.kill();
    await gone;
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // A file the browser or service still holds: left in the temporary folder.
  }
  mkdirSync(path.dirname(receiptOut), { recursive: true });
  writeFileSync(
    receiptOut,
    `${JSON.stringify(
      {
        task: "MPR-303",
        gitHead,
        dirty,
        host,
        outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL",
        passed,
        failure,
        pageErrors,
        steps,
      },
      null,
      2,
    )}\n`,
  );
}
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
