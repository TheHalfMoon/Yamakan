import { chromium } from "playwright-core";
import { execFileSync, fork } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
const root = mkdtempSync(join(tmpdir(), "yamakan-browser-"));
const output = resolve(
  process.env.YAMAKAN_E2E_OUTPUT ||
    process.env.DARZAIN_E2E_OUTPUT ||
    "work/browser-e2e",
);
mkdirSync(output, { recursive: true });
const png = join(root, "reference.png"),
  wav = join(root, "music.wav");
const video = join(root, "motion-with-sound.mp4");
const ffmpeg =
  process.env.YAMAKAN_FFMPEG || process.env.DARZAIN_FFMPEG || "ffmpeg";
execFileSync(
  ffmpeg,
  [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360",
    "-frames:v",
    "1",
    "-threads",
    "1",
    png,
  ],
  { windowsHide: true },
);
execFileSync(
  ffmpeg,
  [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:duration=3",
    "-threads",
    "1",
    wav,
  ],
  { windowsHide: true },
);
execFileSync(
  ffmpeg,
  [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=180x320:duration=3:rate=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=660:duration=3",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-c:a",
    "aac",
    "-pix_fmt",
    "yuv420p",
    "-shortest",
    video,
  ],
  { windowsHide: true },
);
const port = 24319,
  url = `http://127.0.0.1:${port}`;
const child = fork(
  fileURLToPath(new URL("../server/main.ts", import.meta.url)),
  [],
  {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: join(root, "workspace"),
      YAMAKAN_PORT: String(port),
    },
    silent: true,
    windowsHide: true,
  },
);
// Release qualification watches the service's network connections.
if (process.env.YAMAKAN_E2E_PID_FILE)
  writeFileSync(process.env.YAMAKAN_E2E_PID_FILE, String(child.pid));
let browser,
  // The page, kept for what a failure shows.
  failurePage = null,
  serverError = "";
child.stderr.on("data", (chunk) => (serverError += String(chunk)));
try {
  await new Promise((resolveReady, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Startup timeout: ${serverError}`)),
      10000,
    );
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("Yamakan is running")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited ${code}: ${serverError}`));
    });
  });
  const { writeLaunchLink } = await import("../core/launch.ts");
  await writeLaunchLink(join(root, "workspace"), url);
  const agent = {
    Authorization: `Bearer ${(await readFile(join(root, "workspace", "token"), "utf8")).trim()}`,
  };
  browser = await chromium.launch({
    channel:
      process.env.YAMAKAN_BROWSER_CHANNEL ||
      process.env.DARZAIN_BROWSER_CHANNEL ||
      "msedge",
    headless: true,
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1050 },
  });
  const page = await context.newPage();
  failurePage = page;
  await page.addInitScript(() => {
    const elements = [];
    Object.defineProperty(window, "__yamakanMedia", { value: elements });
    const create = document.createElement.bind(document);
    document.createElement = (...args) => {
      const element = create(...args);
      if (args[0] === "video") elements.push(element);
      return element;
    };
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(...args) {
        super(...args);
        elements.push(this);
      }
    };
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // YU-030: the project shell's workspaces (Story, Edit, Finish).
  const workspace = async (name) => {
    await page.getByRole("tab", { name, exact: true }).click();
    await page
      .getByRole("tabpanel", { name, exact: true })
      .waitFor({ state: "visible" });
  };
  // Every request any page of the journey makes (the offline gate's
  // browser side: fonts, previews, media): only loopback, in-page data, or
  // the browser's own built-in pages (its download panel, for example).
  const requests = [];
  const offline = (u) =>
    /^(blob|data|about|edge|chrome):/.test(u) ||
    new URL(u).hostname === "127.0.0.1";
  const record = (c) => c.on("request", (r) => requests.push(r.url()));
  record(context);
  // Waveform tiles per page load of the main page (YU-016): a reload starts
  // a fresh in-page tile cache, so repeats are counted within one load.
  let pageLoad = 0;
  const peakTiles = [];
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) pageLoad++;
  });
  page.on("request", (r) => {
    if (r.url().includes("/peaks?"))
      peakTiles.push(`${pageLoad} ${r.url().replace(/[?&]media=[^&]*/, "")}`);
  });
  // Without the launch link the page grants nothing: a fresh browser
  // context sees the locked notice and holds no session.
  const stranger = await browser.newContext();
  record(stranger);
  const strangerPage = await stranger.newPage();
  await strangerPage.goto(url);
  await strangerPage
    .getByRole("status")
    .filter({ hasText: "Open Yamakan with the link it printed" })
    .waitFor();
  assert.deepEqual(await stranger.cookies(), []);
  await stranger.close();
  // The launch link (from the owner-only launch file) starts the session;
  // its secret is removed from the address bar before the editor starts.
  const launchUrl = (await readFile(join(root, "workspace", "launch"), "utf8"))
    .split("\n")[0]
    .trim();
  await page.goto(launchUrl);
  await page.waitForFunction(() => location.hash === "");
  assert.equal(page.url(), `${url}/`);
  await page
    .getByLabel("Project name", { exact: true })
    .fill("Browser verified production");
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "Browser verified production", exact: true })
    .waitFor();
  await page.getByLabel("Import local media").setInputFiles(png);
  await page
    .getByRole("status")
    .filter({ hasText: /Imported \W?reference\.png/ })
    .waitFor();
  await page.getByRole("button", { name: "reference.png image" }).click();
  await page.getByLabel("Import local media").setInputFiles(wav);
  await page
    .getByRole("status")
    .filter({ hasText: /Imported \W?music\.wav/ })
    .waitFor();
  await page.getByRole("button", { name: "music.wav audio" }).click();
  // Scenes are Story's; titles and the timeline are Edit's.
  await workspace("Story");
  await page.getByRole("button", { name: "Add scene", exact: true }).click();
  await page.getByLabel("Focal length (mm)").fill("85");
  await workspace("Edit");
  await page.getByLabel("Title text").fill("Yamakan · Local production");
  await page.getByRole("button", { name: "Add title", exact: true }).click();
  // Exercise adopted editor controls and verify their canonical result, not just clicks.
  await page.getByTitle("reference.png · 00:00:00:00 → 00:00:03:00").click();
  await page.getByLabel("Playhead").fill("1");
  await page.getByTitle("Split clip at playhead (C)").click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Saved revision" })
    .waitFor();
  // YU-016: the audio clip's waveform is drawn from server peak tiles.
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".tl-clip--audio svg path")].some(
      (p) => (p.getAttribute("d") || "").length > 100,
    ),
  );
  const listing = await (
    await page.request.post(`${url}/api/v1/call`, {
      headers: agent,
      data: { name: "yamakan.project.list", arguments: {} },
    })
  ).json();
  const projectId = listing.result[0].id;
  const getProject = async () =>
    (
      await (
        await page.request.post(`${url}/api/v1/call`, {
          headers: agent,
          data: { name: "yamakan.project.open", arguments: { projectId } },
        })
      ).json()
    ).result;
  const saved = await getProject();
  // A page served from another loopback port, opened in the same browser
  // (which holds a valid session cookie), can neither call the API nor
  // load media: it is same-site but not same-origin.
  const image = saved.assets.find((a) => a.kind === "image");
  // The page's session (this tab's own storage; never a cookie).
  const credentials = JSON.parse(
    await page.evaluate(() => sessionStorage.getItem("yamakan.session")),
  );
  assert.deepEqual(await context.cookies(), [], "no cookie is ever set");
  const probe = async ({ target, projectId, assetId, session, media }) => {
    const api = await fetch(`${target}/api/v1/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Yamakan-Session": session,
      },
      body: JSON.stringify({
        name: "yamakan.project.list",
        arguments: {},
      }),
    }).then(
      (r) => `status ${r.status}`,
      () => "blocked",
    );
    const image = await new Promise((done) => {
      const img = document.createElement("img");
      img.onload = () => done("loaded");
      img.onerror = () => done("refused");
      img.src = `${target}/api/v1/projects/${projectId}/assets/${assetId}?media=${media}`;
    });
    return { api, media: image };
  };
  const probeArgs = {
    target: url,
    projectId,
    assetId: image.id,
    session: credentials.session,
    media: credentials.media,
  };
  // Control: from the Yamakan page itself the same requests succeed.
  assert.deepEqual(await page.evaluate(probe, probeArgs), {
    api: "status 200",
    media: "loaded",
  });
  // Every request the neighbour's server receives is recorded: none may
  // carry Yamakan's session, media key or any cookie of Yamakan's.
  const received = [];
  const neighbour = createServer((req, res) => {
    received.push(JSON.stringify({ url: req.url, headers: req.headers }));
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<!doctype html><title>neighbour</title>");
  });
  await new Promise((done) => neighbour.listen(0, "127.0.0.1", done));
  const neighbourUrl = `http://127.0.0.1:${neighbour.address().port}`;
  try {
    const other = await context.newPage();
    await other.goto(`${neighbourUrl}/`);
    // Even holding the real secrets, a page on another port is refused:
    // the session header needs a preflight Yamakan never grants, and media
    // reads from another port are same-site, not same-origin.
    const attempt = await other.evaluate(probe, probeArgs);
    assert.deepEqual(attempt, { api: "blocked", media: "refused" });
    // The neighbour's own requests (a fetch and a navigation).
    await other.evaluate((u) => fetch(`${u}/steal`), neighbourUrl);
    await other.goto(`${neighbourUrl}/again`);
    await other.close();
    assert.ok(received.length >= 3, "the neighbour saw its own requests");
    for (const request of received) {
      assert.ok(!request.includes(credentials.session), request);
      assert.ok(!request.includes(credentials.media), request);
      assert.doesNotMatch(request, /yamakan/i, request);
    }
  } finally {
    neighbour.close();
  }
  // The tool catalog is read with the page's session and shown in place
  // (a new tab would hold no session).
  // Studio opens as a panel of Edit (YU-030).
  await workspace("Edit");
  await page.getByRole("button", { name: "Open Studio", exact: true }).click();
  // P10-01: Studio enabled after Q8–Q10; canvas mounts without forceMount.
  const studio = page.getByTestId("studio-canvas");
  await studio.waitFor();
  assert.equal(await studio.getAttribute("data-studio-enabled"), "true");
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="studio-canvas"]')
        ?.getAttribute("data-studio-status") === "mounted",
    null,
    { timeout: 60000 },
  );
  // Agent tools are in Finish, out of the editing flow.
  await workspace("Finish");
  await page.locator("details.agent-tools > summary").click();
  await page
    .getByRole("button", {
      name: "Show the versioned tool catalog",
      exact: true,
    })
    .click();
  await page
    .locator("pre.catalog")
    .filter({ hasText: "yamakan.project.create" })
    .waitFor();
  await page
    .locator("pre.catalog")
    .filter({ hasText: "yamakan.studio.open" })
    .waitFor();
  // One project in every workspace: Finish reports its own output size.
  assert.match(
    await page.getByTestId("finish-output").innerText(),
    new RegExp(`${saved.width}×${saved.height}`),
  );
  // Keyboard: arrows move between workspaces, Home and End to the ends.
  const selectedTab = () =>
    page.evaluate(
      () =>
        document.querySelector('[role="tab"][aria-selected="true"]')
          ?.textContent,
    );
  // Arrows move focus only; Enter opens the focused workspace.
  const focusedTab = () =>
    page.evaluate(() => document.activeElement?.textContent);
  await page.getByRole("tab", { name: "Finish", exact: true }).focus();
  await page.keyboard.press("Home");
  assert.equal(await focusedTab(), "Create");
  assert.equal(await selectedTab(), "Finish", "focus alone opens nothing");
  await page.keyboard.press("ArrowRight");
  assert.equal(await focusedTab(), "Story");
  await page.keyboard.press("ArrowRight");
  assert.equal(await focusedTab(), "Edit");
  await page.keyboard.press("Enter");
  assert.equal(await selectedTab(), "Edit");
  await page.keyboard.press("End");
  assert.equal(await focusedTab(), "Finish");
  await page.keyboard.press(" ");
  assert.equal(await selectedTab(), "Finish");
  await workspace("Edit");
  const picture = saved.clips.filter((c) =>
    saved.assets.some((a) => a.id === c.assetId && a.kind === "image"),
  );
  assert.deepEqual(
    picture.map((c) => [c.startFrame, c.durationFrames]),
    [
      [0, 30],
      [30, 60],
    ],
  );
  await page.getByTitle("reference.png · 00:00:00:00 → 00:00:01:00").click();
  await page.getByTitle("Lock track (Alt+L)").first().click();
  await page.keyboard.press("Control+d");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Saved revision" })
    .waitFor();
  assert.equal(
    (await getProject()).clips.length,
    4,
    "Locked duplication must not add a clip",
  );
  await page.getByTitle("Unlock track (Alt+L)").first().click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Saved revision" })
    .waitFor();
  // YU-015: a finished gesture commits on its own, as one batch of typed
  // operations, without Save; the next one moves the head again.
  for (const [titled, muted] of [
    ["Mute track (Alt+M)", true],
    ["Unmute track (Alt+M)", false],
  ]) {
    // Nothing pending first, so the next revision is this gesture's.
    await page.getByTestId("shell-unsaved").waitFor({ state: "detached" });
    await page.waitForTimeout(600);
    const before = await getProject();
    await page.getByTitle(titled).first().click();
    const deadline = Date.now() + 15_000;
    let after = before;
    while (after.revision === before.revision && Date.now() < deadline) {
      await page.waitForTimeout(200);
      after = await getProject();
    }
    assert.equal(
      after.revision,
      before.revision + 1,
      `${titled} committed as one revision`,
    );
    assert.equal(after.tracks[0].muted, muted);
    assert.equal(after.clips.length, before.clips.length);
  }
  // P10-02 Animation: the clip animation panel (behind its flag) → local undo/redo → persist.
  await page.getByTitle("reference.png · 00:00:00:00 → 00:00:01:00").click();
  await page.getByTestId("clip-animation-panel").waitFor({ timeout: 15000 });
  await page.locator("#anim-start-opacity").fill("0.2");
  await page.locator("#anim-end-opacity").fill("0.8");
  await page
    .getByRole("button", { name: "Apply opacity keyframes", exact: true })
    .click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Saved revision" })
    .waitFor();
  {
    const undone = await getProject();
    const clip = undone.clips.find(
      (c) =>
        undone.assets.some(
          (a) => a.id === c.assetId && a.name === "reference.png",
        ) && c.startFrame === 0,
    );
    assert.ok(clip, "reference.png clip present after undo-save");
    assert.equal(
      clip.animation,
      undefined,
      "Undo before save must not persist animation",
    );
  }
  await page.getByTitle("reference.png · 00:00:00:00 → 00:00:01:00").click();
  await page.locator("#anim-start-opacity").fill("0.2");
  await page.locator("#anim-end-opacity").fill("0.8");
  await page
    .getByRole("button", { name: "Apply opacity keyframes", exact: true })
    .click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Saved revision" })
    .waitFor();
  {
    const afterAnim = await getProject();
    const animClip = afterAnim.clips.find(
      (c) =>
        afterAnim.assets.some(
          (a) => a.id === c.assetId && a.name === "reference.png",
        ) &&
        c.startFrame === 0 &&
        c.animation?.opacity?.keys?.length >= 2,
    );
    assert.ok(animClip, "Redo+save must persist opacity keyframes");
    assert.equal(animClip.animation.opacity.keys[0].value, 0.2);
    assert.equal(animClip.animation.opacity.keys.at(-1).value, 0.8);
  }
  // YU-020 Transform: a bounded control → undo/redo → persist as a
  // versioned effect in thousandths.
  await page.getByTitle("reference.png · 00:00:00:00 → 00:00:01:00").click();
  await page.getByTestId("clip-transform-panel").waitFor({ timeout: 15000 });
  await page.getByTestId("transform-scale").fill("50");
  await page.getByTestId("transform-scale").press("Enter");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  assert.equal(await page.getByTestId("transform-scale").inputValue(), "100");
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  assert.equal(await page.getByTestId("transform-scale").inputValue(), "50");
  // Opacity back to 1: the parity check below compares the interactive
  // canvas (picture, position and fit; it draws no animated opacity) with
  // the reference render, so it then checks the transform's interactive
  // subset (scale about the centre) against the export's own placement.
  await page.locator("#anim-start-opacity").fill("1");
  await page.locator("#anim-end-opacity").fill("1");
  await page
    .getByRole("button", { name: "Apply opacity keyframes", exact: true })
    .click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Saved revision" })
    .waitFor();
  {
    const saved = await getProject();
    const clip = saved.clips.find(
      (c) =>
        saved.assets.some(
          (a) => a.id === c.assetId && a.name === "reference.png",
        ) && c.startFrame === 0,
    );
    assert.deepEqual(
      clip?.effects,
      [
        {
          type: "transform",
          version: 1,
          scale: 500,
          offsetX: 0,
          offsetY: 0,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      ],
      "the transform persists as a versioned effect",
    );
  }
  // Reference preview: the saved revision's frame, rendered by the export's
  // plan compiler, and marked stale while the unlock is unsaved.
  await page.getByTitle("Lock track (Alt+L)").first().click();
  await page.getByTitle("Unlock track (Alt+L)").first().click();
  await page.getByText(/Stale: save to include your latest edits/).waitFor();
  await page.waitForFunction(
    () => {
      const img = document.querySelector(".reference img");
      return (
        img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0
      );
    },
    null,
    { timeout: 60000 },
  );
  const referenceSrc = await page
    .locator(".reference img")
    .getAttribute("data-src");
  // data-src carries no media key: the agent reads it with its own token.
  assert.doesNotMatch(referenceSrc, /media=/);
  const referenceResponse = await page.request.get(
    new URL(referenceSrc, url).href,
    { headers: agent },
  );
  assert.equal(referenceResponse.ok(), true);
  assert.equal(referenceResponse.headers()["content-type"], "image/png");
  const referencePlanHash = referenceResponse.headers()["x-plan-hash"];
  assert.match(referencePlanHash, /^[a-f0-9]{64}$/);
  // YU-018 parity on the supported subset, sampled at one playhead (so
  // picture, position and fit; trims, retime and cuts are the plan's and
  // the player's own tests): away from the title (the bottom band, an
  // approximation), the canvas shows the same picture in the same place as
  // the reference render at that playhead. Compared as
  // block means (an 8x4 grid over the top two thirds), which the export's
  // 4:2:0 chroma and the browser's scaling leave alone; a control (the
  // reference against itself moved by one block) shows the measure can fail.
  const parityBlocks = await page.evaluate(() => {
    const img = document.querySelector(".reference img");
    const canvas = document.querySelector("section.preview canvas");
    const W = 320;
    const H = 180;
    const blocks = (source, shift = 0) => {
      const scratch = document.createElement("canvas");
      scratch.width = W;
      scratch.height = H;
      const ctx = scratch.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(source, shift, 0, W, H);
      const d = ctx.getImageData(0, 0, W, H).data;
      const out = [];
      for (let by = 0; by < 4; by++)
        for (let bx = 0; bx < 8; bx++) {
          const sum = [0, 0, 0];
          for (let y = by * 30; y < by * 30 + 30; y++)
            for (let x = bx * 40; x < bx * 40 + 40; x++)
              for (let c = 0; c < 3; c++) sum[c] += d[(y * W + x) * 4 + c];
          out.push(sum.map((v) => v / 1200));
        }
      return out;
    };
    const diff = (a, b) => {
      let worst = 0;
      let total = 0;
      for (let i = 0; i < a.length; i++)
        for (let c = 0; c < 3; c++) {
          const d = Math.abs(a[i][c] - b[i][c]);
          worst = Math.max(worst, d);
          total += d;
        }
      return { mean: total / (a.length * 3), worst };
    };
    const reference = blocks(img);
    return {
      canvas: diff(reference, blocks(canvas)),
      control: diff(reference, blocks(img, 40)),
    };
  });
  assert.ok(
    parityBlocks.canvas.mean < 6 && parityBlocks.canvas.worst < 20,
    `canvas and reference differ: ${JSON.stringify(parityBlocks.canvas)}`,
  );
  assert.ok(
    parityBlocks.control.mean > parityBlocks.canvas.mean * 2,
    `the measure tells a shifted picture apart: ${JSON.stringify(parityBlocks)}`,
  );
  // YU-018: the canvas preview says what it only approximates (this
  // timeline has a title, drawn with browser fonts).
  const parity = page.getByTestId("preview-parity");
  assert.equal(await parity.getAttribute("data-exact"), "false");
  assert.match(
    (await parity.getAttribute("data-approximations")) || "",
    /titleFont/,
  );
  // Rapid scrubbing asks for no frame until the playhead rests.
  const frameRequests = [];
  const countFrames = (r) => {
    if (/\/preview\?.*kind=frame/.test(r.url())) frameRequests.push(r.url());
  };
  page.on("request", countFrames);
  for (let i = 0; i < 12; i++) {
    await page.getByLabel("Playhead").fill(i % 2 ? "1" : "0");
    await page.waitForTimeout(40);
  }
  // ...and comes to rest on a frame not shown before (frame 21).
  await page.getByLabel("Playhead").fill("0.7");
  await page.waitForTimeout(900);
  page.off("request", countFrames);
  assert.ok(
    frameRequests.length >= 1 && frameRequests.length <= 2,
    `rapid scrubs asked for ${frameRequests.length} frames`,
  );
  // A frame the service cannot render (here: its title fonts are missing)
  // says why, and is not asked for again.
  let refused = 0;
  await page.route(/\/preview\?.*kind=frame/, (route) => {
    refused++;
    return route.fulfill({
      status: 501,
      contentType: "application/json",
      body: JSON.stringify({
        apiVersion: 1,
        error: {
          code: "CAPABILITY_UNAVAILABLE",
          message: "A pinned title font could not be read.",
          retryable: false,
        },
      }),
    });
  });
  // A frame not asked for before (frame 15).
  await page.getByLabel("Playhead").fill("0.5");
  await page
    .locator(".reference [role=alert]")
    .filter({ hasText: "A pinned title font could not be read." })
    .waitFor();
  await page.waitForTimeout(2500);
  assert.equal(refused, 1, "an unrenderable frame is not retried");
  await page.unroute(/\/preview\?.*kind=frame/);
  // Once the service can render it again, coming back to that frame shows
  // it: the earlier failure does not stick.
  await page.getByLabel("Playhead").fill("1");
  await page.waitForTimeout(600);
  await page.getByLabel("Playhead").fill("0.5");
  await page.waitForFunction(
    () =>
      document.querySelector(".reference img")?.getAttribute("data-state") ===
        "ready" &&
      /start=15(&|$)/.test(
        document.querySelector(".reference img")?.getAttribute("data-src") ||
          "",
      ) &&
      !document.querySelector(".reference [role=alert]"),
    null,
    { timeout: 60000 },
  );
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await page.getByRole("button", { name: "Export video", exact: true }).click();
  const link = page.getByRole("link", { name: "Download MP4" });
  await link.waitFor({ timeout: 60000 });
  const response = await page.request.get(
    new URL(await link.getAttribute("href"), url).href,
  );
  assert.equal(response.ok(), true);
  const bytes = await response.body();
  writeFileSync(join(output, "yamakan-browser-workflow.mp4"), bytes);
  await page.screenshot({
    path: join(output, "yamakan-workspace.png"),
    fullPage: true,
  });
  // The workspace chosen last is kept across a reload (Finish, not the
  // default).
  await workspace("Finish");
  await page.reload();
  await page
    .getByRole("button", { name: /Browser verified production Revision/ })
    .click();
  assert.equal(
    await page
      .getByRole("tab", { name: "Finish", exact: true })
      .getAttribute("aria-selected"),
    "true",
  );
  await workspace("Story");
  await page.getByLabel("Focal length (mm)").waitFor();
  assert.equal(await page.getByLabel("Focal length (mm)").inputValue(), "85");
  assert.equal((await getProject()).clips.length, 4);
  // MPR-302: the production plan is on the Story workspace without opening anything: nine stages,
  // Start (from the keyboard) makes the project's run, and the brief is the step to act on.
  const plan = page.getByTestId("production-plan");
  await plan.waitFor();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="production-plan"]')
        ?.getAttribute("data-plan-status") === "none",
  );
  assert.equal(await page.locator('[data-testid^="plan-stage-"]').count(), 9);
  await page.getByTestId("plan-start").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () =>
      (
        document
          .querySelector('[data-testid="production-plan"]')
          ?.getAttribute("data-plan-run") ?? ""
      ).length > 10,
  );
  assert.equal(
    await page.getByTestId("plan-stage-brief").getAttribute("aria-current"),
    "step",
  );
  // Switching projects autosaves dirty creative work before replacing the editor.
  await page.getByLabel("Scene name").fill("Preserved on switch");
  await page.getByLabel("Project name", { exact: true }).fill("Second project");
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "Second project", exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: /Browser verified production Revision/ })
    .click();
  assert.equal(
    await page.getByLabel("Scene name").inputValue(),
    "Preserved on switch",
  );
  // Moving between workspaces keeps an unsaved edit (nothing unmounts).
  await page.getByLabel("Scene name").fill("Kept across workspaces");
  await workspace("Finish");
  await workspace("Edit");
  assert.equal(
    await page.getByTestId("shell-unsaved").isVisible(),
    true,
    "the shell shows the unsaved edit from every workspace",
  );
  await workspace("Story");
  assert.equal(
    await page.getByLabel("Scene name").inputValue(),
    "Kept across workspaces",
  );
  await page.getByLabel("Scene name").fill("Preserved on switch");
  await workspace("Edit");
  // Operate through the same real agent API to layer audio on two tracks and
  // add a portrait video with embedded sound, then verify preview media.
  const imported = await (
    await page.request.post(`${url}/api/v1/projects/${projectId}/assets`, {
      headers: { ...agent, "X-Asset-Name": "motion-with-sound.mp4" },
      data: await readFile(video),
    })
  ).json();
  assert.ok(imported.asset, "Video import must succeed");
  const changed = imported.project,
    originalAudio = changed.clips.find((c) =>
      changed.assets.some((a) => a.id === c.assetId && a.kind === "audio"),
    );
  const pictureTrack = changed.tracks.find((t) => t.kind === "video");
  assert.ok(pictureTrack, "Picture track must exist");
  const layeredAudioTrack = {
    id: crypto.randomUUID(),
    name: "Layer",
    kind: "audio",
    muted: false,
    locked: false,
  };
  changed.tracks.push(layeredAudioTrack);
  changed.clips.push({
    ...originalAudio,
    id: crypto.randomUUID(),
    trackId: layeredAudioTrack.id,
    sourceFrame: 30,
    durationFrames: 60,
  });
  // Still-image clips on the picture track would overlap a video at t=0.
  changed.clips = changed.clips.filter(
    (c) =>
      !changed.assets.some((a) => a.id === c.assetId && a.kind === "image"),
  );
  changed.clips.push({
    id: crypto.randomUUID(),
    trackId: pictureTrack.id,
    assetId: imported.asset.id,
    startFrame: 0,
    durationFrames: 90,
    sourceFrame: 0,
    title: null,
    sound: {
      enabled: true,
      gainDb: 0,
      fadeInFrames: 0,
      fadeOutFrames: 0,
    },
  });
  const changedResponse = await page.request.post(`${url}/api/v1/call`, {
    headers: agent,
    data: {
      name: "yamakan.project.save",
      arguments: { project: changed, expectedRevision: changed.revision },
    },
  });
  assert.equal(changedResponse.ok(), true);
  await page.reload();
  await page
    .getByRole("button", { name: /Browser verified production Revision/ })
    .click();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForFunction(
    () =>
      window.__yamakanMedia.filter(
        (e) => e instanceof HTMLAudioElement && e.getAttribute("src"),
      ).length === 2 &&
      window.__yamakanMedia.some(
        (e) =>
          e instanceof HTMLVideoElement && e.getAttribute("src") && e.muted,
      ),
  );
  await page.waitForFunction(() =>
    window.__yamakanMedia
      .filter((e) => e instanceof HTMLAudioElement && e.getAttribute("src"))
      .every((e) => e.readyState >= 2),
  );
  await page.waitForTimeout(350);
  const audioTimes = await page.evaluate(() =>
    window.__yamakanMedia
      .filter((e) => e instanceof HTMLAudioElement && e.getAttribute("src"))
      .map((e) => e.currentTime)
      .sort((a, b) => a - b),
  );
  assert.ok(
    Math.abs(audioTimes[1] - audioTimes[0] - 1) < 0.3,
    "Overlapping clips must keep independent source offsets",
  );
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  // YU-017: the portrait video gets an edit proxy, and the preview plays it
  // once ready; switched off, the preview plays the original again.
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="proxy-status"]')
        ?.getAttribute("data-proxies-ready") === "1",
    null,
    { timeout: 120000 },
  );
  await page.waitForFunction(() =>
    window.__yamakanMedia.some(
      (e) =>
        e instanceof HTMLVideoElement &&
        (e.getAttribute("src") || "").includes("/proxy?"),
    ),
  );
  await page.getByTestId("proxy-toggle").uncheck();
  await page.waitForFunction(() =>
    window.__yamakanMedia.some(
      (e) =>
        e instanceof HTMLVideoElement &&
        /\/assets\/[^/]+\?/.test(e.getAttribute("src") || ""),
    ),
  );
  await page.getByTestId("proxy-toggle").check();
  const beforeRestore = await getProject();
  const historyButton = page
    .locator(".project-list > div")
    .filter({
      has: page.getByRole("button", {
        name: /Browser verified production Revision/,
      }),
    })
    .getByRole("button", { name: "History & recovery" });
  await historyButton.click();
  await page
    .getByRole("button", {
      name: `Restore revision ${saved.revision}`,
      exact: true,
    })
    .click();
  await page
    .getByRole("status")
    .filter({ hasText: /Opened \W?Browser verified production/ })
    .waitFor();
  const restored = await getProject();
  assert.equal(restored.revision, beforeRestore.revision + 1);
  assert.equal(restored.clips.length, saved.clips.length);
  assert.equal(restored.assets.length, saved.assets.length);
  await workspace("Story");
  await page
    .getByLabel("Scene name")
    .fill("Unsaved draft retained during recovery");
  // Corrupt the committed head pointer through an independent SQLite
  // connection while the editor holds a dirty draft, then recover through UI.
  // The pointer now names another project's snapshot; every revision of this
  // project stays intact, so the latest revision remains restorable.
  const db = new DatabaseSync(join(root, "workspace", "workspace.sqlite"));
  db.prepare(
    "UPDATE projects SET snapshot_hash = (SELECT snapshot_hash FROM projects WHERE project_id != ? LIMIT 1) WHERE project_id = ?",
  ).run(projectId, projectId);
  db.close();
  await page
    .locator(".project-list > div")
    .filter({
      has: page.getByRole("button", {
        name: /Browser verified production Revision/,
      }),
    })
    .getByRole("button", { name: "History & recovery" })
    .click();
  await page
    .getByText("The current project cannot be verified.", { exact: false })
    .waitFor();
  assert.equal(
    await page
      .getByRole("button", {
        name: `Restore revision ${restored.revision}`,
        exact: true,
      })
      .isDisabled(),
    true,
  );
  const draftEvent = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download unsaved draft", exact: true })
    .click();
  const draft = await draftEvent;
  await draft.saveAs(join(output, "unsaved-draft.json"));
  const draftProject = JSON.parse(
    await readFile(join(output, "unsaved-draft.json"), "utf8"),
  );
  assert.equal(
    draftProject.scenes[0].name,
    "Unsaved draft retained during recovery",
  );
  await page.screenshot({
    path: join(output, "yamakan-recovery.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", {
      name: `Restore revision ${restored.revision}`,
      exact: true,
    })
    .click();
  await page
    .getByRole("heading", { name: "Browser verified production", exact: true })
    .waitFor();
  await page
    .getByRole("status")
    .filter({ hasText: `revision ${restored.revision + 1}.` })
    .waitFor();
  assert.equal((await getProject()).revision, restored.revision + 1);
  // YU-024 Captions: import an SRT in Finish, edit a cue, save, burn it in;
  // each is a revision the editor's draft follows, so the next save works.
  {
    const apiCall = async (name, args) =>
      (
        await (
          await page.request.post(`${url}/api/v1/call`, {
            headers: agent,
            data: { name, arguments: args },
          })
        ).json()
      ).result;
    await workspace("Finish");
    await page.getByTestId("captions-panel").waitFor();
    await page.getByTestId("captions-file").setInputFiles({
      name: "bilingual.srt",
      mimeType: "application/x-subrip",
      buffer: Buffer.from(
        "1\r\n00:00:00,200 --> 00:00:00,800\r\nمرحبا\r\n\r\n2\r\n00:00:01,000 --> 00:00:01,600\r\n<i>Hello</i>\r\n",
        "utf8",
      ),
    });
    await page.getByTestId("captions-editor").waitFor({ timeout: 15000 });
    // An edit can be discarded: the saved text comes back, Save is off.
    await page.getByTestId("captions-text").nth(1).fill("Thrown away");
    await page
      .getByRole("button", { name: "Discard edits", exact: true })
      .click();
    assert.equal(
      await page.getByTestId("captions-text").nth(1).inputValue(),
      "Hello",
    );
    assert.equal(await page.getByTestId("captions-save").isDisabled(), true);
    await page.getByTestId("captions-text").nth(1).fill("Hello, edited");
    await page.getByTestId("captions-save").click();
    // Saved: the draft is cleared (Save disabled) and nothing is busy.
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captions-save"]')
          ?.hasAttribute("disabled") === true &&
        !document
          .querySelector('[data-testid="captions-burn-in"]')
          ?.hasAttribute("disabled"),
    );
    // The box shows the saved track, so it ticks once the save lands.
    // A successful save reports nothing amiss.
    assert.equal(await page.getByTestId("captions-error").count(), 0);
    await page.getByTestId("captions-burn-in").click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="captions-burn-in"]')?.checked ===
          true &&
        !document
          .querySelector('[data-testid="captions-burn-in"]')
          ?.hasAttribute("disabled"),
    );
    assert.equal(await page.getByTestId("captions-error").count(), 0);
    const docs = await apiCall("yamakan.document.list", { projectId });
    const ref = docs.find((d) => d.kind === "captions");
    assert.ok(ref, "the caption track is a document of the project");
    const track = await apiCall("yamakan.document.get", {
      projectId,
      documentId: ref.id,
    });
    assert.equal(track.content.burnIn, true);
    assert.deepEqual(
      track.content.cues.map((c) => c.text),
      ["مرحبا", "Hello, edited"],
    );
    assert.match(track.content.source.text, /<i>Hello<\/i>/);
    const srt = await apiCall("yamakan.captions.export", {
      projectId,
      documentId: ref.id,
      format: "srt",
    });
    assert.match(srt.text, /00:00:01,000 --> 00:00:01,600\nHello, edited/);
    // Back where the flow was (the scene controls are in Story).
    await workspace("Story");
  }
  // Arabic interface: right-to-left page, Arabic labels, left-to-right
  // timeline; translated choices still store canonical values; remembered
  // across a reload; then back to English. The switch is named by its
  // visible text (the other language).
  await page.getByRole("button", { name: "العربية", exact: true }).click();
  await page.waitForFunction(
    () =>
      document.documentElement.dir === "rtl" &&
      document.documentElement.lang === "ar",
  );
  assert.equal(
    await page.locator("section.timeline").getAttribute("dir"),
    "ltr",
  );
  await page.getByLabel("حجم اللقطة").first().selectOption({ label: "قريبة" });
  await page.getByRole("button", { name: "حفظ", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "حُفظت المراجعة" })
    .waitFor();
  assert.equal((await getProject()).scenes[0].camera.shotScale, "close");
  // Right to left, the next workspace is to the left.
  await page.getByRole("tab", { name: "القصة", exact: true }).focus();
  await page.keyboard.press("ArrowLeft");
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "التحرير",
  );
  await page.keyboard.press("ArrowRight");
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "القصة",
  );
  await page.screenshot({ path: join(output, "arabic-interface.png") });
  // Keyboard only, right to left: Tab reaches the Arabic backup button and
  // Enter runs it.
  let reached = false;
  for (let i = 0; i < 200 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(
      () => document.activeElement?.textContent === "إنشاء نسخة احتياطية الآن",
    );
  }
  assert.ok(reached, "the backup button is reachable by keyboard");
  await page.keyboard.press("Enter");
  await page
    .getByRole("status")
    .filter({ hasText: "أُنشئت النسخة الاحتياطية." })
    .waitFor({ timeout: 60000 });
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dir === "rtl");
  await page.getByRole("button", { name: "English", exact: true }).click();
  await page.waitForFunction(
    () =>
      document.documentElement.dir === "ltr" &&
      document.documentElement.lang === "en",
  );
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .waitFor();
  // Workspace backup, then restore into a new folder, by keyboard only.
  const backupButton = page.getByRole("button", {
    name: "Back up now",
    exact: true,
  });
  await backupButton.focus();
  await page.keyboard.press("Enter");
  await page
    .getByRole("status")
    .filter({ hasText: "Backup created." })
    .waitFor({ timeout: 60000 });
  const restoreButton = page
    .getByRole("button", { name: "Restore to a new folder", exact: true })
    .first();
  await restoreButton.focus();
  await page.keyboard.press("Enter");
  await page
    .getByRole("status")
    .filter({ hasText: "Restored into a new workspace folder" })
    .waitFor({ timeout: 60000 });
  const restoredFolders = join(root, "workspace-recovery", "restored");
  const [restoredRoot] = await readdir(restoredFolders);
  const restoreReceipt = JSON.parse(
    await readFile(join(restoredFolders, restoredRoot, "restore.json"), "utf8"),
  );
  const head = await getProject();
  assert.deepEqual(
    restoreReceipt.projects.find((p) => p.projectId === head.id)?.revision,
    head.revision,
  );
  assert.deepEqual(restoreReceipt.quarantined, []);
  // Rollback (YU-030): ?shell=classic shows the prior two-tab shell.
  await page.goto(`${url}/?shell=classic`);
  await page
    .getByRole("button", { name: "Agent tools", exact: true })
    .waitFor();
  assert.equal(await page.getByRole("tablist").count(), 0);
  await page.goto(`${url}/`);
  await page.getByRole("tablist").waitFor();
  assert.deepEqual(errors, []);
  const external = requests.filter((u) => !offline(u));
  assert.deepEqual(external, [], "every page request stays on this machine");
  // Every edit, save and restore above redrew the timeline; within a page
  // load each waveform tile was still fetched once (reused by content hash).
  assert.ok(peakTiles.length > 0, "waveforms come from peak tiles");
  assert.equal(
    new Set(peakTiles).size,
    peakTiles.length,
    `no waveform tile is fetched twice in one page load: ${peakTiles.join(", ")}`,
  );
  const receipt = {
    runtime:
      process.env.YAMAKAN_BROWSER_CHANNEL ||
      process.env.DARZAIN_BROWSER_CHANNEL ||
      "Microsoft Edge",
    fixture: "FFmpeg test pattern and sine audio; not AI generation",
    steps: [
      "project create",
      "image import",
      "audio import",
      "timeline add",
      "scene camera edit",
      "title",
      "split at one second",
      "locked duplicate rejection",
      "save",
      "preview",
      "reference preview frame (plan-compiled) with stale notice",
      "Arabic interface (RTL page, LTR timeline, remembered across reload)",
      "workspace backup and restore into a new folder (keyboard)",
      "launch link required for a session; secret removed from the address bar",
      "another loopback port cannot call the API or load media",
      "keyboard-only Arabic (RTL) backup",
      "tool catalog shown with the page session",
      "export",
      "download",
      "reload",
      "reopen",
      "autosave on project switch",
      "video import via agent API",
      "independent overlapping audio",
      "embedded video audio muted",
      "restore older revision through UI",
      "detect corrupt committed head pointer",
      "recover project through UI",
      "download unsaved draft before restoring corrupt open project",
    ],
    focalLengthMm: 85,
    clipsAfterSplit: 4,
    overlappingAudioOffsets: audioTimes,
    referencePlanHash,
    pageErrors: errors,
    pageRequests: requests.length,
    peakTileRequests: peakTiles.length,
    externalPageRequests: requests.filter((u) => !offline(u)).length,
    artifactBytes: bytes.length,
  };
  writeFileSync(join(output, "receipt.json"), JSON.stringify(receipt, null, 2));
  console.log(receipt);
} catch (e) {
  // A failed wait says only what it waited for: the page's status lines and a picture of it say
  // what it showed instead (kept with the run's other browser files).
  if (failurePage) {
    // Each is bounded and tried on its own, so a stuck or closed page costs seconds, not the job.
    const within = (work) =>
      Promise.race([
        work,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timed out")), 10_000).unref(),
        ),
      ]);
    try {
      console.error(
        "Status lines when the run failed:",
        JSON.stringify(
          await within(failurePage.getByRole("status").allInnerTexts()),
          null,
          2,
        ),
      );
    } catch {
      // The page may be gone; the error below still says what failed.
    }
    try {
      await failurePage.screenshot({
        path: join(output, "failure.png"),
        fullPage: true,
        timeout: 10_000,
      });
    } catch {
      // As above.
    }
  }
  throw e;
} finally {
  await browser?.close();
  if (child.exitCode === null) {
    const exited = once(child, "exit");
    child.send("shutdown");
    await exited;
  }
}
