import "./fixtures/own-temp.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  KAGGLE_RECIPES,
  createKaggleEngine,
  kaggleCliEnvironment,
  outputPattern,
  killedAt,
  kaggleRecipes,
  kaggleRecipeOf,
  offeredKaggleRecipes,
  scriptWithBrief,
  type KaggleCli,
} from "../core/engines/kaggle.ts";
import {
  ENGINE_CONTRACT_V2,
  ExecutionStatusSchema,
} from "../core/engines/contract-v2.ts";
import { CREATE_MODELS } from "../src/create/create-model.ts";
import { WITHDRAWN, wholeLicence } from "./fixtures/licence-block.ts";
import { engineConformance } from "./fixtures/engine-conformance.ts";
import {
  createGenerationService,
  noRemoteUse,
} from "../core/engines/generation.ts";

const folderRoot = mkdtempSync(path.join(tmpdir(), "kaggle-engine-test-"));
test.after(() => rmSync(folderRoot, { recursive: true, force: true }));
const wan = KAGGLE_RECIPES[0];
// What the real CLI says of a notebook that does not exist, as tried on 2026-11-06.
const MISSING =
  "Cannot access kernel 'someone/x' (Permission 'kernels.get' was denied). The most likely cause is a wrong kernel slug.";
const SCRIPT = 'import os\nBRIEF = {}  # yamakan:brief\nprint("x")\n';
const VIDEO = Buffer.from("not really a video, for the test");
const hash = createHash("sha256").update(VIDEO).digest("hex");

// Each request its own attempt, as the service gives each run (a test that asks the same attempt
// again says so).
let attempts = 0;
const request = (changes: Record<string, unknown> = {}) =>
  ({
    contract: ENGINE_CONTRACT_V2,
    operation: "textToVideo",
    recipeId: wan.id,
    recipeHash: "a".repeat(64),
    modelManifestHash: "b".repeat(64),
    attemptKey: `attempt-${++attempts}`,
    leaseGeneration: 1,
    deadlineMs: 1000,
    resourcePolicyHash: "c".repeat(64),
    prompt: "A boat",
    seed: 7,
    inputs: [],
    // What the recipe makes (MPR-206: anything else is refused before it is sent).
    output: outputOf(
      KAGGLE_RECIPES.find((r) => r.id === (changes.recipeId ?? wan.id)) ?? wan,
    ),
    ...changes,
  }) as never;
const outputOf = (r: (typeof KAGGLE_RECIPES)[number]) => ({
  kind: "video" as const,
  width: r.width,
  height: r.height,
  fps: { num: r.fps, den: 1 },
  durationTicks: Math.round((r.frames / r.fps) * 705_600_000),
  audio: false,
});

// A Kaggle that answers from a list of states and leaves what it is told to.
function kaggle(
  states: string[],
  leave?: (runId: string, folder: string) => void,
  {
    privateAnswer = true,
    clock,
    videoBytes,
    download,
    freeBytes,
  }: {
    privateAnswer?: boolean;
    clock?: () => number;
    videoBytes?: number;
    download?: (
      runId: string,
      folder: string,
      signal?: AbortSignal,
    ) => Promise<void>;
    freeBytes?: (folder: string) => Promise<number>;
  } = {},
) {
  const calls: string[][] = [];
  const pushed: {
    metadata?: any;
    script?: string;
    was?: string[];
    pulledScript?: string;
  } = {};
  let pushes = 0;
  let runId = "";
  const cli: KaggleCli = async (args) => {
    calls.push(args);
    if (args[1] === "list") return { stdout: "Not found\n" };
    if (args[1] === "status") {
      if (pushes === 0) throw new Error(MISSING);
      const state = states.length > 1 ? states.shift() : states[0];
      if (state === "FAIL") throw new Error("network down");
      return { stdout: `has status "KernelWorkerStatus.${state}"` };
    }
    if (args[1] === "push") {
      pushes++;
      const folder = args[3];
      pushed.metadata = JSON.parse(
        readFileSync(path.join(folder, "kernel-metadata.json"), "utf8"),
      );
      pushed.script = readFileSync(path.join(folder, "run.py"), "utf8");
      pushed.was = readdirSync(folder);
      const encoded = /b64decode\("([^"]+)"\)/.exec(pushed.script)![1];
      runId = JSON.parse(Buffer.from(encoded, "base64").toString()).runId;
      return { stdout: "Kernel version 1 successfully pushed." };
    }
    if (args[1] === "pull") {
      writeFileSync(
        path.join(args[4], "kernel-metadata.json"),
        JSON.stringify({ is_private: privateAnswer }),
      );
      pushed.pulledScript = path.join(args[4], "script.py");
      writeFileSync(pushed.pulledScript, "the prompt");
      return { stdout: "" };
    }
    throw new Error(`unexpected ${args}`);
  };
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli,
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
    download: download
      ? (_r, folder, signal) => download(runId, folder, signal)
      : async (_r, folder) => leave?.(runId, folder),
    ...(freeBytes ? { freeBytes } : {}),
    watchMs: 10,
    stopGraceMs: 1000,
    ...(clock ? { now: clock } : {}),
    ...(videoBytes !== undefined ? { videoBytes } : {}),
  });
  return { engine, calls, pushed, runIdOf: () => runId };
}
const good = (runId: string, folder: string) => {
  writeFileSync(path.join(folder, wan.output), VIDEO);
  writeFileSync(
    path.join(folder, "receipt.json"),
    JSON.stringify({
      runId,
      stage: "done",
      verified: true,
      frames: wan.frames,
      sha256: hash,
    }),
  );
};
const context = { openAsset: () => (async function* () {})() };

test("a prompt can never become Python", () => {
  const prompt = 'x"""\nimport os; os.system("calc") # \\ \u0000 \u0645';
  const out = scriptWithBrief(SCRIPT, { prompt, seed: 1, runId: "r" });
  assert.ok(!out.includes("calc"));
  assert.ok(!out.includes('"""'));
  const encoded = /b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(out)![1];
  assert.equal(
    JSON.parse(Buffer.from(encoded, "base64").toString()).prompt,
    prompt,
  );
});

test("the line replaced really decodes in Python", () => {
  const prompt = 'quote " back \\ new\nline \u0645';
  const out = scriptWithBrief(
    "BRIEF = {}  # yamakan:brief\nprint(BRIEF['prompt'])\n",
    {
      prompt,
      seed: 1,
      runId: "r",
    },
  );
  const file = path.join(mkdtempSync(path.join(tmpdir(), "brief-")), "t.py");
  writeFileSync(file, out);
  let printed: string;
  try {
    printed = execFileSync("python", ["-I", file], {
      encoding: "utf8",
      env: { ...process.env, PYTHONUTF8: "1" },
    });
  } catch {
    return; // No Python on this machine: the base64 test above still holds.
  }
  assert.equal(printed.replace(/\r?\n$/, "").replaceAll("\r\n", "\n"), prompt);
});

test("a script with no place for a brief is refused", () => {
  assert.throws(
    () => scriptWithBrief("print(1)\n", { prompt: "x", seed: 1, runId: "r" }),
    /no brief/,
  );
});

test("the real scripts take a brief", () => {
  for (const r of KAGGLE_RECIPES) {
    const script = readFileSync(
      `scripts/kaggle/${r.folder}/run.py`,
      "utf8",
    ).replaceAll("\r\n", "\n");
    const out = scriptWithBrief(script, { prompt: "x", seed: 1, runId: "r" });
    assert.match(out, /b64decode/);
    assert.match(script, /"runId"/);
    assert.match(script, new RegExp(r.output.replace(".", "\\.")));
    assert.ok(script.includes(r.revision));
  }
});

test("a username cannot reach elsewhere", () => {
  for (const username of ["a/b", "../x", "", "a b", "-x"])
    assert.throws(() =>
      createKaggleEngine({
        // Its mechanics, whatever the catalog allows of the recipe.
        licenceOf: wholeLicence,
        // Withdrawn since 2026-11-29, and still the recipes these runs are of.
        alsoOffered: WITHDRAWN,
        cli: async () => ({ stdout: "" }),
        username,
      }),
    );
});

test("a run goes to a private notebook, with a time limit", async () => {
  const k = kaggle(["QUEUED"]);
  const answer = await k.engine.submit(request(), context as never);
  assert.ok("executionRef" in answer);
  assert.equal(k.pushed.metadata.is_private, true);
  assert.equal(k.pushed.metadata.enable_gpu, true);
  assert.equal(k.pushed.metadata.id, `someone/${wan.slug}`);
  const push = k.calls.find((c) => c[1] === "push")!;
  assert.deepEqual(push.slice(4), ["-t", String(wan.timeoutSeconds)]);
  assert.equal(
    (await k.engine.status((answer as any).executionRef)).state,
    "queued",
  );
});

test("a notebook still running is not replaced", async () => {
  let time = 0;
  const k = kaggle(["RUNNING"], undefined, { clock: () => time });
  await k.engine.submit(request(), context as never); // First, none is known.
  time = 4 * 60 * 1000;
  await assert.rejects(
    k.engine.submit(request(), context as never),
    /still running/,
  );
  assert.equal(k.calls.filter((c) => c[1] === "push").length, 1);
});

test("only what has been tested can be asked for", async () => {
  const k = kaggle(["QUEUED"]);
  for (const [change, reason] of [
    [{ recipeId: "other" }, "ENGINE_DISABLED"],
    [
      {
        operation: "imageToVideo",
        inputs: [
          {
            role: "firstFrame",
            asset: {
              assetVersionId: "a",
              sha256: "0".repeat(64),
              mediaType: "image/png",
            },
          },
        ],
      },
      "ENGINE_DISABLED",
    ],
    [
      {
        inputs: [
          {
            role: "reference",
            asset: {
              assetVersionId: "a",
              sha256: "0".repeat(64),
              mediaType: "image/png",
            },
          },
        ],
      },
      "INPUT_UNSUPPORTED",
    ],
    [
      { output: { ...outputOf(wan), width: 1280, height: 720 } },
      "OUTPUT_UNSUPPORTED",
    ],
    // Not a request the contract allows at all.
    [{ inputs: [{}] }, "INVALID_REQUEST"],
  ] as const)
    assert.deepEqual(await k.engine.submit(request(change), context as never), {
      refused: reason,
    });
  assert.equal(k.calls.length, 0, "nothing was sent");
});

test("a finished run gives its video, by its own hash", async () => {
  const k = kaggle(["COMPLETE"], good);
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  assert.equal((await k.engine.status(executionRef)).state, "succeeded");
  const [artifact] = await k.engine.enumerateArtifacts(executionRef);
  assert.equal(artifact.sha256, hash);
  assert.equal(artifact.mediaType, "video/mp4");
  const chunks: Uint8Array[] = [];
  for await (const c of k.engine.readArtifact(executionRef, artifact.handle))
    chunks.push(c);
  assert.deepEqual(Buffer.concat(chunks), VIDEO);
  // It is not asked again once it has ended.
  const asked = k.calls.length;
  await k.engine.status(executionRef);
  assert.equal(k.calls.length, asked);
});

// The CLI's own download, as a real run uses it: only what this asks for can come down.
async function fetchedBy(extra?: string) {
  let asked: string[] = [];
  let pushes = 0;
  let runId = "";
  let time = 0;
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      if (args[1] === "status") {
        if (!pushes) throw new Error(MISSING);
        return { stdout: 'has status "KernelWorkerStatus.COMPLETE"' };
      }
      if (args[1] === "push") {
        pushes++;
        const script = readFileSync(path.join(args[3], "run.py"), "utf8");
        const encoded = /b64decode\("([^"]+)"\)/.exec(script)![1];
        runId = JSON.parse(Buffer.from(encoded, "base64").toString()).runId;
        return { stdout: "Kernel version 1 successfully pushed." };
      }
      if (args[1] === "pull") {
        writeFileSync(
          path.join(args[4], "kernel-metadata.json"),
          JSON.stringify({ is_private: true }),
        );
        return { stdout: "" };
      }
      if (args[1] === "output") {
        asked = args;
        good(runId, args[4]);
        // A folder under a name it may have is not one of its files either.
        if (extra === "a folder")
          mkdirSync(path.join(args[4], `${wan.slug}.log`));
        else writeFileSync(path.join(args[4], `${wan.slug}.log`), "[]");
        if (extra && extra !== "a folder")
          writeFileSync(path.join(args[4], extra), "@echo off");
        return { stdout: "" };
      }
      throw new Error(`unexpected ${args}`);
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
    now: () => time,
  });
  const { executionRef } = (await engine.submit(
    request(),
    context as never,
  )) as any;
  // Past the minutes when Kaggle may still answer for an earlier run.
  time = 10 * 60 * 1000;
  const answer = await engine.status(executionRef);
  ExecutionStatusSchema.parse(answer);
  return { asked, answer };
}

test("a run's output is asked for by exact name, and anything else is not read", async () => {
  const { asked, answer } = await fetchedBy();
  assert.equal(answer.state, "succeeded", answer.diagnostic);
  assert.deepEqual(asked.slice(5), ["--file-pattern", outputPattern(wan)]);
  for (const stray of ["x.cmd", "a folder"]) {
    const extra = await fetchedBy(stray);
    assert.equal(extra.answer.state, "failed", stray);
    assert.match(extra.answer.diagnostic!, /without a readable result/);
  }
});

test(
  "the name filter lets through only the receipt and the video, as Python reads it",
  {
    skip: ["python3", "python"].some(
      (p) => spawnSync(p, ["-c", "1"], { windowsHide: true }).status === 0,
    )
      ? false
      : "no Python here",
  },
  () => {
    const python = ["python3", "python"].find(
      (p) => spawnSync(p, ["-c", "1"], { windowsHide: true }).status === 0,
    )!;
    for (const recipe of KAGGLE_RECIPES) {
      const names = [
        "receipt.json",
        recipe.output,
        "..\\..\\Startup\\x.cmd",
        "C:\\Users\\x.cmd",
        "receipt.json\\..\\..\\x.cmd",
        "../receipt.json",
        "sub/receipt.json",
        "receipt.json.cmd",
        "receipt.json\n",
        "receiptxjson",
        recipe.output + "x",
        recipe.slug + ".log",
      ];
      // The CLI's own test: re.search of the pattern on the listed name.
      const made = spawnSync(
        python,
        [
          "-c",
          "import json,re,sys; p=re.compile(sys.argv[1]); print(json.dumps([bool(p.search(n)) for n in json.loads(sys.argv[2])]))",
          outputPattern(recipe),
          JSON.stringify(names),
        ],
        { encoding: "utf8", windowsHide: true },
      );
      assert.equal(made.status, 0, made.stderr);
      const passes = JSON.parse(made.stdout) as boolean[];
      assert.deepEqual(
        names.filter((_, i) => passes[i]),
        ["receipt.json", recipe.output],
        recipe.id,
      );
    }
  },
);

test("a pulled script is saved under a name of ours, not Kaggle's", async () => {
  // As the CLI does: a code_file already named in the folder's metadata, else the slug from
  // Kaggle's own answer, joined onto the folder as it is.
  const named: string[] = [];
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      if (args[1] === "status")
        return { stdout: 'has status "KernelWorkerStatus.COMPLETE"' };
      if (args[1] === "pull") {
        const folder = args[4];
        const metadata = path.join(folder, "kernel-metadata.json");
        const given = existsSync(metadata)
          ? JSON.parse(readFileSync(metadata, "utf8")).code_file
          : undefined;
        const name = given ?? "..\\..\\..\\Startup\\x.py";
        named.push(name);
        assert.equal(path.dirname(path.join(folder, name)), folder, name);
        writeFileSync(path.join(folder, name), "the prompt");
        writeFileSync(metadata, JSON.stringify({ is_private: true }));
        return { stdout: "" };
      }
      if (args[1] === "push")
        return { stdout: "Kernel version 1 successfully pushed." };
      throw new Error(`unexpected ${args}`);
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await engine.submit(request(), context as never);
  assert.ok(named.length >= 1);
  assert.deepEqual([...new Set(named)], ["script.py"]);
});

test("a pull that leaves a file under another name is not believed", async () => {
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      if (args[1] === "status")
        return { stdout: 'has status "KernelWorkerStatus.COMPLETE"' };
      if (args[1] === "pull") {
        // As a CLI that no longer takes the name it is given would.
        writeFileSync(path.join(args[4], "yamakan-run-wan22-ti2v-5b.py"), "x");
        writeFileSync(
          path.join(args[4], "kernel-metadata.json"),
          JSON.stringify({ is_private: true }),
        );
        return { stdout: "" };
      }
      throw new Error(`unexpected ${args}`);
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await assert.rejects(
    engine.submit(request(), context as never),
    /Could not confirm that this notebook is private/,
  );
});

test("an earlier run's result is never this run's", async () => {
  const k = kaggle(["COMPLETE"], (_id, folder) => good("someone-else", folder));
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "queued", "just pushed: it may yet replace it");
  assert.deepEqual(await k.engine.enumerateArtifacts(executionRef), []);
});

test("after a while, another run's result is a failure", async () => {
  let time = 0;
  const calls: string[][] = [];
  let pushes = 0;
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      calls.push(args);
      if (args[1] === "push") {
        pushes++;
        return { stdout: "successfully pushed" };
      }
      if (args[1] === "pull") {
        writeFileSync(
          path.join(args[4], "kernel-metadata.json"),
          JSON.stringify({ is_private: true }),
        );
        return { stdout: "" };
      }
      if (!pushes) throw new Error(MISSING);
      return { stdout: "KernelWorkerStatus.COMPLETE" };
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
    download: async (_r, folder) => good("someone-else", folder),
    now: () => time,
  });
  const { executionRef } = (await engine.submit(
    request(),
    context as never,
  )) as any;
  time = 10 * 60 * 1000;
  const answer = await engine.status(executionRef);
  ExecutionStatusSchema.parse(answer);
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, /not this one/);
});

test("a video that is not its receipt's is not taken, and is fetched again", async () => {
  const k = kaggle(["COMPLETE"], (runId, folder) => {
    good(runId, folder);
    writeFileSync(path.join(folder, wan.output), "something else");
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "unknown");
  assert.match(answer.diagnostic!, /not the one/);
  assert.match(answer.diagnostic!, /fetched again/);
  assert.deepEqual(await k.engine.enumerateArtifacts(executionRef), []);
});

test("a run that failed its own checks is a failure", async () => {
  const k = kaggle(["COMPLETE"], (runId, folder) =>
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({ runId, stage: "done", verified: false, sha256: hash }),
    ),
  );
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const ended = await k.engine.status(executionRef);
  assert.equal(ended.state, "failed");
  assert.equal(ended.failureClass, "invalidArtifact");
});

test("a failed run says why, without its paths", async () => {
  const k = kaggle(["ERROR"], (runId, folder) =>
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({
        runId,
        stage: "failed at generating",
        error: "CUDA out of memory at C:\\secret\\place",
      }),
    ),
  );
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, /out of memory/);
  assert.ok(!answer.diagnostic!.includes("secret"));
});

test("not being able to ask is not the run failing", async () => {
  const k = kaggle(["FAIL", "RUNNING"]);
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "unknown");
  assert.match(answer.diagnostic!, /Could not get an answer/);
  assert.equal((await k.engine.status(executionRef)).state, "running");
});

test("stopping says plainly that the run goes on", async () => {
  const k = kaggle(["RUNNING"]);
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const stopped = await k.engine.requestCancel(executionRef);
  assert.equal(stopped.remoteAcknowledged, false);
  assert.equal(stopped.remoteOutcome, "continuing");
});

test("a push Kaggle did not take is an error, and nothing is tracked", async () => {
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      if (args[1] === "push")
        throw new Error("Maximum batch GPU quota reached");
      throw new Error(MISSING);
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await assert.rejects(
    engine.submit(request(), context as never),
    /did not take the run: Maximum batch GPU/,
  );
});

test("only a model with its own tested run and a licence that allows it is offered", async () => {
  // Wan's two are withdrawn since 2026-11-29, for their licence's output use.
  assert.deepEqual(
    offeredKaggleRecipes().map((r) => r.id),
    ["kaggle-cogvideox-2b"],
  );
  assert.deepEqual(
    kaggleRecipes().map((r) => r.id),
    ["kaggle-cogvideox-2b"],
  );
  const firstFrame = request({
    recipeId: "kaggle-wan22-ti2v-5b-first-frame",
    operation: "imageToVideo",
    inputs: [
      {
        role: "firstFrame",
        asset: {
          assetVersionId: "v",
          sha256: "0".repeat(64),
          mediaType: "image/png",
        },
      },
    ],
  });
  const refusedBy = async (options: object) => {
    const calls: string[][] = [];
    const engine = createKaggleEngine({
      cli: async (args) => {
        calls.push(args);
        return { stdout: "" };
      },
      username: "someone",
      ...options,
    });
    const answer = await engine.submit(firstFrame, context as never);
    assert.equal(calls.length, 0);
    return answer;
  };
  // Not offered: refused for that alone, its licence whole or not.
  assert.deepEqual(await refusedBy({ licenceOf: wholeLicence }), {
    refused: "ENGINE_DISABLED",
  });
  // Named by a check as one to try, its licence still refuses it.
  assert.deepEqual(await refusedBy({ alsoOffered: WITHDRAWN }), {
    refused: "ENGINE_DISABLED",
  });
  // A recipe whose licence no block holds, whatever its own flag says.
  for (const blockOf of [() => undefined, () => ({})])
    assert.deepEqual(
      await refusedBy({ alsoOffered: WITHDRAWN, licenceOf: blockOf }),
      { refused: "ENGINE_DISABLED" },
    );
  assert.deepEqual(
    offeredKaggleRecipes(() => undefined).map((r) => r.id),
    [],
  );
});

test("two starts at once make one push", async () => {
  const k = kaggle(["COMPLETE"]);
  const both = await Promise.allSettled([
    k.engine.submit(request(), context as never),
    k.engine.submit(request(), context as never),
  ]);
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(k.calls.filter((c) => c[1] === "push").length, 1);
});

test("just after a push, a notebook is busy even if Kaggle says it ended", async () => {
  const k = kaggle(["COMPLETE"]);
  await k.engine.submit(request(), context as never);
  await assert.rejects(
    k.engine.submit(request(), context as never),
    /few minutes ago/,
  );
});

test("after Stop following, Kaggle decides whether the notebook is free", async () => {
  let time = 0;
  const k = kaggle(["RUNNING", "COMPLETE"], undefined, {
    clock: () => time,
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  await k.engine.requestCancel(executionRef);
  time = 5 * 60 * 1000;
  await assert.rejects(
    k.engine.submit(request(), context as never),
    /still running/,
  );
  const again = await k.engine.submit(request(), context as never);
  assert.ok("executionRef" in again, "once Kaggle says it ended");
});

for (const state of ["QUEUED", "NEW_SCRIPT"]) {
  test(`a notebook Kaggle says is ${state} is not replaced`, async () => {
    let pushes = 0;
    const engine = createKaggleEngine({
      // Its mechanics, whatever the catalog allows of the recipe.
      licenceOf: wholeLicence,
      // Withdrawn since 2026-11-29, and still the recipes these runs are of.
      alsoOffered: WITHDRAWN,
      cli: async (args) => {
        if (args[1] === "list") return { stdout: "Not found\n" };
        if (args[1] === "push") pushes++;
        return { stdout: `KernelWorkerStatus.${state}` };
      },
      username: "someone",
      folderRoot,
      scriptFor: async () => SCRIPT,
    });
    await assert.rejects(
      engine.submit(request(), context as never),
      /still running/,
    );
    assert.equal(pushes, 0);
  });
}

test("a notebook Kaggle does not know is a new one", async () => {
  const k = kaggle(["QUEUED"]);
  assert.ok(
    "executionRef" in (await k.engine.submit(request(), context as never)),
  );
  assert.ok(
    !k.calls
      .slice(
        0,
        k.calls.findIndex((c) => c[1] === "push"),
      )
      .some((c) => c[1] === "pull"),
    "nothing to read yet",
  );
});

test("nothing goes to a notebook not reported as private", async () => {
  const calls: string[] = [];
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      calls.push(args[1]);
      if (args[1] === "pull") {
        writeFileSync(
          path.join(args[4], "kernel-metadata.json"),
          JSON.stringify({ is_private: false }),
        );
        return { stdout: "" };
      }
      return { stdout: "KernelWorkerStatus.COMPLETE" };
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await assert.rejects(
    engine.submit(request(), context as never),
    /does not report this notebook as private/,
  );
  assert.ok(!calls.includes("push"));
});

test("nothing goes if privacy cannot be read", async () => {
  const calls: string[] = [];
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      calls.push(args[1]);
      if (args[1] === "pull") throw new Error("network down");
      return { stdout: "KernelWorkerStatus.COMPLETE" };
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await assert.rejects(
    engine.submit(request(), context as never),
    /Could not confirm/,
  );
  assert.ok(!calls.includes("push"));
});

test("a permission problem that is not a missing notebook stops a push", async () => {
  const calls: string[] = [];
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      calls.push(args[1]);
      throw new Error("403 Client Error: Forbidden 404");
    },
    username: "abc404",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await assert.rejects(engine.submit(request(), context as never));
  assert.deepEqual(calls, ["status"]);
});

test("a finished run keeps only its video", async () => {
  let where = "";
  const k = kaggle(["COMPLETE"], (runId, folder) => {
    where = folder;
    good(runId, folder);
    writeFileSync(path.join(folder, `${wan.slug}.log`), "the prompt");
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  assert.equal((await k.engine.status(executionRef)).state, "succeeded");
  assert.deepEqual(readdirSync(where), [wan.output]);
  assert.deepEqual(readdirSync(path.dirname(where)), ["output"], "no script");
});

test("an earlier run's receipt does not stay either", async () => {
  let where = "";
  const k = kaggle(["COMPLETE"], (_id, folder) => {
    where = folder;
    good("someone-else", folder);
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  await k.engine.status(executionRef);
  assert.ok(!existsSync(where));
});

test("a receipt too large to be one is refused, though it reads", async () => {
  let time = 0;
  const k = kaggle(
    ["COMPLETE"],
    (runId, folder) => {
      good(runId, folder);
      const big = {
        runId,
        stage: "done",
        verified: true,
        frames: wan.frames,
        sha256: hash,
        padding: "x".repeat(2 * 1024 * 1024),
      };
      writeFileSync(path.join(folder, "receipt.json"), JSON.stringify(big));
    },
    { clock: () => time },
  );
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  assert.equal((await k.engine.status(executionRef)).state, "unknown");
  time = 10 * 60 * 1000;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, /readable result/);
});

test("a killed run says so, from its log, without the log's words", async () => {
  const k = kaggle(["ERROR"], (runId, folder) => {
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({ runId, stage: "generating", error: null }),
    );
    // Exactly as a real killed run's log has it, with its output after.
    writeFileSync(
      path.join(folder, `${wan.slug}.log`),
      '[{"stream_name":"stderr","time":1,"data":"30/30 the prompt\\n"}\r\n' +
        ',{"stream_name":"stderr","time":2,"data":"Killed\\n"}\r\n' +
        `,{"stream_name":"stderr","time":3,"data":"${"x".repeat(100_000)}"}\r\n]`,
    );
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, /killed the run/);
  // Memory is the likely reason, not a known one.
  assert.equal(answer.failureClass, "providerRejected");
  assert.ok(!answer.diagnostic!.includes("the prompt"));
});

test("a killed run says how far it got, and how much memory was left", async () => {
  const k = kaggle(["ERROR"], (runId, folder) => {
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({
        runId,
        stage: "decoding",
        error: null,
        prompt: "the prompt",
        hostMemory: {
          lowestAvailableBytes: 2 * 1024 ** 3,
          totalBytes: 31 * 1024 ** 3,
          // Read before its own kill: it would say 0 of a run killed for memory.
          cgroupOomKills: 0,
        },
      }),
    );
    writeFileSync(
      path.join(folder, `${wan.slug}.log`),
      '[{"stream_name":"stderr","time":2,"data":"Killed\\n"}]',
    );
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.match(answer.diagnostic!, /killed the run/);
  assert.match(answer.diagnostic!, /reached decoding/);
  assert.match(answer.diagnostic!, /2\.0 GiB of 31\.0 GiB/);
  assert.ok(!answer.diagnostic!.includes("out-of-memory kills"));
  assert.ok(!answer.diagnostic!.includes("the prompt"));
});

test("what a killed run says of itself takes only what it should", () => {
  assert.equal(killedAt({}), "");
  assert.equal(killedAt({ stage: "the prompt" }), "");
  assert.equal(
    killedAt({
      hostMemory: { lowestAvailableBytes: "many", totalBytes: 1 },
    }),
    "",
  );
  // What JSON can say that no machine has.
  for (const [lowestAvailableBytes, totalBytes] of [
    [JSON.parse("1e999"), JSON.parse("1e999")],
    [-5, 1e9],
    [2e9, 1e9],
    [0, 0],
    [1, 1e300],
    [1, 1],
    [1, "1"],
  ])
    assert.equal(
      killedAt({ hostMemory: { lowestAvailableBytes, totalBytes } } as never),
      "",
    );
  assert.equal(killedAt({ hostMemory: "much" } as never), "");
  // The stage it died in has its own figure, when that figure can be believed.
  const memory = { lowestAvailableBytes: 2 ** 30, totalBytes: 2 ** 32 };
  assert.match(
    killedAt({
      stage: "decoding",
      hostMemory: {
        ...memory,
        stageAtLowest: "loading",
        byStage: { decoding: { lowestAvailableBytes: 3 * 2 ** 30 } },
      },
    }),
    /During decoding, the lowest was 3\.0 GiB\./,
  );
  // Nor one lower than the lowest of the whole run, which cannot be.
  assert.ok(
    !killedAt({
      stage: "decoding",
      hostMemory: {
        lowestAvailableBytes: 2 ** 31,
        totalBytes: 2 ** 32,
        byStage: { decoding: { lowestAvailableBytes: 2 ** 30 } },
      },
    }).includes("During"),
  );
  // Nor does this let a receipt's own word for a stage through.
  assert.ok(
    !killedAt({
      stage: "the prompt",
      hostMemory: {
        ...memory,
        byStage: { "the prompt": { lowestAvailableBytes: 2 ** 30 } },
      },
    }).includes("the prompt"),
  );
  for (const byStage of [
    { decoding: { lowestAvailableBytes: 2 ** 40 } },
    { decoding: null },
    "much",
    null,
  ])
    assert.ok(
      !killedAt({
        stage: "decoding",
        hostMemory: { ...memory, byStage } as never,
      }).includes("During"),
    );
  // Where it was lowest is named, and only by the script's own names.
  const figures = { lowestAvailableBytes: 2 ** 30, totalBytes: 2 ** 31 };
  assert.match(
    killedAt({ hostMemory: { ...figures, stageAtLowest: "loading" } }),
    /At its lowest, during loading, 1\.0 GiB of 2\.0 GiB .*sudden drop/,
  );
  assert.match(
    killedAt({ hostMemory: { ...figures, stageAtLowest: "the prompt" } }),
    /^At its lowest 1\.0 GiB of 2\.0 GiB/,
  );
});

test("a run that failed otherwise is not said to be killed", async () => {
  const k = kaggle(["ERROR"], (runId, folder) => {
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({ runId, stage: "generating", error: null }),
    );
    writeFileSync(
      path.join(folder, `${wan.slug}.log`),
      '[{"stream_name":"stdout","time":1,"data":"Killed by a word\\nKilled\\nprompt\\n"}]',
    );
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.diagnostic, "The run failed on Kaggle.");
});

test("a receipt that reads as nothing ends the run, once settled", async () => {
  let time = 0;
  const k = kaggle(
    ["COMPLETE"],
    (_id, folder) => writeFileSync(path.join(folder, "receipt.json"), "null"),
    { clock: () => time },
  );
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  time = 10 * 60 * 1000;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, /readable result/);
});

test("a finished run with no video is fetched again, then ends", async () => {
  let time = 0;
  const k = kaggle(
    ["COMPLETE"],
    (runId, folder) => {
      good(runId, folder);
      rmSync(path.join(folder, wan.output));
    },
    { clock: () => time },
  );
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  let answer = await k.engine.status(executionRef);
  for (let i = 0; i < 3; i++) {
    assert.equal(answer.state, "unknown");
    assert.match(answer.diagnostic!, /did not come down/);
    time += 6 * 60 * 1000;
    answer = await k.engine.status(executionRef);
  }
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, /still on its notebook/);
});

test("a warning stays beside a failed answer", async () => {
  const k = kaggle(
    ["COMPLETE"],
    (runId, folder) =>
      writeFileSync(
        path.join(folder, "receipt.json"),
        JSON.stringify({ runId, stage: "failed", error: "out of memory" }),
      ),
    { privateAnswer: false },
  );
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, /private/);
  assert.match(answer.diagnostic!, /out of memory/);
});

test("failing to fetch a result is tried again, however late", async () => {
  let time = 0;
  let tries = 0;
  const k = kaggle(
    ["COMPLETE"],
    (runId, folder) => {
      tries++;
      if (tries === 1) throw new Error("connection reset");
      good(runId, folder);
    },
    { clock: () => time },
  );
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  time = 10 * 60 * 1000;
  const first = await k.engine.status(executionRef);
  assert.equal(first.state, "unknown");
  assert.match(first.diagnostic!, /connection reset/);
  assert.equal((await k.engine.status(executionRef)).state, "succeeded");
});

test("the empty notebook a refused first push leaves does not lock the model out", async () => {
  // As real Kaggle answered on 2026-11-07, after refusing a first push.
  const EMPTY =
    "404 Client Error: Not Found for url: https://api.kaggle.com/v1/kernels.KernelsApiService/GetKernelSessionStatus";
  const send = async (
    list: () => string,
    pull: () => Record<string, unknown> | null = () => null,
    status = EMPTY,
  ) => {
    let pushes = 0;
    const engine = createKaggleEngine({
      // Its mechanics, whatever the catalog allows of the recipe.
      licenceOf: wholeLicence,
      // Withdrawn since 2026-11-29, and still the recipes these runs are of.
      alsoOffered: WITHDRAWN,
      cli: async (args) => {
        if (args[1] === "list") return { stdout: list() };
        if (args[1] === "push") {
          pushes++;
          return { stdout: "successfully pushed" };
        }
        if (args[1] === "pull") {
          const answer = pull();
          if (!answer) throw new Error("nothing to pull");
          writeFileSync(
            path.join(args[4], "kernel-metadata.json"),
            JSON.stringify(answer),
          );
          return { stdout: "" };
        }
        if (args[1] === "status" && !pushes) throw new Error(status);
        return { stdout: 'has status "KernelWorkerStatus.RUNNING"' };
      },
      username: "someone",
      folderRoot,
      scriptFor: async () => SCRIPT,
    });
    await engine.submit(request(), context as never);
    return pushes;
  };
  const absent = () => "Not found\n";
  assert.equal(await send(absent), 1);
  assert.equal(await send(absent, () => ({ is_private: true })), 1);
  // What an empty one has to say may lack an answer, and that is not a no.
  assert.equal(await send(absent, () => ({})), 1);
  // Not new, whatever a status says, when the account does hold it.
  await assert.rejects(
    send(() => `ref,title\nsomeone/${wan.slug},t\n`),
    /Could not ask Kaggle/,
  );
  // Nor when its list cannot be read.
  await assert.rejects(
    send(() => {
      throw new Error("no list");
    }),
    /Could not ask Kaggle/,
  );
  // Nor when what it can read of the notebook says it is not private.
  await assert.rejects(
    send(absent, () => ({ is_private: false })),
    /does not report this notebook as private/,
  );
  // A 404 from anything but this question says nothing of a notebook.
  await assert.rejects(
    send(
      absent,
      () => null,
      "404 Client Error: Not Found for url: https://api.kaggle.com/v1/something/else",
    ),
    /Could not ask Kaggle/,
  );
});

test("a refusal from a notebook this service made is not a new notebook", async () => {
  let time = 0;
  const calls: string[] = [];
  let pushes = 0;
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list")
        return {
          stdout: pushes ? `ref,title\nsomeone/${wan.slug},t\n` : "Not found\n",
        };
      calls.push(args[1]);
      if (args[1] === "push") {
        pushes++;
        return { stdout: "successfully pushed" };
      }
      if (args[1] === "pull") {
        writeFileSync(
          path.join(args[4], "kernel-metadata.json"),
          JSON.stringify({ is_private: true }),
        );
        return { stdout: "" };
      }
      throw new Error(MISSING);
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
    now: () => time,
  });
  await engine.submit(request(), context as never);
  time = 5 * 60 * 1000;
  await assert.rejects(
    engine.submit(request(), context as never),
    /Could not ask Kaggle/,
  );
  assert.equal(pushes, 1);
});

test("if privacy cannot be read after the push, the run goes on and says so", async () => {
  let pushes = 0;
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      if (args[1] === "push") {
        pushes++;
        return { stdout: "successfully pushed" };
      }
      if (args[1] === "pull") throw new Error("network down");
      if (!pushes) throw new Error(MISSING);
      return { stdout: "KernelWorkerStatus.RUNNING" };
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  const { executionRef } = (await engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await engine.status(executionRef);
  ExecutionStatusSchema.parse(answer);
  assert.equal(answer.state, "running");
  assert.match(answer.diagnostic!, /Could not confirm/);
});

test("a failed run leaves nothing here", async () => {
  let where = "";
  const k = kaggle(["COMPLETE"], (runId, folder) => {
    where = folder;
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({ runId, stage: "done", verified: false, prompt: "x" }),
    );
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  assert.equal((await k.engine.status(executionRef)).state, "failed");
  assert.ok(!existsSync(path.dirname(where)));
});

test("a refused start leaves no folder", async () => {
  const before = readdirSync(folderRoot).length;
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async () => ({ stdout: "KernelWorkerStatus.RUNNING" }),
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await assert.rejects(engine.submit(request(), context as never));
  assert.equal(readdirSync(folderRoot).length, before);
});

test("old folders are swept, and only this engine's", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "kaggle-sweep-test-"));
  try {
    const old = path.join(root, "yamakan-kaggle-work-old");
    const recent = path.join(root, "yamakan-kaggle-work-recent");
    const other = path.join(root, "yamakan-kaggle-run-other");
    for (const f of [old, recent, other]) mkdirSync(f);
    const long = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    utimesSync(old, long, long);
    utimesSync(other, long, long);
    createKaggleEngine({
      // Its mechanics, whatever the catalog allows of the recipe.
      licenceOf: wholeLicence,
      // Withdrawn since 2026-11-29, and still the recipes these runs are of.
      alsoOffered: WITHDRAWN,
      cli: async () => ({ stdout: "" }),
      username: "someone",
      folderRoot: root,
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!existsSync(old));
    assert.ok(existsSync(recent));
    assert.ok(existsSync(other));
    assert.ok(statSync(recent).isDirectory());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("not being able to ask stops a push", async () => {
  const calls: string[] = [];
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      calls.push(args[1]);
      throw new Error("network down");
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
  });
  await assert.rejects(
    engine.submit(request(), context as never),
    /Could not ask Kaggle/,
  );
  assert.deepEqual(calls, ["status"]);
});

test("questions at once share one answer", async () => {
  let downloads = 0;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let pushes = 0;
  let runId = "";
  const engine = createKaggleEngine({
    // Its mechanics, whatever the catalog allows of the recipe.
    licenceOf: wholeLicence,
    // Withdrawn since 2026-11-29, and still the recipes these runs are of.
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "list") return { stdout: "Not found\n" };
      if (args[1] === "push") {
        pushes++;
        const script = readFileSync(path.join(args[3], "run.py"), "utf8");
        runId = JSON.parse(
          Buffer.from(
            /b64decode\("([^"]+)"\)/.exec(script)![1],
            "base64",
          ).toString(),
        ).runId;
        return { stdout: "successfully pushed" };
      }
      if (args[1] === "pull") {
        writeFileSync(
          path.join(args[4], "kernel-metadata.json"),
          JSON.stringify({ is_private: true }),
        );
        return { stdout: "" };
      }
      if (!pushes) throw new Error(MISSING);
      return { stdout: "KernelWorkerStatus.COMPLETE" };
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
    download: async (_r, folder) => {
      downloads++;
      await held;
      good(runId, folder);
    },
  });
  const { executionRef } = (await engine.submit(
    request(),
    context as never,
  )) as any;
  const first = engine.status(executionRef);
  const second = engine.status(executionRef);
  release();
  assert.equal((await first).state, "succeeded");
  assert.equal((await second).state, "succeeded");
  assert.equal(downloads, 1);
});

test("if Kaggle does not report it private after the push, the run goes on and says so", async () => {
  const k = kaggle(["RUNNING"], undefined, { privateAnswer: false });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "running");
  assert.match(answer.diagnostic!, /does not report this notebook as private/);
});

test("the prompt does not stay on this computer", async () => {
  const k = kaggle(["COMPLETE"], good);
  const { executionRef } = (await k.engine.submit(
    request({ prompt: "NEEDLE-PROMPT" }),
    context as never,
  )) as any;
  await k.engine.status(executionRef);
  const [artifact] = await k.engine.enumerateArtifacts(executionRef);
  assert.ok(artifact, "the video stays");
  assert.deepEqual(k.pushed.was!.sort(), ["kernel-metadata.json", "run.py"]);
  assert.ok(!existsSync(k.pushed.pulledScript!), "nor what the check pulled");
});

test("a video of the wrong length is refused", async () => {
  const k = kaggle(["COMPLETE"], (runId, folder) => {
    good(runId, folder);
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({
        runId,
        stage: "done",
        verified: true,
        frames: 41,
        sha256: hash,
      }),
    );
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const ended = await k.engine.status(executionRef);
  assert.equal(ended.state, "failed");
  assert.equal(ended.failureClass, "invalidArtifact");
});

test("the CLI gets its settings, not this service's environment", () => {
  const env = kaggleCliEnvironment({
    PATH: "p",
    USERPROFILE: "u",
    KAGGLE_CONFIG_DIR: "k",
    HTTPS_PROXY: "x",
    https_proxy: "y",
    YAMAKAN_SECRET: "no",
    GITHUB_TOKEN: "no",
    AWS_SECRET_ACCESS_KEY: "no",
  });
  assert.deepEqual(env, {
    PYTHONUTF8: "1",
    PATH: "p",
    USERPROFILE: "u",
    KAGGLE_CONFIG_DIR: "k",
    HTTPS_PROXY: "x",
    https_proxy: "y",
  });
});

test("an unknown run says so, the way a restart leaves it", async () => {
  const k = kaggle(["RUNNING"]);
  await assert.rejects(k.engine.status("not-known"), /not known here/);
});

test("the page's facts and the recipe say the same", () => {
  for (const r of KAGGLE_RECIPES) {
    const made = CREATE_MODELS.find((m) => m.id === r.model)!;
    assert.deepEqual(
      [made.width, made.height, made.frames, made.fps, made.steps],
      [r.width, r.height, r.frames, r.fps, r.steps],
    );
    assert.equal(made.secondsToMake, r.expectedSeconds);
    const script = readFileSync(`scripts/kaggle/${r.folder}/run.py`, "utf8");
    assert.match(script, new RegExp(`^FRAMES = ${r.frames}\\b`, "m"));
    assert.match(script, new RegExp(`^FPS = ${r.fps}\\b`, "m"));
    assert.match(script, new RegExp(`^STEPS = ${r.steps}\\b`, "m"));
  }
});

// Bounded before anything reads it: a run's output is what Kaggle sent, and a video far larger
// than a few seconds' worth is not hashed or brought in.
for (const [name, over] of [
  ["at its limit is brought in", 0],
  ["one byte over its limit is refused", 1],
] as const)
  test(`a fetched video ${name}`, async () => {
    let time = 0;
    const k = kaggle(["COMPLETE"], good, {
      clock: () => time,
      videoBytes: Buffer.byteLength(VIDEO) - over,
    });
    const { executionRef } = (await k.engine.submit(
      request(),
      context as never,
    )) as any;
    if (!over) {
      assert.equal((await k.engine.status(executionRef)).state, "succeeded");
      return;
    }
    assert.equal((await k.engine.status(executionRef)).state, "unknown");
    time = 10 * 60 * 1000;
    const answer = await k.engine.status(executionRef);
    assert.equal(answer.state, "failed");
    assert.match(answer.diagnostic!, /readable result/);
  });

// Bounded while it arrives, not only once it has: the CLI writes what Kaggle sends, and a
// huge output would fill the disk before anything looked at it.
const stoppedWhileWriting = async (
  why: RegExp,
  options: {
    grow: boolean;
    freeBytes?: (folder: string) => Promise<number>;
    heedStop?: boolean;
    // Space freed after the stop: the same run is fetched again and succeeds.
    spaceFreed?: () => void;
  },
) => {
  let time = 0;
  let downloads = 0;
  let given: AbortSignal | undefined;
  let late = 0;
  let written = "";
  const k = kaggle(["COMPLETE"], undefined, {
    clock: () => time,
    videoBytes: 1000,
    ...(options.freeBytes ? { freeBytes: options.freeBytes } : {}),
    download: async (runId, folder, signal) => {
      written = folder;
      given = signal;
      good(runId, folder);
      // Fetched again once space is freed, it arrives whole.
      if (++downloads > 1 && options.spaceFreed) return;
      // Keeps writing, as a CLI fed a huge output would, until it is stopped: past the
      // 2 MiB a receipt and a log may add within about 32 steps.
      for (let i = 0; i < 400; i++) {
        if (signal?.aborted) {
          if (options.heedStop !== false) return;
          // Ended by force a little later, as a process tree is.
          if (++late > 10) return;
        }
        if (options.grow)
          writeFileSync(
            path.join(folder, wan.output),
            "x".repeat(65536 * (i + 1)),
          );
        await new Promise((r) => setTimeout(r, 5));
      }
    },
  });
  const { executionRef } = (await k.engine.submit(
    request(),
    context as never,
  )) as any;
  const started = Date.now();
  assert.equal((await k.engine.status(executionRef)).state, "unknown");
  // Stopped soon, not after the 2 s the writer would take.
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
  assert.ok(written, "the download began");
  assert.equal(existsSync(written), false, "what it wrote is removed");
  // The CLI was told to stop, whether or not it listened.
  assert.equal(given?.aborted, true);
  if (options.spaceFreed) {
    options.spaceFreed();
    assert.equal((await k.engine.status(executionRef)).state, "succeeded");
    assert.equal(downloads, 2);
    return;
  }
  time = 10 * 60 * 1000;
  const answer = await k.engine.status(executionRef);
  assert.equal(answer.state, "failed");
  assert.match(answer.diagnostic!, why);
};

test("a download growing past what a run makes is stopped and removed", () =>
  stoppedWhileWriting(/readable result/, { grow: true }));

test("a download stopped for a nearly full disk is fetched again once space is freed", () => {
  let free = 0;
  return stoppedWhileWriting(/readable result/, {
    grow: false,
    freeBytes: async () => free,
    spaceFreed: () => (free = 1e15),
  });
});

test("a download that does not heed the stop is still not waited for", () =>
  stoppedWhileWriting(/readable result/, { grow: true, heedStop: false }));

test("what a finished run's receipt says of it is kept, and nothing else of the receipt", async () => {
  const k = kaggle(["RUNNING", "COMPLETE"], (runId, folder) => {
    good(runId, folder);
    const file = path.join(folder, "receipt.json");
    writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(readFileSync(file, "utf8")),
        model: wan.model,
        revision: wan.revision,
        seed: 9,
        python: "3.13.16",
        torch: "2.11.0+cu130",
        packages: ["diffusers==0.36.0"],
        prompt: "the prompt",
        gpus: ["/proc/driver"],
      }),
    );
  });
  const answer = await k.engine.submit(request(), context as never);
  const ref = (answer as { executionRef: string }).executionRef;
  assert.equal((await k.engine.status(ref)).state, "running");
  assert.equal(k.engine.reported!(ref), null);
  assert.equal((await k.engine.status(ref)).state, "succeeded");
  assert.deepEqual(k.engine.reported!(ref), {
    model: { id: wan.model, version: wan.revision },
    seed: 9,
    runtime: {
      python: "3.13.16",
      torch: "2.11.0+cu130",
      packages: ["diffusers==0.36.0"],
    },
  });
});

test("a receipt that says nothing of its run is no failure", async () => {
  const k = kaggle(["COMPLETE"], good);
  const answer = await k.engine.submit(request(), context as never);
  const ref = (answer as { executionRef: string }).executionRef;
  assert.equal((await k.engine.status(ref)).state, "succeeded");
  assert.equal(k.engine.reported!(ref), null);
});

test("the same attempt again is its own run, never a second push; asking another thing is a conflict", async () => {
  const k = kaggle(["RUNNING"]);
  const first = request({ attemptKey: "again" });
  const answer = await k.engine.submit(first, context as never);
  assert.ok("executionRef" in answer);
  assert.deepEqual(
    await k.engine.submit(request({ attemptKey: "again" }), context as never),
    { executionRef: answer.executionRef },
  );
  assert.deepEqual(
    await k.engine.submit(
      request({ attemptKey: "again", prompt: "Another thing" }),
      context as never,
    ),
    { refused: "ATTEMPT_CONFLICT" },
  );
  assert.deepEqual(
    await k.engine.submit(
      request({ attemptKey: "again", leaseGeneration: 0 }),
      context as never,
    ),
    { refused: "INVALID_REQUEST" },
    "a generation below one is not a request at all",
  );
  assert.equal(k.calls.filter((c) => c[1] === "push").length, 1);
});

test("an older generation of the same attempt is stale", async () => {
  const k = kaggle(["RUNNING"]);
  const answer = await k.engine.submit(
    request({ attemptKey: "lease", leaseGeneration: 2 }),
    context as never,
  );
  assert.ok("executionRef" in answer);
  assert.deepEqual(
    await k.engine.submit(
      request({ attemptKey: "lease", leaseGeneration: 1 }),
      context as never,
    ),
    { refused: "STALE_ATTEMPT" },
  );
  assert.equal(k.calls.filter((c) => c[1] === "push").length, 1);
});

test("after a restart, a send whose answer was uncertain is never pushed again", async () => {
  let pushes = 0;
  const engine = createKaggleEngine({
    licenceOf: wholeLicence,
    alsoOffered: WITHDRAWN,
    cli: async (args) => {
      if (args[1] === "push") pushes++;
      return { stdout: "" };
    },
    username: "someone",
    folderRoot,
    scriptFor: async () => SCRIPT,
    // The service's record: no answer was clear, but one came, so the run may have arrived.
    recorded: () => ({
      recipeId: wan.id,
      startedAt: Date.now(),
      videoSha256: null,
      sent: false,
      answered: true,
      remote: null,
      notice: null,
      finished: false,
    }),
  });
  const answer = await engine.submit(
    request({ attemptKey: "uncertain-before" }),
    context as never,
  );
  assert.ok("executionRef" in answer && answer.uncertain);
  assert.equal(pushes, 0);
});

test("with two models offered, each is described and asked for by what it makes", async () => {
  const offered = KAGGLE_RECIPES.filter(
    (r) => (r.operation ?? "textToVideo") === "textToVideo",
  );
  assert.ok(offered.length >= 2, "two text-to-video recipes to tell apart");
  const k = kaggle(["QUEUED"]);
  const [text] = k.engine
    .capabilities()
    .filter((c) => c.operation === "textToVideo");
  assert.ok(text?.available && text.constraints);
  // The operation names every offered recipe's rate, and the widest range of lengths.
  for (const r of offered) {
    const own = k.engine.recipeConstraints!(r.id)!;
    assert.deepEqual(own.fps, [{ num: r.fps, den: 1 }]);
    assert.ok(text.constraints.fps.some((f) => f.num === r.fps));
    assert.ok(text.constraints.minDurationTicks <= own.minDurationTicks);
    assert.ok(text.constraints.maxDurationTicks >= own.maxDurationTicks);
    // Each is refused another's output, before anything is sent.
    const other = offered.find((o) => o.fps !== r.fps)!;
    assert.deepEqual(
      await k.engine.submit(
        request({ recipeId: r.id, output: outputOf(other) }),
        context as never,
      ),
      { refused: "OUTPUT_UNSUPPORTED" },
    );
  }
  assert.equal(k.calls.length, 0, "nothing was sent");
});

test("with two models offered, the service asks a run of each for what that one makes", async () => {
  const k = kaggle(["QUEUED"]);
  const asked: { recipeId: string; fps: unknown; ticks: number }[] = [];
  // What the service asks; nothing is sent.
  const adapter = Object.assign(k.engine, {
    async submit(...args: Parameters<typeof k.engine.submit>) {
      const [r] = args;
      if (r.output.kind === "video")
        asked.push({
          recipeId: r.recipeId,
          fps: r.output.fps,
          ticks: r.output.durationTicks,
        });
      return { refused: "ENGINE_DISABLED" as const };
    },
  });
  const service = createGenerationService({
    adapter,
    store: {
      exportProject: async () => ({
        name: "Two",
        output: { fps: { num: 30, den: 1 } },
        assets: [],
      }),
      read: () => undefined,
    } as never,
    resourcePolicyHash: "c".repeat(64),
    permit: noRemoteUse,
  });
  for (const r of KAGGLE_RECIPES.filter((x) => !x.operation)) {
    await service
      .start({
        projectId: "p",
        recipe: kaggleRecipeOf(r),
        prompt: "a red door",
        width: r.width,
        height: r.height,
        // As Create asks: the model's own length at the project's 30 fps.
        durationFrames: Math.floor((r.frames / r.fps) * 30),
      })
      .catch(() => {});
    const last = asked.at(-1)!;
    assert.equal(last.recipeId, r.id);
    assert.deepEqual(last.fps, { num: r.fps, den: 1 });
    assert.equal(last.ticks, outputOf(r).durationTicks);
  }
  assert.ok(asked.length >= 2, "both text-to-video recipes were asked");
});

// MPR-206: the conformance kit, over a Kaggle that remembers what it was sent across adapters,
// so a new adapter over it, with the run's record, is this service after a restart. Each push
// that lands is one send. Kaggle has no way to stop a run, so a run goes on there.
engineConformance("kaggle", async () => {
  const cog = KAGGLE_RECIPES.find((r) => r.id === "kaggle-cogvideox-2b")!;
  const root = mkdtempSync(path.join(folderRoot, "conformance-"));
  const video = Buffer.alloc(4096, 7);
  const videoHash = createHash("sha256").update(video).digest("hex");
  type Outcome = "succeeded" | "running" | "failed" | "lost" | "corrupt";
  const world = {
    clock: Date.parse("2026-11-30T00:00:00Z"),
    pushes: 0,
    runId: null as string | null,
    outcome: "succeeded" as Outcome,
    push: "answered" as "answered" | "answerLost" | "neverLanded",
    records: new Map<
      string,
      { startedAt: number; sent: boolean; notice: string | null }
    >(),
  };
  const states: Record<Outcome, string> = {
    succeeded: "COMPLETE",
    running: "RUNNING",
    failed: "ERROR",
    lost: "COMPLETE",
    corrupt: "COMPLETE",
  };
  const cli: KaggleCli = async (args) => {
    if (args[1] === "list") return { stdout: "Not found\n" };
    if (args[1] === "status") {
      if (!world.runId) throw new Error(MISSING);
      return {
        stdout: `has status "KernelWorkerStatus.${states[world.outcome]}"`,
      };
    }
    if (args[1] === "push") {
      if (world.push === "neverLanded") throw new Error("connection reset");
      world.pushes++;
      const script = readFileSync(path.join(args[3], "run.py"), "utf8");
      const encoded = /b64decode\("([^"]+)"\)/.exec(script)![1];
      world.runId = JSON.parse(Buffer.from(encoded, "base64").toString()).runId;
      if (world.push === "answerLost") throw new Error("connection reset");
      return { stdout: "Kernel version 1 successfully pushed." };
    }
    if (args[1] === "pull") {
      writeFileSync(
        path.join(args[4], "kernel-metadata.json"),
        JSON.stringify({ is_private: true }),
      );
      writeFileSync(path.join(args[4], "script.py"), "the prompt");
      return { stdout: "" };
    }
    throw new Error(`unexpected ${args}`);
  };
  // What a run leaves for its download, by what became of it.
  const download = async (_r: unknown, folder: string) => {
    const runId =
      world.outcome === "lost" ? "an-earlier-run" : (world.runId ?? "");
    if (world.outcome === "failed") {
      writeFileSync(
        path.join(folder, "receipt.json"),
        JSON.stringify({ runId, stage: "failed", error: "CUDA error" }),
      );
      return;
    }
    writeFileSync(
      path.join(folder, cog.output),
      world.outcome === "corrupt" ? Buffer.alloc(4096, 9) : video,
    );
    writeFileSync(
      path.join(folder, "receipt.json"),
      JSON.stringify({
        runId,
        stage: "done",
        verified: true,
        frames: cog.frames,
        sha256: videoHash,
      }),
    );
  };
  let attempts = 0;
  let imported = 0;
  const make = (over: object = {}) =>
    request({
      recipeId: cog.id,
      attemptKey: `conformance-${++attempts}`,
      ...over,
    });
  const asset = (role: string) => ({
    role,
    asset: {
      assetVersionId: "a",
      sha256: "0".repeat(64),
      mediaType: "image/png",
    },
  });
  // A run is asked of again only once Kaggle can show it: the service's record says when it was
  // sent, and the clock moves on past the time a push takes to settle.
  const adapter = () => {
    const engine = createKaggleEngine({
      cli,
      username: "someone",
      folderRoot: root,
      scriptFor: async () => SCRIPT,
      download,
      watchMs: 10,
      stopGraceMs: 1000,
      now: () => world.clock,
      recorded: (ref) => {
        const record = world.records.get(ref);
        return record
          ? {
              recipeId: cog.id,
              startedAt: record.startedAt,
              videoSha256: null,
              sent: record.sent,
              remote: null,
              notice: record.notice,
              finished: false,
            }
          : null;
      },
    });
    const submit = engine.submit.bind(engine);
    const status = engine.status.bind(engine);
    return Object.assign(engine, {
      // Each look is some minutes later: a run is fetched again after a while, as in real time.
      async status(ref: string) {
        world.clock += 6 * 60 * 1000;
        return status(ref);
      },
      async submit(...args: Parameters<typeof engine.submit>) {
        const startedAt = world.clock;
        const answer = await submit(...args);
        if ("executionRef" in answer) {
          world.records.set(answer.executionRef, {
            startedAt,
            sent: !answer.uncertain,
            notice: answer.notice ?? null,
          });
          world.clock += 30 * 60 * 1000;
        }
        return answer;
      },
    });
  };
  const becomes = (outcome: Outcome, push: typeof world.push) => () => {
    world.outcome = outcome;
    world.push = push;
  };
  return {
    reset: () => {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      world.pushes = 0;
      world.runId = null;
      world.outcome = "succeeded";
      world.push = "answered";
      world.records.clear();
    },
    adapter,
    request: (over) => make(over),
    refusedRequests: () => [
      {
        request: make({ inputs: [asset("reference")] }),
        reason: "INPUT_UNSUPPORTED",
      },
      {
        request: make({ controls: { cameraYaw: 1 } }),
        reason: "CONTROL_UNSUPPORTED",
      },
      {
        request: make({ recipeId: "not-a-recipe" }),
        reason: "ENGINE_DISABLED",
      },
      { request: make({ inputs: [{}] }), reason: "INVALID_REQUEST" },
    ],
    context: () => context as never,
    sends: () => world.pushes,
    remote: "unstoppable",
    arrange: {
      succeeded: becomes("succeeded", "answered"),
      running: becomes("running", "answered"),
      failed: becomes("failed", "answered"),
      uncertainLanded: becomes("succeeded", "answerLost"),
      uncertainNeverLanded: becomes("succeeded", "neverLanded"),
      lost: becomes("lost", "answered"),
      corruptArtifact: becomes("corrupt", "answered"),
    },
    unavailable: {},
    service: {
      store: {
        exportProject: async () => ({
          name: "Conformance",
          output: { fps: { num: 30, den: 1 } },
          assets: [],
        }),
        read: () => undefined,
        importAsset: async () => {
          imported++;
          throw new Error("Nothing of these checks joins a store.");
        },
      } as never,
      request: {
        projectId: "p",
        recipe: kaggleRecipeOf(cog),
        prompt: "a red door",
        width: cog.width,
        height: cog.height,
        // The model's own length at the project's 30 fps, as Create asks for it.
        durationFrames: Math.floor((cog.frames / cog.fps) * 30),
      },
      imports: () => imported,
    },
  };
});
