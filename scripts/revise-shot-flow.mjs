/**
 * MPR-104, part b, for scripts/qualify-revise-shot-screens.mjs: revising a story shot from its card,
 * in a real browser against the real service, with a stand-in for the Kaggle CLI
 * (scripts/fixtures/fake-kaggle.mjs). No network, no quota, no model. A run is of CogVideoX-2b, the
 * one recipe offered since Wan was withdrawn on 2026-11-29; a take of Wan is begun from as a take
 * whose model is no longer offered. The video the stand-in hands back is a test pattern made here.
 */
import { execFileSync, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { ProjectStore } from "../core/store.ts";
import { JobSupervisor } from "../core/jobs.ts";
import { Scopes, execute } from "../core/command/registry.ts";
import { KAGGLE_RECIPES, kaggleRecipeOf } from "../core/engines/kaggle.ts";
import { sha256Hex } from "../core/hash/canonical.ts";
import { mediaTools } from "../core/process/workers.ts";
import { translate } from "../src/i18n.ts";

const FRAME = 23_520_000;
const PROMPT = "A red kite over the roofs at dusk.";
const USERNAME = "someone";
const cog = KAGGLE_RECIPES.find((r) => r.id === "kaggle-cogvideox-2b");
const wanStill = KAGGLE_RECIPES.find(
  (r) => r.id === "kaggle-wan22-ti2v-5b-first-frame",
);

/** What stops part b on this host before it starts, or null. */
export function standIn(root) {
  const program = join(
    root,
    process.platform === "win32" ? "fake-kaggle.exe" : "fake-kaggle",
  );
  if (process.platform === "win32") {
    const csc = join(
      process.env.WINDIR ?? "C:\\Windows",
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe",
    );
    const source = join(root, "fake-kaggle.cs");
    writeFileSync(
      source,
      `using System; using System.Diagnostics; using System.Linq;
class P { static int Main(string[] a) {
  var s = new ProcessStartInfo(Environment.GetEnvironmentVariable("KAGGLE_FAKE_NODE"));
  s.Arguments = "\\"" + Environment.GetEnvironmentVariable("KAGGLE_FAKE_SCRIPT") + "\\" " + string.Join(" ", a.Select(x => "\\"" + x + "\\""));
  s.UseShellExecute = false; s.RedirectStandardOutput = true; s.RedirectStandardError = true;
  var p = Process.Start(s);
  var e = p.StandardError.ReadToEndAsync();
  Console.Out.Write(p.StandardOutput.ReadToEnd());
  Console.Error.Write(e.Result);
  p.WaitForExit();
  return p.ExitCode;
} }`,
    );
    try {
      execFileSync(csc, ["/nologo", `/out:${program}`, source], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      return { blocked: "The C# compiler the stand-in needs is not here." };
    }
  } else {
    writeFileSync(
      program,
      '#!/bin/sh\nexec "$KAGGLE_FAKE_NODE" "$KAGGLE_FAKE_SCRIPT" "$@"\n',
    );
    chmodSync(program, 0o755);
  }
  // A test pattern as long as the recipe makes, longer than the shot.
  const file = join(root, "made.mp4");
  try {
    execFileSync(
      mediaTools().ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=72x48:rate=${cog.fps}:duration=${cog.frames / cog.fps}`,
        "-frames:v",
        String(cog.frames),
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        file,
      ],
      { windowsHide: true },
    );
  } catch {
    return { blocked: "FFmpeg could not make the stand-in's video here." };
  }
  return {
    program,
    video: {
      file,
      output: cog.output,
      frames: cog.frames,
      sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    },
  };
}

// A project with one story: a shot whose take was made with CogVideoX, one whose take was made
// with Wan from a still, and one whose take has no record.
async function seed(workspace) {
  const store = new ProjectStore(workspace);
  await store.initialize();
  const queue = new JobSupervisor(store);
  const ctx = {
    store,
    queue,
    principal: { id: "browser-ui", scopes: new Set(Scopes) },
  };
  const call = async (operation, parameters) =>
    (await execute(ctx, operation, parameters)).result;
  const projectId = (await call("yamakan.project.create", { name: "Revise" }))
    .id;
  const head = async () =>
    (await call("yamakan.project.open", { projectId })).revision;
  const video = async (name, kind = "video") => {
    const bytes = Buffer.from(name.padEnd(10).slice(0, 10));
    const extension = kind === "video" ? "mp4" : "png";
    const asset = {
      id: randomUUID(),
      name: `${name}.${extension}`,
      kind,
      hash: sha256Hex(bytes),
      extension,
      bytes: 10,
      durationFrames: kind === "video" ? 300 : 1,
      width: 72,
      height: 48,
      hasAudio: false,
    };
    const folder = join(workspace, "projects", projectId, "assets");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${asset.hash}.${extension}`), bytes);
    await store.attachAsset(projectId, asset, (db) => {
      db.prepare(
        "INSERT INTO asset_objects(project_id, digest, byte_length, state, generation) VALUES (?, ?, 10, 'ready', 1)",
      ).run(projectId, asset.hash);
      db.prepare(
        "INSERT INTO asset_versions(version_id, project_id, digest, probe) VALUES (?, ?, ?, '{}')",
      ).run(asset.id, projectId, asset.hash);
    });
    return asset;
  };
  const kite = await video("kite");
  const still = await video("still", "image");
  const fromStill = await video("fromstill");
  const plain = await video("plain");
  const documentId = randomUUID();
  const shots = {
    kite: randomUUID(),
    still: randomUUID(),
    plain: randomUUID(),
    full: randomUUID(),
  };
  const ledger = queue.generationLedger();
  const made = (asset, of, recipe, over = {}) => {
    const row = {
      generationId: randomUUID(),
      projectId,
      recipe: kaggleRecipeOf(recipe),
      prompt: PROMPT,
      seed: 7,
      width: recipe.width,
      height: recipe.height,
      // As the page asks for it, in this project's 30 frames a second.
      durationFrames: Math.floor((recipe.frames / recipe.fps) * 30),
      firstFrameAssetId: null,
      inputs: [],
      target: { documentId, shotId: of },
      executionRef: "run",
      phase: "sent",
      startedAt: Date.parse("2026-11-28T06:00:00Z"),
      endedAt: Date.parse("2026-11-28T06:20:00Z"),
      state: "succeeded",
      diagnostic: null,
      videoSha256: asset.hash,
      importedAt: Date.parse("2026-11-28T06:21:00Z"),
      cancelled: false,
      // Brought in and finished with, as one whose take is kept is.
      dismissed: true,
      ...over,
    };
    row.imported = {
      assetId: asset.id,
      lineage: {
        outputHash: asset.hash,
        inputs: row.inputs,
        recipeId: row.recipe.id,
        recipeHash: row.recipe.hash,
        modelManifestHash: row.recipe.modelManifestHash,
        seed: row.seed,
        promptHash: sha256Hex(PROMPT),
      },
    };
    ledger.begin(row);
    ledger.update(row.generationId, { state: row.state });
    return row;
  };
  const takes = {
    kite: { id: randomUUID(), assetId: kite.id, sourceStartTicks: 0 },
    still: { id: randomUUID(), assetId: fromStill.id, sourceStartTicks: 0 },
    plain: { id: randomUUID(), assetId: plain.id, sourceStartTicks: 0 },
  };
  // The most takes a shot may hold, the first of them made with CogVideoX.
  const fullTakes = Array.from({ length: 8 }, () => ({
    id: randomUUID(),
    assetId: kite.id,
    sourceStartTicks: 0,
  }));
  const shot = (id, name, take, more = []) => ({
    id,
    name,
    durationTicks: 60 * FRAME,
    notes: "",
    referencePacks: [],
    takes: [take, ...more],
    selectedTakeId: take.id,
  });
  const kiteRun = made(kite, shots.kite, cog);
  const fullRun = made(kite, shots.full, cog);
  const stillRun = made(fromStill, shots.still, wanStill, {
    firstFrameAssetId: still.id,
    inputs: [{ assetId: still.id, assetHash: still.hash }],
  });
  await call("yamakan.story.save", {
    projectId,
    expectedRevision: await head(),
    documentId,
    expectedContentHash: null,
    story: {
      format: "yamakan.story",
      formatVersion: 2,
      title: "Kite film",
      scenes: [
        {
          id: randomUUID(),
          name: "One",
          shots: [
            shot(shots.kite, "Kite over the roofs", takes.kite),
            shot(shots.still, "From the still", takes.still),
            shot(shots.plain, "Brought in by hand", takes.plain),
            shot(shots.full, "Full of takes", fullTakes[0], fullTakes.slice(1)),
          ],
        },
      ],
    },
    records: [
      { takeId: takes.kite.id, from: { generationId: kiteRun.generationId } },
      { takeId: takes.still.id, from: { generationId: stillRun.generationId } },
      { takeId: fullTakes[0].id, from: { generationId: fullRun.generationId } },
    ],
  });
  await call("yamakan.story.assemble", {
    projectId,
    expectedRevision: await head(),
    documentId,
    trackId: (await call("yamakan.project.open", { projectId })).tracks.find(
      (t) => t.kind === "video",
    ).id,
  });
  await queue.close();
  await store.close();
  return { projectId, documentId, shots, takes };
}

/**
 * One language's run of part b, in a workspace and service of its own: a send holds the stand-in's
 * notebook. Throws `{ blocked }` where this host cannot bring a video in.
 */
export async function reviseFlow({
  browser,
  lang,
  root,
  port,
  stand,
  step,
  picture,
  watch,
  // "main": the shot revised, through to the review; "full": its shot taken out while it runs.
  // Each in a world of its own: a send keeps the stand-in's notebook for some minutes.
  scenario = "main",
}) {
  const t = (key, vars) => translate(lang, key, vars);
  const rtl = lang === "ar";
  const folder = join(root, `revise-${lang}-${scenario}`);
  const scratch = join(folder, "tmp");
  mkdirSync(scratch, { recursive: true });
  const workspace = join(folder, "workspace");
  const made = await seed(workspace);
  const sceneFile = join(folder, "scene.json");
  writeFileSync(
    sceneFile,
    JSON.stringify({
      state: "RUNNING",
      push: "ok",
      pushes: [],
      remote: `${USERNAME}/${cog.slug}`,
      video: stand.video,
    }),
  );
  const scene = (patch) =>
    writeFileSync(
      sceneFile,
      JSON.stringify({
        ...JSON.parse(readFileSync(sceneFile, "utf8")),
        ...patch,
      }),
    );
  const origin = `http://127.0.0.1:${port}`;
  let said = "";
  const service = fork(
    fileURLToPath(new URL("../server/main.ts", import.meta.url)),
    [],
    {
      env: {
        ...process.env,
        // Its own temporary folder: a sweep of the real one could take a real video.
        TEMP: scratch,
        TMP: scratch,
        TMPDIR: scratch,
        YAMAKAN_WORKSPACE: workspace,
        YAMAKAN_PORT: String(port),
        YAMAKAN_KAGGLE_CLI: stand.program,
        YAMAKAN_KAGGLE_USERNAME: USERNAME,
        KAGGLE_FAKE_NODE: process.execPath,
        KAGGLE_FAKE_SCRIPT: fileURLToPath(
          new URL("./fixtures/fake-kaggle.mjs", import.meta.url),
        ),
        KAGGLE_FAKE_SCENE: sceneFile,
      },
      silent: true,
      windowsHide: true,
    },
  );
  service.stderr.on("data", (c) => (said += String(c)));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The service did not start.")),
        120_000,
      );
      service.stdout.on("data", (chunk) => {
        if (!String(chunk).includes("Yamakan is running")) return;
        clearTimeout(timer);
        resolve();
      });
      service.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`The service exited ${code}. ${said.slice(-500)}`));
      });
    });
    const { writeLaunchLink } = await import("../core/launch.ts");
    await writeLaunchLink(workspace, origin);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1000 },
    });
    context.setDefaultTimeout(120_000);
    const page = await context.newPage();
    const sent = [];
    watch(page, origin, (operation, parameters) => {
      if (operation === "yamakan.generation.start") sent.push(parameters);
    });
    await page.addInitScript(
      (l) => localStorage.setItem("yamakan.lang", l),
      lang,
    );
    await page.goto(
      readFileSync(join(workspace, "launch"), "utf8").split("\n")[0].trim(),
    );
    await page.waitForFunction(() => location.hash === "");
    await page.waitForFunction(() => sessionStorage.getItem("yamakan.session"));
    const call = async (operation, parameters) => {
      const body = await page.evaluate(
        async ([operation, parameters]) => {
          const stored = JSON.parse(
            sessionStorage.getItem("yamakan.session") ?? "null",
          );
          const res = await fetch("/api/v1/call", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Yamakan-Session": stored.session,
            },
            body: JSON.stringify({ apiVersion: 1, operation, parameters }),
          });
          return res.json();
        },
        [operation, parameters],
      );
      if (body.error) throw new Error(body.error.message);
      return body.result;
    };
    // The keyboard alone: a control is reached and pressed, never clicked.
    const press = async (locator, key = "Enter") => {
      await locator.focus();
      await page.keyboard.press(key);
    };
    const card = (shotId) =>
      page.locator(`[data-testid="shot-card"][data-shot="${shotId}"]`);
    const story = async () => {
      await press(page.locator("#workspace-tab-story"));
      await page.getByTestId("shot-cards").waitFor();
    };
    const create = () => press(page.locator("#workspace-tab-create"));
    const start = page.getByTestId("create-generate-start");
    // No start button, or one that is held back.
    const cannotStart = async () =>
      (await start.count()) === 0 || (await start.isDisabled());

    await page.reload();
    await page
      .getByRole("button", { name: /Revise/ })
      .first()
      .focus();
    await page.keyboard.press("Enter");
    if (scenario === "full") {
      // A shot taken out while its run is made: the video comes in, and is no take of anything.
      // (A full shot is refused before a run starts, so it cannot come to this.)
      await story();
      await press(card(made.shots.kite).getByTestId("shot-revise"));
      await page.getByTestId("create-revise-banner").waitFor();
      await page.waitForFunction(
        (p) =>
          document.querySelector('[data-testid="create-prompt"]')?.value === p,
        PROMPT,
      );
      // Contacting Kaggle and its allowance, approved through the page (MPR-204).
      const gates = page.getByTestId("create-gates");
      await gates.waitFor();
      if ((await gates.getAttribute("data-open")) !== "true") {
        await page.getByTestId("create-gates-runs").fill("5");
        await press(page.getByTestId("create-gates-approve"));
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="create-gates"]')?.dataset
              .open === "true",
        );
      }
      await press(page.getByTestId("create-agree"), " ");
      await press(start);
      await page.getByTestId("create-run-state").waitFor();
      assert.equal(sent.at(-1).target.shotId, made.shots.kite);
      scene({ state: "COMPLETE" });
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="create-run-state"]')?.dataset
            .state === "succeeded",
        null,
        { timeout: 180_000 },
      );
      // Elsewhere, meanwhile: the shot is taken out of the story.
      const held = await call("yamakan.document.get", {
        projectId: made.projectId,
        documentId: made.documentId,
      });
      const content = structuredClone(held.content);
      for (const sceneOf of content.scenes)
        sceneOf.shots = sceneOf.shots.filter((x) => x.id !== made.shots.kite);
      await call("yamakan.story.save", {
        projectId: made.projectId,
        expectedRevision: (
          await call("yamakan.project.open", { projectId: made.projectId })
        ).revision,
        documentId: made.documentId,
        expectedContentHash: held.contentHash,
        story: content,
      });
      const assetsBefore = (
        await call("yamakan.project.open", { projectId: made.projectId })
      ).assets.length;
      await press(page.getByTestId("create-run-bring-in"));
      const notAdded = page.getByTestId("create-run-take-not-added");
      await notAdded.waitFor({ timeout: 180_000 });
      assert.ok(
        (await notAdded.innerText()).includes(t("create.revise.notAdded")),
      );
      const after = await call("yamakan.project.open", {
        projectId: made.projectId,
      });
      // The video came in, and stays in the project.
      assert.equal(after.assets.length, assetsBefore + 1);
      assert.ok(after.assets.some((a) => a.hash === stand.video.sha256));
      for (const d of (
        await call("yamakan.document.list", { projectId: made.projectId })
      ).filter((x) => x.kind === "story")) {
        const read = await call("yamakan.document.get", {
          projectId: made.projectId,
          documentId: d.id,
        });
        assert.notEqual(read.content.title, "Made in Create");
      }
      const gone = (
        await call("yamakan.take.list", {
          projectId: made.projectId,
          documentId: made.documentId,
        })
      ).shots.find((x) => x.shotId === made.shots.kite);
      assert.equal(gone, undefined);
      // Bringing it in again tries again, and is refused the same way.
      await press(page.getByTestId("create-run-bring-in"));
      await notAdded.waitFor();
      step(
        `${lang}: a run whose shot was taken out says why it is no take, leaves the video in the project, and makes no shot`,
      );
      await press(page.getByTestId("create-run-done"));
    } else {
      // Words typed in Create before a revision is asked for.
      await create();
      const promptBox = page.getByTestId("create-prompt");
      await promptBox.fill("Words a person typed first.");

      // A take whose making is kept, of the model offered.
      await story();
      const kite = card(made.shots.kite);
      await press(kite.getByTestId("shot-revise"));
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("data-testid") ===
          "create-revise-banner",
      );
      const banner = page.getByTestId("create-revise-banner");
      assert.ok((await banner.innerText()).includes("Kite over the roofs"));
      await page.getByTestId("create-revise-keep-typed").waitFor();
      assert.equal(await promptBox.inputValue(), "Words a person typed first.");
      // Held while the person chooses, though every other condition of a start is met.
      if (await page.getByTestId("create-agree").count())
        await press(page.getByTestId("create-agree"), " ");
      assert.ok(await cannotStart());
      await press(page.getByTestId("create-revise-use-take"));
      await page.waitForFunction(
        (p) =>
          document.querySelector('[data-testid="create-prompt"]')?.value === p,
        PROMPT,
      );
      assert.equal(await page.getByTestId("create-seed").inputValue(), "7");
      assert.equal(
        await page.getByTestId("create-model").inputValue(),
        "zai-org/CogVideoX-2b",
      );
      const checks = page.getByTestId("create-revise-check");
      assert.ok((await checks.count()) >= 6);
      await picture(page.locator(".create-revise"), `banner-${lang}.png`);
      const states = await checks.evaluateAll((all) =>
        all.map((c) => c.dataset.state),
      );
      assert.ok(!states.includes("unavailable"), states.join());
      assert.equal(await page.getByTestId("create-no-person").count(), 0);
      step(
        `${lang}: Revise this shot opens Create on the take, and asks before typed words go`,
      );

      // A new seed, then a start that is a take of that shot.
      await page.getByTestId("create-seed").fill("8");
      const target = page.getByTestId("create-run-target");
      const targetWords = await target.innerText();
      assert.ok(targetWords.includes("Kite over the roofs"), targetWords);
      assert.ok(targetWords.includes(t("create.revise.undoEnds")), targetWords);
      const gates = page.getByTestId("create-gates");
      await gates.waitFor();
      if ((await gates.getAttribute("data-open")) !== "true") {
        await page.getByTestId("create-gates-runs").fill("5");
        await press(page.getByTestId("create-gates-approve"));
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="create-gates"]')?.dataset
              .open === "true",
        );
      }
      if (!(await page.getByTestId("create-agree").isChecked()))
        await press(page.getByTestId("create-agree"), " ");
      await press(start);
      await page.getByTestId("create-run-state").waitFor();
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].target, {
        documentId: made.documentId,
        shotId: made.shots.kite,
      });
      assert.equal(sent[0].derivedFromTakeId, made.takes.kite.id);
      assert.equal(sent[0].seed, 8);
      assert.equal(sent[0].recipeId, cog.id);
      scene({ state: "COMPLETE" });
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="create-run-state"]')?.dataset
            .state === "succeeded",
        null,
        { timeout: 180_000 },
      );
      step(`${lang}: the start names the shot and the take it revises`);

      await press(page.getByTestId("create-run-bring-in"));
      const outcome = await Promise.race([
        page
          .getByTestId("create-run-take-added")
          .filter({ hasText: /./ })
          .waitFor({ timeout: 180_000 })
          .then(() => "added"),
        page
          .getByTestId("create-run-take-not-added")
          .waitFor({ timeout: 180_000 })
          .then(() => "not-added"),
        page
          .locator(".create-problem")
          .filter({ hasText: t("create.bringInFailed") })
          .waitFor({ timeout: 180_000 })
          .then(() => "failed"),
      ]);
      if (outcome === "failed" && process.platform === "win32")
        throw Object.assign(new Error("No video can be brought in here."), {
          blocked:
            "This host's media checks cannot bring a video in (its worker tools folder is refused).",
        });
      assert.equal(outcome, "added", `${outcome}: ${said.slice(-800)}`);
      const documents = await call("yamakan.document.list", {
        projectId: made.projectId,
      });
      for (const d of documents.filter((x) => x.kind === "story")) {
        const read = await call("yamakan.document.get", {
          projectId: made.projectId,
          documentId: d.id,
        });
        assert.notEqual(read.content.title, "Made in Create");
      }
      const listed = await call("yamakan.take.list", {
        projectId: made.projectId,
        documentId: made.documentId,
      });
      const kiteRow = listed.shots.find((s) => s.shotId === made.shots.kite);
      assert.equal(kiteRow.takes.length, 2);
      const newTake = kiteRow.takes.find((x) => x.id !== made.takes.kite.id);
      step(
        `${lang}: brought in, it is a take of the same shot, and no new shot is made`,
      );

      // Back to the shot, on the new take, which says what it was made from.
      await press(page.getByTestId("create-back-to-shot"));
      await page.waitForFunction(
        (id) => document.activeElement?.getAttribute("data-take") === id,
        newTake.id,
      );
      await page.keyboard.press("Enter");
      const facts = kite.getByTestId("shot-take-facts");
      await facts.getByTestId("shot-take-derived").waitFor();
      assert.equal(
        (await facts.getByTestId("shot-take-derived").innerText()).trim(),
        t("shot.take.name", { n: rtl ? "١" : "1" }).trim(),
      );
      assert.ok(
        (await facts.getByTestId("shot-take-changed").innerText()).includes(
          "seed",
        ),
      );
      await page.keyboard.press("Escape");
      await picture(kite, `revised-${lang}.png`);
      step(
        `${lang}: back at the shot, the new take is focused and names its base and the change`,
      );

      // Placed through the one take review, and undone.
      await press(kite.getByTestId("shot-review"));
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("data-testid") ===
          "take-review-open",
      );
      const review = page.getByTestId("take-review");
      await press(
        review.locator(`li[data-take="${newTake.id}"] button`).first(),
      );
      await page.getByTestId("take-proposal").waitFor();
      await press(page.getByTestId("take-proposal-apply"));
      await page.getByTestId("take-notice-applied").waitFor();
      const applied = await call("yamakan.project.open", {
        projectId: made.projectId,
      });
      await call("yamakan.project.undo", {
        projectId: made.projectId,
        expectedRevision: applied.revision,
      });
      const back = await call("yamakan.take.list", {
        projectId: made.projectId,
        documentId: made.documentId,
      });
      assert.equal(
        back.shots.find((s) => s.shotId === made.shots.kite).timeline
          .currentTakeId,
        made.takes.kite.id,
      );
      step(
        `${lang}: the take review places the new take, and one undo returns the earlier one`,
      );

      // A take of a model no longer offered: the check says so, and nothing can start.
      await story();
      await press(card(made.shots.still).getByTestId("shot-revise"));
      await page.getByTestId("create-revise-banner").waitFor();
      await page.getByTestId("create-revise-stopped").waitFor();
      const recipeCheck = page.locator(
        '[data-testid="create-revise-check"][data-field="recipe"]',
      );
      assert.equal(await recipeCheck.getAttribute("data-state"), "unavailable");
      assert.ok(await cannotStart());
      await press(page.getByTestId("create-agree"), " ");
      assert.ok(await cannotStart());
      step(
        `${lang}: a take of Wan, no longer offered, names the check that stops it`,
      );

      // A take with no record: why, and nothing to start; then back to making a new shot.
      await story();
      await press(card(made.shots.plain).getByTestId("shot-revise"));
      await page.getByTestId("create-revise-reason").waitFor();
      assert.ok(await cannotStart());
      // What was agreed while another shot was asked for does not count for this one.
      const agree = page.getByTestId("create-agree");
      if (await agree.count()) assert.equal(await agree.isChecked(), false);
      await page.setViewportSize({ width: 375, height: 800 });
      const over = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      assert.ok(over <= 0, `the page scrolls by ${over}`);
      await picture(page.locator(".create-revise"), `banner-${lang}-375.png`);
      await page.setViewportSize({ width: 1280, height: 1000 });
      assert.equal(
        await page.evaluate(() => document.documentElement.dir),
        rtl ? "rtl" : "ltr",
      );
      await press(page.getByTestId("create-target-clear"));
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="create-revise-banner"]'),
      );
      assert.equal(await page.getByTestId("create-run-target").count(), 0);
      step(
        `${lang}: a take without a record says why, the banner fits 375 pixels, nothing agreed for another shot counts, and Create goes back to a new shot`,
      );
    }
    await context.close();
  } finally {
    if (service.exitCode === null) {
      const gone = new Promise((r) => service.once("exit", r));
      service.kill();
      await gone;
    }
  }
}
