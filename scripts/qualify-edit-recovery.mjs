/**
 * Edit recovery: a person's change that meets another writer's is never lost, with the real
 * service and the real page. Another writer is a direct agent token (a scripted client, no model)
 * that renames the scene the person is renaming; holding the pointer keeps the page's autosave
 * waiting until the other change has landed, so each conflict happens the same way every run.
 *
 * Steps: an unmergeable conflict keeps the change aside (in the page and in this browser); a
 * reload brings it back; a second conflict keeps the earlier change and leaves the newer edits as
 * the editor's draft; leaving the project and importing media are refused until it is handled;
 * the kept change downloads as it was; a switch whose save conflicts stays on the project; a
 * restart of the service and a new page bring the change back; the notice reads in Arabic;
 * closing it forgets it and the switch then works. Real Edge, one small image, no model.
 *
 * Not covered here: bringing in a generation (it needs a finished generation) and placing a 3D
 * render (it needs a Blender render): both take the same stop-when-the-save-fails path as the
 * media import that is covered, and the cinema qualification places a render.
 *
 * Usage: node scripts/qualify-edit-recovery.mjs [receipt.json]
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
import { MESSAGES } from "../src/i18n.ts";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ?? at("docs/evidence/qualification/edit-recovery.json");

const root = mkdtempSync(path.join(tmpdir(), "yamakan-edit-recovery-"));
const workspace = path.join(root, "workspace");
const port = 24397;
const url = `http://127.0.0.1:${port}`;
const steps = [];
const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
const en = MESSAGES.en;
const ar = MESSAGES.ar;
let service;
let browser;
let passed = false;
let blocked = null;
let failure = null;
const pageErrors = [];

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
  if (body.error) throw new Error(`${operation}: ${body.error.message}`);
  return body.result;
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
  // One browser profile for the whole run: what the page keeps survives a reload and a restart.
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1050 },
    acceptDownloads: true,
  });
  const launch = () =>
    readFileSync(path.join(workspace, "launch"), "utf8").split("\n")[0].trim();
  let page = await context.newPage();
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
  // Another writer: an agent that edits directly.
  const other = (
    await asPerson("yamakan.agent.create", {
      label: "Other writer",
      scopes: ["project:read", "project:write"],
      mode: "direct",
    })
  ).token;
  const sceneId = randomUUID();
  const made = await asPerson("yamakan.project.create", { name: "Recovery" });
  await asPerson("yamakan.project.applyBatch", {
    projectId: made.id,
    expectedRevision: made.revision,
    operations: [{ type: "scene.add", sceneId, name: "Opening" }],
  });
  await asPerson("yamakan.project.create", { name: "Elsewhere" });
  const projectId = made.id;
  const head = () =>
    asToken(other, "yamakan.project.open", { projectId }).then((p) => p);
  const renameElsewhere = async (name) =>
    asToken(other, "yamakan.project.applyBatch", {
      projectId,
      expectedRevision: (await head()).revision,
      operations: [{ type: "scene.update", sceneId, name }],
    });
  // A message in any of the page's status lines.
  const said = async (text) => {
    try {
      await page
        .getByRole("status")
        .filter({ hasText: text })
        .first()
        .waitFor({ timeout: 15_000 });
    } catch {
      const lines = await page.getByRole("status").allInnerTexts();
      const heading = await page
        .getByRole("heading", { level: 1 })
        .allInnerTexts();
      throw new Error(
        `Not said: ${text}
Status lines: ${JSON.stringify(lines)}
Headings: ${JSON.stringify(heading)}`,
      );
    }
  };
  const notice = () =>
    page.getByRole("alert").filter({ hasText: en["conflict.unapplied"] });
  const sceneName = () => page.getByLabel("Scene name");
  const kept = () =>
    page.evaluate((id) => {
      const prefix = `yamakan.keptAside.${id}.`;
      const records = Object.keys(localStorage)
        .filter((k) => k.startsWith(prefix))
        .map((k) => JSON.parse(localStorage.getItem(k) ?? "null"))
        .filter(Boolean)
        .sort((a, b) => b.keptAtMs - a.keptAtMs);
      return records[0] ?? null;
    }, projectId);
  const keptName = async () => (await kept())?.change?.scenes?.[0]?.name;
  const openProject = async (name) => {
    await page
      .getByRole("button", { name: new RegExp(`^${name} Revision`) })
      .click();
  };
  const toStory = async () => {
    await page.getByRole("tab", { name: "Story", exact: true }).click();
    await sceneName().waitFor();
  };
  // A rename on the page that meets another writer's rename of the same scene.
  const conflictingRename = async (mine, theirs) => {
    await page.mouse.move(4, 4);
    await page.mouse.down();
    await sceneName().fill(mine);
    await renameElsewhere(theirs);
    await page.mouse.up();
  };
  const download = async () => {
    const event = page.waitForEvent("download");
    await notice()
      .getByRole("button", { name: en["conflict.download"] })
      .click();
    const file = await event;
    const saved = path.join(root, `kept-${Date.now()}.json`);
    await file.saveAs(saved);
    return JSON.parse(readFileSync(saved, "utf8"));
  };

  // The projects were made through the API after the page loaded: it lists them once reloaded.
  await page.reload();
  await page.waitForFunction(() => location.hash === "");
  await openProject("Recovery");
  await toStory();

  // 1. An unmergeable conflict keeps the change aside, in the page and in this browser.
  await conflictingRename("Mine A", "Theirs 1");
  await notice().waitFor();
  await notice().getByText(en["conflict.howToRecover"]).waitFor();
  assert.equal(await sceneName().inputValue(), "Theirs 1");
  const stored1 = await kept();
  assert.equal(stored1?.change?.scenes?.[0]?.name, "Mine A");
  step(
    "an unmergeable conflict keeps the change aside, shows the current version, and keeps it in this browser",
    {
      editorShows: "Theirs 1",
      keptInBrowser: stored1?.change?.scenes?.[0]?.name,
    },
  );

  // 2. A reload brings it back.
  await page.reload();
  await page.waitForFunction(() => location.hash === "");
  await openProject("Recovery");
  await notice().waitFor();
  await said(en["conflict.restored"]);
  step("a reload brings the kept change back with a message");

  // 3. A second conflict keeps the earlier change and leaves the newer edits as the draft.
  await toStory();
  await conflictingRename("Mine B", "Theirs 2");
  await said(en["conflict.stillKept"]);
  assert.equal(await sceneName().inputValue(), "Mine B");
  assert.equal(await keptName(), "Mine A");
  step(
    "a second conflict keeps the earlier change and the newer edits stay in the editor",
  );

  // 4. Leaving the project, and importing media, are refused until the kept change is handled.
  await openProject("Elsewhere");
  await said(en["conflict.handleFirst"]);
  await page.getByRole("heading", { name: "Recovery", exact: true }).waitFor();
  const assetsBefore = (await head()).assets.length;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  await page.getByLabel(en["assets.import"]).setInputFiles({
    name: "still.png",
    mimeType: "image/png",
    buffer: png,
  });
  // The import's save meets the conflict again and stops it: said, then nothing was added.
  await said(en["conflict.stillKept"]);
  assert.equal((await head()).assets.length, assetsBefore);
  assert.equal(await sceneName().inputValue(), "Mine B");
  step(
    "leaving the project and importing media are refused while the kept change is not handled; the draft stays",
    {
      switchRefused: en["conflict.handleFirst"],
    },
  );

  // 5. The kept change downloads as it was.
  const file1 = await download();
  assert.equal(file1.scenes?.[0]?.name, "Mine A");
  await notice().getByText(en["conflict.downloaded"]).waitFor();
  step(
    "the kept change downloads as it was, and the notice says what to do next",
  );

  // 6. A switch whose save conflicts stays on the project, and the newer change is kept aside.
  await openProject("Elsewhere");
  for (let i = 0; i < 100 && (await keptName()) !== "Mine B"; i++)
    await page.waitForTimeout(100);
  assert.equal(await keptName(), "Mine B");
  // After the save met the conflict and the switch has settled (the toolbar is enabled again):
  // still on the project, with the notice up.
  await page.waitForFunction(
    () =>
      document.querySelector(".toolbar .actions button")?.disabled === false,
  );
  await page.waitForTimeout(500);
  await notice().waitFor();
  assert.deepEqual(
    await page.getByRole("heading", { level: 1 }).allInnerTexts(),
    ["Recovery"],
  );
  step(
    "a switch whose save meets a conflict stays on the project and keeps the newer change aside",
  );

  // 7. A restart of the service and a new page bring the change back.
  await page.close();
  await stopService(service);
  service = await startService();
  // The launch link is used once; a restarted Yamakan is opened with a fresh one, as a person would.
  await writeLaunchLink(workspace, url);
  page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(launch());
  await page.waitForFunction(() => location.hash === "");
  await openProject("Recovery");
  await notice().waitFor();
  await said(en["conflict.restored"]);
  const file2 = await download();
  assert.equal(file2.scenes?.[0]?.name, "Mine B");
  step(
    "a restart of the service and a new page bring the kept change back, and it downloads as it was",
  );

  // 8. The notice reads in Arabic.
  await page.getByRole("button", { name: "العربية" }).click();
  await page.getByRole("alert").getByText(ar["conflict.unapplied"]).waitFor();
  await page.getByRole("alert").getByText(ar["conflict.downloaded"]).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dir), "rtl");
  await page.getByRole("button", { name: "English" }).click();
  step(
    "the notice and its guidance (the change downloaded) read in Arabic, right to left",
  );

  // 9. Closing the notice forgets the change, and the switch then works.
  await notice().getByRole("button", { name: en["conflict.dismiss"] }).click();
  assert.equal(await kept(), null);
  await openProject("Elsewhere");
  await page.getByRole("heading", { name: "Elsewhere", exact: true }).waitFor();
  step(
    "closing the notice forgets the change, and leaving the project then works",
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
    `${JSON.stringify({ task: "edit-recovery", gitHead, dirty, host, outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", passed, blocked, failure, pageErrors, steps }, null, 2)}\n`,
  );
}
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
