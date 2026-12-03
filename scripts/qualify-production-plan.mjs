/**
 * The production plan (MPR-302), with the real service and the real page. A person drives the plan
 * from the keyboard alone; another writer is a direct agent token (a scripted client, no model).
 *
 * Steps: the plan shows nine stages on the Story workspace; Start makes the project's run; brief is
 * marked done; script is submitted and approved with a chosen length; a reload shows the same run
 * and states; an agent's changed script turns the approval stale without a reload; the agent's own
 * approval is refused; an approval confirmed after the run moved is refused as stale and records
 * nothing; submit again and approve restore it; with the page hidden no progress read is sent; the
 * plan reads in Arabic, right to left (screenshot). The snapshot read is timed at the story limits.
 * Real Edge, no media, no model.
 *
 * Usage: node scripts/qualify-production-plan.mjs [receipt.json]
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
import { PLAN_MESSAGES } from "../src/director/plan-messages.ts";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ?? at("docs/evidence/qualification/production-plan.json");
const screenshotOut = path.join(
  path.dirname(receiptOut),
  "production-plan-ar.png",
);

const root = mkdtempSync(path.join(tmpdir(), "yamakan-production-plan-"));
const workspace = path.join(root, "workspace");
const port = 24399;
const url = `http://127.0.0.1:${port}`;
const steps = [];
const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
const en = PLAN_MESSAGES.en;
const ar = PLAN_MESSAGES.ar;
let service;
let browser;
let passed = false;
let blocked = null;
let failure = null;
const pageErrors = [];
const timing = {};

const startService = async () => {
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
  child.stderr.on("data", (c) => (stderr = (stderr + String(c)).slice(-2000)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Startup timeout: ${stderr.slice(-500)}`)),
      60000,
    );
    let out = "";
    child.stdout.on("data", (c) => {
      out = (out + String(c)).slice(-4000);
      if (!out.includes("Yamakan is running")) return;
      clearTimeout(timer);
      resolve();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Service exited ${code}: ${stderr.slice(-500)}`));
    });
  });
  return child;
};
const stopService = async (child) => {
  if (!child || child.exitCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill();
  await gone;
};
// An agent's call: the answer, or the refusal's code and message.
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
  if (body.error) {
    const error = new Error(`${operation}: ${body.error.message}`);
    error.code = body.error.code;
    error.said = body.error.message;
    throw error;
  }
  return body.result;
};
const refusalOf = (p) =>
  p.then(
    () => null,
    (e) => ({ code: e.code ?? null, message: e.said ?? String(e) }),
  );

const story = (sceneText, scenes = 1, shotsPerScene = 1, ids) => ({
  format: "yamakan.story",
  formatVersion: 2,
  title: "Plan",
  brief: { logline: "A plan from words to export." },
  scenes: ids.scenes.slice(0, scenes).map((id, i) => ({
    id,
    name: `Scene ${i + 1}`,
    sceneText,
    shots: ids.shots[i].slice(0, shotsPerScene).map((shotId, j) => ({
      id: shotId,
      name: `Shot ${j + 1}`,
      durationTicks: 705_600_000,
      notes: "",
      referencePacks: [],
      takes: [],
      selectedTakeId: null,
      intent: { framing: "wide" },
    })),
  })),
});
const newIds = (scenes, shots) => {
  const s = Array.from({ length: scenes }, () => randomUUID());
  return {
    scenes: s,
    shots: s.map(() => Array.from({ length: shots }, () => randomUUID())),
  };
};

try {
  execFileSync("npm", ["run", "build"], {
    stdio: "inherit",
    windowsHide: true,
    shell: true,
  });
  service = await startService();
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
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1200 },
  });
  const launch = () =>
    readFileSync(path.join(workspace, "launch"), "utf8").split("\n")[0].trim();
  const page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(launch());
  await page.waitForFunction(() => location.hash === "");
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
        if (body.error) throw new Error(`${operation}: ${body.error.message}`);
        return body.result;
      },
      [operation, parameters],
    );
  // An agent made in the page: it writes the story directly and reads the plan.
  const agent = (
    await asPerson("yamakan.agent.create", {
      label: "Writer",
      scopes: ["project:read", "project:write"],
      mode: "direct",
    })
  ).token;
  const made = await asPerson("yamakan.project.create", { name: "Plan" });
  const projectId = made.id;
  const ids = newIds(1, 1);
  const documentId = randomUUID();
  let contentHash = null;
  const saveStory = async (sceneText) => {
    const head = await asToken(agent, "yamakan.project.open", { projectId });
    await asToken(agent, "yamakan.story.save", {
      projectId,
      expectedRevision: head.revision,
      documentId,
      expectedContentHash: contentHash,
      story: story(sceneText, 1, 1, ids),
    });
    const docs = await asToken(agent, "yamakan.document.list", { projectId });
    contentHash =
      (docs.documents ?? docs).find((d) => d.id === documentId)?.contentHash ??
      null;
  };
  await saveStory("The opening, in words.");

  const plan = page.getByTestId("production-plan");
  const row = (name) => page.getByTestId(`plan-stage-${name}`);
  const attr = (name, a) => row(name).getAttribute(a);
  const until = async (name, a, value, timeout = 20_000) => {
    await page.waitForFunction(
      ([name, a, value]) =>
        document
          .querySelector(`[data-testid="plan-stage-${name}"]`)
          ?.getAttribute(a) === value,
      [name, a, value],
      { timeout },
    );
  };
  const focused = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return (
        el?.getAttribute("data-testid") ??
        el?.closest("[data-testid]")?.getAttribute("data-testid") ??
        el?.tagName ??
        null
      );
    });
  // A plan control pressed from the keyboard: focused, then Enter.
  const press = async (testId) => {
    await page.getByTestId(testId).focus();
    await page.keyboard.press("Enter");
  };
  const states = async () =>
    Object.fromEntries(
      await Promise.all(
        [
          "brief",
          "script",
          "storyboard",
          "shot_list",
          "model_selection",
          "generation",
          "editing",
          "sound",
          "export",
        ].map(async (n) => [
          n,
          `${await attr(n, "data-stage-status")}/${await attr(n, "data-approval")}`,
        ]),
      ),
    );
  const message = () => page.getByTestId("plan-message").innerText();

  // 1. The plan is on the Story workspace, nine stages, without opening anything.
  await page.reload();
  await page.waitForFunction(() => location.hash === "");
  await page.getByRole("button", { name: /^Plan Revision/ }).click();
  await page.getByRole("tab", { name: "Story", exact: true }).click();
  await plan.waitFor();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="production-plan"]')
        ?.getAttribute("data-plan-status") === "none",
  );
  assert.equal(await page.locator('[data-testid^="plan-stage-"]').count(), 9);
  assert.equal(await attr("brief", "aria-current"), "step");
  step("the plan shows nine stages on the Story workspace, brief first", {
    states: await states(),
  });

  // 2. Start makes the project's run.
  await press("plan-start");
  await page.waitForFunction(
    () =>
      (
        document
          .querySelector('[data-testid="production-plan"]')
          ?.getAttribute("data-plan-run") ?? ""
      ).length > 10,
  );
  const runId = await plan.getAttribute("data-plan-run");
  step("Start makes the project's run", { runId, focused: await focused() });

  // 3. brief is marked done.
  await page.getByTestId("plan-done-brief").waitFor();
  await press("plan-done-brief");
  await until("brief", "data-stage-status", "completed");
  const afterBrief = await focused();
  assert.equal(afterBrief, "plan-stage-brief", "focus on the brief's status");
  step("brief is marked done from the keyboard", {
    states: await states(),
    focused: afterBrief,
  });

  // 4. script is submitted, then approved with a length of 7 days.
  await page.getByTestId("plan-submit-script").waitFor();
  await press("plan-submit-script");
  await until("script", "data-approval", "awaiting");
  await page.getByTestId("plan-approve-script").waitFor();
  await press("plan-approve-script");
  await page.getByTestId("plan-expiry").waitFor();
  assert.equal(await focused(), "plan-expiry", "focus moves into the confirm");
  // Escape closes the confirm and gives focus back to Approve.
  await page.keyboard.press("Escape");
  await page.getByTestId("plan-approve-script").waitFor();
  assert.equal(await focused(), "plan-approve-script");
  await page.keyboard.press("Enter");
  await page.getByTestId("plan-expiry").waitFor();
  await page.keyboard.press("ArrowDown");
  assert.equal(
    await page.getByTestId("plan-expiry").inputValue(),
    String(7 * 24 * 3600_000),
  );
  await page.keyboard.press("Tab");
  assert.equal(await focused(), "plan-approve-confirm");
  await page.keyboard.press("Enter");
  await until("script", "data-approval", "approved");
  const afterApprove = await focused();
  assert.equal(afterApprove, "plan-stage-script");
  const run = await asToken(agent, "yamakan.director.run", { runId });
  const expiry = run.stages.find(
    (s) => s.stage === "script",
  )?.approvalExpiresAtMs;
  assert.ok(expiry > Date.now() + 6 * 24 * 3600_000, "seven days");
  step(
    "script is submitted and approved for 7 days from the keyboard; Escape gives focus back",
    { states: await states(), focused: afterApprove },
  );

  // 5. A reload shows the same run and the same states.
  const before = await states();
  await page.reload();
  await page.waitForFunction(() => location.hash === "");
  if (!(await plan.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: /^Plan Revision/ }).click();
    await page.getByRole("tab", { name: "Story", exact: true }).click();
  }
  await plan.waitFor();
  await page.waitForFunction(
    (id) =>
      document
        .querySelector('[data-testid="production-plan"]')
        ?.getAttribute("data-plan-run") === id,
    runId,
  );
  await until("script", "data-approval", "approved");
  assert.deepEqual(await states(), before);
  step("a reload shows the same run and the same states", {
    states: await states(),
  });

  // 6. An agent's changed script turns the approval stale, without a reload.
  const savedAt = Date.now();
  await saveStory("The opening, rewritten by the agent.");
  await until("script", "data-approval", "stale", 15_000);
  const staleAfterMs = Date.now() - savedAt;
  assert.ok(staleAfterMs < 12_000, `stale within one poll: ${staleAfterMs}`);
  assert.equal(await attr("script", "data-stage-status"), "failed");
  await row("script").getByText(en["plan.stale.outputChanged"]).waitFor();
  step("an agent's changed script turns the approval stale without a reload", {
    staleAfterMs,
    states: await states(),
  });

  // 7. Submit again; the agent's own approval is refused and the stage stays awaiting.
  await page.getByTestId("plan-submit-script").waitFor();
  await press("plan-submit-script");
  await until("script", "data-approval", "awaiting");
  const snap = await asToken(agent, "yamakan.flow.snapshot", {
    projectId,
    pipelineName: "production",
  });
  const awaiting = snap.stages.find((s) => s.name === "script");
  const refusal = await refusalOf(
    asToken(agent, "yamakan.director.approve", {
      runId,
      stage: "script",
      outputHash: awaiting.outputHash,
      ttlMs: 3_600_000,
      expectedVersion: snap.runVersion,
    }),
  );
  assert.equal(refusal?.code, "SCOPE_DENIED");
  assert.equal(refusal?.message, "This command requires the browser session.");
  await page.getByTestId("plan-refresh").click();
  await until("script", "data-approval", "awaiting");
  step("the agent reads the same plan but its approval is refused", {
    refusal,
    states: await states(),
  });

  // 8. An approval confirmed after the run moved is refused as stale and records nothing.
  await press("plan-approve-script");
  await page.getByTestId("plan-expiry").waitFor();
  await asToken(agent, "yamakan.director.advance", {
    runId,
    stage: "script",
    status: "awaiting_human",
    outputHash: awaiting.outputHash,
    expectedVersion: snap.runVersion,
  });
  // Longer than one poll: the plan has re-read the moved run while the confirm stays open.
  await page.waitForTimeout(6_500);
  await page.getByTestId("plan-approve-confirm").focus();
  await page.keyboard.press("Enter");
  await page
    .getByTestId("plan-message")
    .filter({ hasText: en["plan.refused.stale"] })
    .waitFor();
  assert.equal(await page.getByTestId("plan-expiry").count(), 0);
  const afterRefusal = await focused();
  assert.equal(afterRefusal, "plan-stage-script", "focus stays on the stage");
  await until("script", "data-approval", "awaiting");
  const after = await asToken(agent, "yamakan.director.run", { runId });
  assert.equal(
    after.stages.find((s) => s.stage === "script")?.humanApproved,
    false,
  );
  step(
    "an approval confirmed after the run moved, past a poll, is refused as stale, records nothing and keeps focus on the stage",
    {
      message: await message(),
    },
  );

  // 9. Approving again restores it.
  await press("plan-approve-script");
  await page.getByTestId("plan-expiry").waitFor();
  await page.getByTestId("plan-approve-confirm").focus();
  await page.keyboard.press("Enter");
  await until("script", "data-approval", "approved");
  step("submit again and approve restore the approval", {
    states: await states(),
    focused: await focused(),
  });

  // 10. With the page hidden no progress read is sent; visible again, reads go on.
  const progressReads = [];
  page.on("request", (r) => {
    if (
      r.url().endsWith("/api/v1/call") &&
      /yamakan\.progress\.read/.test(r.postData() ?? "")
    )
      progressReads.push(Date.now());
  });
  await page.evaluate(() =>
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    }),
  );
  const hiddenFrom = Date.now();
  await page.waitForTimeout(12_000);
  const hiddenReads = progressReads.filter((t) => t >= hiddenFrom).length;
  await page.evaluate(() => {
    delete document.visibilityState;
  });
  const visibleFrom = Date.now();
  await page.waitForTimeout(12_000);
  const visibleReads = progressReads.filter((t) => t >= visibleFrom).length;
  assert.equal(hiddenReads, 0);
  assert.ok(visibleReads >= 1 && visibleReads <= 3, String(visibleReads));
  step("with the page hidden no progress read is sent over 12 seconds", {
    hiddenReads,
    visibleReads,
  });

  // 11. The plan reads in Arabic, right to left.
  await page.getByRole("button", { name: "العربية" }).click();
  await plan.getByText(ar["plan.title"]).waitFor();
  await row("script")
    .getByRole("heading", { name: ar["plan.stage.script"], exact: true })
    .waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dir), "rtl");
  // The last message follows the language too.
  await page
    .getByTestId("plan-message")
    .filter({ hasText: ar["plan.stage.script"] })
    .waitFor();
  mkdirSync(path.dirname(screenshotOut), { recursive: true });
  await plan.screenshot({ path: screenshotOut });
  await page.getByRole("button", { name: "English" }).click();
  step("the plan reads in Arabic, right to left", {
    screenshot: path.basename(screenshotOut),
  });

  // The snapshot read, timed at the story limits (200 shots).
  const big = await asPerson("yamakan.project.create", { name: "Plan limits" });
  const bigIds = newIds(2, 100);
  await asToken(agent, "yamakan.story.save", {
    projectId: big.id,
    expectedRevision: big.revision,
    documentId: randomUUID(),
    expectedContentHash: null,
    story: story("Words.", 2, 100, bigIds),
  });
  await asToken(agent, "yamakan.director.start", {
    projectId: big.id,
    pipelineName: "production",
  });
  const times = [];
  let bytes = 0;
  for (let i = 0; i < 21; i++) {
    const t0 = performance.now();
    const answer = await asToken(agent, "yamakan.flow.snapshot", {
      projectId: big.id,
      pipelineName: "production",
    });
    times.push(performance.now() - t0);
    bytes = Buffer.byteLength(JSON.stringify(answer));
  }
  times.sort((a, b) => a - b);
  timing.snapshotReadMedianMs = Number(times[10].toFixed(1));
  timing.snapshotReadMaxMs = Number(times.at(-1).toFixed(1));
  timing.snapshotTargetMs = 60;
  timing.snapshotBytes = bytes;
  timing.shots = 200;
  assert.ok(bytes < 64 * 1024, String(bytes));
  step("the snapshot read is timed at the story limits", timing);

  assert.deepEqual(pageErrors, []);
  passed = true;
} catch (e) {
  failure =
    e instanceof Error
      ? `${e.message}\n${e.stack?.split("\n").slice(1, 4).join("\n")}`
      : String(e);
  console.error(failure);
} finally {
  await browser?.close().catch(() => {});
  await stopService(service);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left in the temporary folder.
  }
  mkdirSync(path.dirname(receiptOut), { recursive: true });
  writeFileSync(
    receiptOut,
    `${JSON.stringify({ task: "production-plan", gitHead, dirty, host, outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", passed, blocked, failure, pageErrors, timing, steps }, null, 2)}\n`,
  );
}
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
