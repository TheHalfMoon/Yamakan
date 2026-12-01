/**
 * MPR-305: what the router answers, over REST and through the real MCP server, with the real
 * service. Run 1 has no route set up; run 2 names a stand-in for the Kaggle CLI (a program this
 * script builds, which only appends to a log). The answers are compared with generation options and
 * with themselves on repeat, and nothing may have been started: the stand-in's log stays empty and
 * the project shows no job and no run. No Kaggle account, quota or network is used. Real Edge makes
 * the token; no media, no model.
 *
 * What this host has is recorded first. A missing browser, compiler or native helper ends BLOCKED,
 * never PASS.
 *
 * Usage: node scripts/qualify-router-explain.mjs [receipt.json]
 */
import { chromium } from "playwright-core";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Operation } from "../core/engines/contract-v2.ts";
import { canonicalJson } from "../core/hash/canonical.ts";
import { explainRoutes } from "../core/router/explain.ts";
import { writeLaunchLink } from "../core/launch.ts";
import { readHost } from "./qualify-host.mjs";

const host = readHost();
const at = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const gitHead = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const receiptOut =
  process.argv[2] ?? at("docs/evidence/qualification/router-explain.json");

const root = mkdtempSync(path.join(tmpdir(), "yamakan-router-explain-"));
const workspace = path.join(root, "workspace");
const standInLog = path.join(root, "kaggle-stand-in.log");
const standIn = path.join(root, "kaggle-stand-in.exe");
const USERNAME = "qualify-router";
const port = 24391;
const url = `http://127.0.0.1:${port}`;
const steps = [];
const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
const runs = {};
const children = [];
let service;
let browser;
let passed = false;
let blocked = null;
let failure = null;

const start = async (extraEnv = {}) => {
  service = fork(at("server/main.ts"), [], {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: workspace,
      YAMAKAN_PORT: String(port),
      ...extraEnv,
    },
    silent: true,
    windowsHide: true,
  });
  children.push(service);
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
};
const stop = async (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, "exit");
  child.kill();
  await gone;
};
const overRest = async (token, operation, parameters) => {
  const response = await fetch(`${url}/api/v1/call`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ apiVersion: 1, operation, parameters }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${operation}: ${body.error.code}`);
  return body.result;
};

// The MCP server as an agent starts it: its token in a file, nothing else.
function connect(token) {
  const file = path.join(root, "agent.token");
  writeFileSync(file, token, { mode: 0o600 });
  const {
    YAMAKAN_MCP_LOCAL_CLIENT: _,
    YAMAKAN_AGENT_TOKEN: __,
    ...env
  } = process.env;
  const child = spawn(process.execPath, [at("mcp/main.ts")], {
    env: {
      ...env,
      YAMAKAN_WORKSPACE: path.join(root, "no-workspace"),
      YAMAKAN_AGENT_TOKEN_FILE: file,
      YAMAKAN_URL: url,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(child);
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let next = 1;
  const request = (method, params) => {
    const id = next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`No answer to ${method}.`)),
        20000,
      );
      waiting.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  };
  return {
    request,
    call: async (operation, args) => {
      const answer = await request("tools/call", {
        name: operation.replaceAll(".", "_"),
        arguments: args,
      });
      if (answer.result?.isError)
        throw new Error(
          `${operation} over MCP: ${answer.result.content[0].text}`,
        );
      return JSON.parse(answer.result.content[0].text);
    },
  };
}

// The router's answer for one request, over REST and over MCP, twice each: the same bytes.
async function explain(token, mcp, request) {
  const t0 = performance.now();
  const rest = await overRest(token, "yamakan.router.explain", request);
  const restMs = performance.now() - t0;
  const t1 = performance.now();
  const viaMcp = await mcp.call("yamakan.router.explain", request);
  const mcpMs = performance.now() - t1;
  const again = await overRest(token, "yamakan.router.explain", request);
  const mcpAgain = await mcp.call("yamakan.router.explain", request);
  const bytes = canonicalJson(rest);
  assert.equal(canonicalJson(viaMcp), bytes, "REST and MCP");
  assert.equal(canonicalJson(again), bytes, "REST repeated");
  assert.equal(canonicalJson(mcpAgain), bytes, "MCP repeated");
  assert.doesNotMatch(
    bytes,
    new RegExp(
      [USERNAME, root.replaceAll("\\", "\\\\\\\\"), "https?:"].join("|"),
    ),
  );
  return {
    request,
    answer: rest,
    restMs: Math.round(restMs * 10) / 10,
    mcpMs: Math.round(mcpMs * 10) / 10,
  };
}

try {
  if (process.platform !== "win32") {
    blocked = "The stand-in is built with the Windows compiler.";
    throw new Error(blocked);
  }
  if (!existsSync(at("native/procd/target/release/yamakan-acl.exe"))) {
    blocked = "The native helpers are not built.";
    throw new Error(blocked);
  }
  // A program the service can name as the Kaggle CLI, which only writes down that it was run.
  const source = path.join(root, "kaggle-stand-in.cs");
  writeFileSync(
    source,
    `class P { static int Main(string[] a) {
  System.IO.File.AppendAllText(${JSON.stringify(standInLog)}, string.Join(" ", a) + "\\n");
  return 1;
} }`,
  );
  try {
    execFileSync(
      path.join(
        process.env.WINDIR,
        "Microsoft.NET",
        "Framework64",
        "v4.0.30319",
        "csc.exe",
      ),
      ["/nologo", `/out:${standIn}`, source],
      { windowsHide: true, stdio: "ignore" },
    );
  } catch (e) {
    blocked = "The Windows C# compiler is not on this host.";
    throw e;
  }
  execFileSync("npm", ["run", "build"], {
    stdio: "inherit",
    windowsHide: true,
    shell: true,
  });

  // Run 1: nothing set up.
  await start();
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
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(
    readFileSync(path.join(workspace, "launch"), "utf8").split("\n")[0].trim(),
  );
  await page.waitForFunction(() => location.hash === "");
  await page.getByRole("tab", { name: "Finish", exact: true }).click();
  await page.locator("details.agent-tools > summary").click();
  await page.getByTestId("agent-access").waitFor();
  await page.getByTestId("agent-access-label").fill("qualify router");
  for (const scope of ["project:write", "job:read"])
    await page.getByTestId(`agent-access-scope-${scope}`).check();
  await page.getByTestId("agent-access-end").selectOption("7");
  await page.getByTestId("agent-access-create").click();
  const box = page.getByTestId("agent-access-token");
  await box.waitFor();
  const token = await box.inputValue();
  assert.match(token, /^[0-9a-f]{64}$/);
  await page.getByTestId("agent-access-done").click();
  await browser.close();
  browser = undefined;
  assert.deepEqual(pageErrors, []);
  step("a person makes an agent token on the page");

  const mcp = connect(token);
  await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qualify", version: "1" },
  });
  const project = await overRest(token, "yamakan.project.create", {
    name: "Router check",
  });
  const projectId = project.projectId ?? project.id;
  assert.ok(projectId, "a project id");

  // A reason for every cell of the operation: listed or rejected, each once.
  const everyCell = async (answer, operation) => {
    const { report } = await overRest(
      token,
      "yamakan.engines.capabilities",
      {},
    );
    const cells = report.cells.filter((c) => c.operation === operation);
    assert.equal(
      answer.eligible.length +
        answer.rejected.filter((r) => r.routeId !== "*").length,
      cells.length,
      operation,
    );
  };
  runs.unconfigured = [];
  for (const operation of Operation.options) {
    const seen = await explain(token, mcp, { operation });
    assert.deepEqual(seen.answer.eligible, [], operation);
    await everyCell(seen.answer, operation);
    assert.equal(seen.answer.providersEnabled, false);
    assert.ok(
      seen.answer.rejected.some((r) => r.reasonCode === "PROVIDERS_DISABLED"),
    );
    runs.unconfigured.push(seen);
  }
  step(
    "no route set up: nothing eligible, a reason for each, REST and MCP alike",
    {
      operations: runs.unconfigured.map((r) => [
        r.request.operation,
        r.answer.rejected.map((x) => x.reasonCode),
      ]),
    },
  );

  // Run 2: the Kaggle route named, through the stand-in.
  await stop(service);
  await start({
    YAMAKAN_KAGGLE_CLI: standIn,
    YAMAKAN_KAGGLE_USERNAME: USERNAME,
  });
  const options = await overRest(token, "yamakan.generation.options", {});
  runs.kaggle = [];
  for (const operation of Operation.options) {
    const seen = await explain(token, mcp, { operation });
    await everyCell(seen.answer, operation);
    const offered = options.models
      .filter((m) => m.operation === operation)
      .map((m) => m.recipeId)
      .sort();
    const eligibleKaggle = seen.answer.eligible
      .filter((e) => e.routeId === "kaggle")
      .map((e) => e.recipeId)
      .sort();
    assert.deepEqual(eligibleKaggle, offered, operation);
    const named = new Set([
      ...seen.answer.eligible.map((e) => e.recipeId),
      ...seen.answer.rejected.map((r) => r.recipeId),
    ]);
    for (const id of offered) assert.ok(named.has(id), id);
    runs.kaggle.push(seen);
  }
  const text = runs.kaggle.find((r) => r.request.operation === "textToVideo");
  assert.ok(text.answer.eligible.length > 0, "a Kaggle recipe is eligible");
  step(
    "Kaggle named: the eligible recipes are those generation options offer",
    {
      eligible: runs.kaggle.map((r) => [
        r.request.operation,
        r.answer.eligible.map((e) => [e.rank, e.routeId, e.recipeId]),
      ]),
      offered: options.models.map((m) => [m.operation, m.recipeId]),
    },
  );

  const first = text.answer.eligible[0];
  const oversize = await explain(token, mcp, {
    operation: "textToVideo",
    output: {
      width: first.limits.width * 2,
      height: first.limits.height,
      durationTicks: Math.round(
        (first.limits.frames / first.limits.fps) * 705_600_000,
      ),
      fps: { num: first.limits.fps, den: 1 },
      audio: false,
    },
  });
  assert.equal(
    oversize.answer.eligible.some((e) => e.recipeId === first.recipeId),
    false,
  );
  assert.ok(
    oversize.answer.rejected.some(
      (r) =>
        r.recipeId === first.recipeId && r.reasonCode === "OUTPUT_UNSUPPORTED",
    ),
  );
  runs.oversize = oversize;
  step("an over-size request is refused for that recipe, OUTPUT_UNSUPPORTED");

  // The filter and sort alone over 256 cells, in this process: the card's target is 5 ms or less,
  // recorded, not enforced. The cells are the real one for the first recipe, under other names.
  const real = (await overRest(token, "yamakan.engines.capabilities", {}))
    .report;
  const model = real.cells.find(
    (c) => c.route === "kaggle" && c.recipeId === first.recipeId,
  );
  const many = {
    routes: real.routes,
    cells: Array.from({ length: 256 }, (_, i) => ({
      ...model,
      route: i % 2 ? "kaggle" : "comfyui",
      recipeId: `r${String(i).padStart(3, "0")}`,
      state: i % 3 ? "supported" : "unverified",
    })),
  };
  const times = [];
  for (let i = 0; i < 25; i++) {
    const t = performance.now();
    explainRoutes({ operation: "textToVideo" }, many);
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const medianMs = Math.round(times[12] * 1000) / 1000;
  runs.filterAndSort256 = {
    cells: 256,
    repeats: 25,
    medianMs,
    maxMs: Math.round(times.at(-1) * 1000) / 1000,
    targetMs: 5,
    withinTarget: medianMs <= 5,
  };
  step("filter and sort over 256 cells, timed", runs.filterAndSort256);

  // Nothing was started.
  const log = existsSync(standInLog) ? readFileSync(standInLog, "utf8") : "";
  assert.equal(log, "", "the stand-in was never run");
  const progress = await overRest(token, "yamakan.progress.read", {
    projectId,
  });
  assert.equal(progress.jobsVisible, true);
  assert.deepEqual(progress.jobs, []);
  assert.deepEqual(progress.runs, []);
  step("nothing started: the stand-in's log is empty, no job and no run", {
    standInLogBytes: Buffer.byteLength(log),
  });
  passed = true;
} catch (e) {
  failure = e instanceof Error ? e.message : String(e);
  console.error(failure);
} finally {
  await browser?.close().catch(() => {});
  for (const child of children) await stop(child).catch(() => {});
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(path.dirname(receiptOut), { recursive: true });
  writeFileSync(
    receiptOut,
    `${JSON.stringify(
      {
        task: "MPR-305",
        gitHead,
        dirty,
        host,
        outcome: passed ? "PASS" : blocked ? "BLOCKED" : "FAIL",
        passed,
        failure,
        steps,
        runs,
      },
      null,
      2,
    )}\n`,
  );
}
console.log(passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", receiptOut);
process.exitCode = passed ? 0 : 1;
