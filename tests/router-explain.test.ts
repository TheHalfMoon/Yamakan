// MPR-305: the router's answer is a pure function of the request and the capability report. Pure
// cases over hand-built reports, then the real command against the real catalog.
import "./fixtures/own-temp.ts";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Scopes,
  execute,
  type CommandContext,
} from "../core/command/registry.ts";
import { toCommandError } from "../core/command/errors.ts";
import type { CapabilityCell } from "../core/engines/capability-report.ts";
import { ENGINE_REASON_MESSAGES } from "../core/engines/reasons.ts";
import { canonicalJson } from "../core/hash/canonical.ts";
import {
  ROUTER_EXPLAIN_LIMIT,
  ROUTER_PROVIDERS_ENABLED,
  explainRoutes,
} from "../core/router/explain.ts";
import { MESSAGES } from "../src/i18n.ts";
import { JobSupervisor } from "../core/jobs.ts";
import { ProjectStore } from "../core/store.ts";

const bases: string[] = [];
const handles: { close(): unknown }[] = [];
after(async () => {
  for (const h of handles.reverse()) await h.close();
  for (const b of bases)
    await rm(b, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
});

const TICKS = 705_600_000;
const LIMITS = {
  width: 720,
  height: 480,
  frames: 49,
  fps: 8,
  steps: 50,
  durationFrames: { min: 49, max: 49 },
  audioOut: false,
  promptWordsRead: 150,
  roles: [] as ("firstFrame" | "reference")[],
  references: null,
};
let serial = 0;
function cell(over: Partial<CapabilityCell> = {}): CapabilityCell {
  serial++;
  return {
    route: "kaggle",
    catalogId: `model-${serial}`,
    identity: {
      host: "huggingface.co",
      model: `org/model-${serial}`,
      revision: "a".repeat(40),
      variant: "base",
    },
    recipeId: `recipe-${serial}`,
    operation: "textToVideo",
    state: "supported",
    reasons: [],
    source: { kind: "evidence", ref: "docs/evidence/x.json", samples: 1 },
    asOf: "2026-11-01",
    limits: structuredClone(LIMITS),
    ...over,
  };
}
const routes = (configured: Record<string, boolean>) =>
  Object.entries(configured).map(([route, on]) => ({
    route: route as CapabilityCell["route"],
    configured: on,
    reason: on ? null : ("ROUTE_NOT_CONFIGURED" as const),
  }));
const ALL = routes({ kaggle: true, comfyui: true, local: true });
const report = (cells: CapabilityCell[], r = ALL) => ({ routes: r, cells });
const codes = (res: ReturnType<typeof explainRoutes>) =>
  res.rejected.map((r) => [r.routeId, r.recipeId, r.reasonCode]);

test("an empty report: nothing eligible, and why", () => {
  // The three things scripts/qualify-quality-lab.mjs asserts, held here.
  const v1Call = explainRoutes({ operation: "generate" });
  assert.equal(v1Call.providersEnabled, false);
  assert.deepEqual(v1Call.eligible, []);
  assert.ok(v1Call.rejected.some((r) => r.reasonCode === "PROVIDERS_DISABLED"));
  assert.deepEqual(codes(v1Call), [
    ["*", null, "PROVIDERS_DISABLED"],
    ["*", null, "OPERATION_UNSUPPORTED"],
  ]);
  assert.equal(v1Call.format, "yamakan.router-explain/v2");
  assert.equal(ROUTER_PROVIDERS_ENABLED, false);
  assert.match(
    readFileSync(new URL("../core/router/explain.ts", import.meta.url), "utf8"),
    /^export const ROUTER_PROVIDERS_ENABLED = false;$/m,
  );
});

test("survivors in a fixed order: local first, then time, then route and recipe", () => {
  const remoteB = cell({ route: "kaggle", recipeId: "b" });
  const remoteA = cell({ route: "kaggle", recipeId: "a" });
  const local = cell({ route: "comfyui", recipeId: "z" });
  const res = explainRoutes(
    { operation: "textToVideo" },
    report([remoteB, remoteA, local]),
  );
  assert.deepEqual(
    res.eligible.map((e) => [e.rank, e.routeId, e.recipeId, e.location]),
    [
      [1, "comfyui", "z", "local"],
      [2, "kaggle", "a", "remote"],
      [3, "kaggle", "b", "remote"],
    ],
  );
  assert.deepEqual(res.order, [
    "location",
    "expectedSeconds",
    "routeId",
    "recipeId",
  ]);
  // No measured seconds are in the catalog yet: every entry says so, and fit was not checked.
  for (const e of res.eligible) {
    assert.equal(e.expectedSeconds, null);
    assert.equal(e.fitChecked, false);
    assert.deepEqual(e.model, {
      name: e.model!.name,
      revision: "a".repeat(40),
      licence: null,
    });
  }
  assert.deepEqual(codes(res), [["*", null, "PROVIDERS_DISABLED"]]);
});

test("unsupported, unconfigured and unverified cells are each rejected with their code", () => {
  const cells = [
    cell({
      recipeId: "retired",
      state: "unsupported",
      reasons: ["OFFER_RETIRED"],
    }),
    cell({ route: "local", recipeId: "local-one" }),
    cell({
      recipeId: "candidate",
      state: "unverified",
      reasons: ["NOT_QUALIFIED"],
    }),
    cell({ recipeId: "ok" }),
  ];
  const res = explainRoutes(
    { operation: "textToVideo" },
    report(cells, routes({ kaggle: true, comfyui: false, local: false })),
  );
  assert.deepEqual(
    res.eligible.map((e) => e.recipeId),
    ["ok"],
  );
  assert.deepEqual(codes(res), [
    ["*", null, "PROVIDERS_DISABLED"],
    ["kaggle", "candidate", "NOT_QUALIFIED"],
    ["kaggle", "retired", "OFFER_RETIRED"],
    ["local", "local-one", "ROUTE_NOT_CONFIGURED"],
  ]);
  // An unverified cell never appears, whatever else is said of it.
  for (const r of res.rejected)
    assert.equal(r.detail, ENGINE_REASON_MESSAGES[r.reasonCode]);
});

test("a request that does not fit a cell is rejected for that cell", () => {
  const fixed = cell({ recipeId: "fixed" });
  const picture = cell({
    recipeId: "picture",
    operation: "imageToVideo",
    limits: { ...structuredClone(LIMITS), roles: ["firstFrame"] },
  });
  const ask = (extra: object, cells = [fixed]) =>
    explainRoutes({ operation: cells[0].operation, ...extra }, report(cells));
  const output = {
    width: 720,
    height: 480,
    durationTicks: Math.round((49 / 8) * TICKS),
    fps: { num: 8, den: 1 },
    audio: false,
  };
  const fits = ask({ output });
  assert.equal(fits.eligible.length, 1);
  assert.equal(fits.eligible[0].fitChecked, true);
  const reasonFor = (extra: object, cells = [fixed]) =>
    ask(extra, cells).rejected.find((r) => r.routeId !== "*")?.reasonCode;
  assert.equal(
    reasonFor({ output: { ...output, width: 721 } }),
    "OUTPUT_UNSUPPORTED",
  );
  assert.equal(
    reasonFor({
      output: { ...output, durationTicks: output.durationTicks + 1 },
    }),
    "OUTPUT_UNSUPPORTED",
  );
  assert.equal(
    reasonFor({ output: { ...output, fps: { num: 24, den: 1 } } }),
    "OUTPUT_UNSUPPORTED",
  );
  assert.equal(
    reasonFor({ output: { ...output, audio: true } }),
    "OUTPUT_UNSUPPORTED",
  );
  assert.equal(reasonFor({ inputRoles: ["firstFrame"] }), "INPUT_UNSUPPORTED");
  assert.equal(reasonFor({ controls: ["camera"] }), "CONTROL_UNSUPPORTED");
  assert.equal(
    ask({ inputRoles: ["firstFrame"] }, [picture]).eligible.length,
    1,
  );
});

test("an operation no route does gets one reason, not one per cell", () => {
  const res = explainRoutes({ operation: "paint.mural" }, report([cell()]));
  assert.deepEqual(res.eligible, []);
  assert.deepEqual(codes(res), [
    ["*", null, "PROVIDERS_DISABLED"],
    ["*", null, "OPERATION_UNSUPPORTED"],
  ]);
});

test("300 cells: at most 256 entries, eligible kept, rejected dropped first", () => {
  const cells = Array.from({ length: 300 }, (_, i) =>
    cell({
      recipeId: `r${String(i).padStart(3, "0")}`,
      ...(i % 2
        ? { state: "unverified" as const, reasons: ["NOT_QUALIFIED" as const] }
        : {}),
    }),
  );
  const res = explainRoutes({ operation: "textToVideo" }, report(cells));
  assert.equal(res.eligible.length, 150);
  assert.equal(res.eligible.length + res.rejected.length, ROUTER_EXPLAIN_LIMIT);
  assert.equal(res.truncated, true);
  assert.equal(res.rejected[0].reasonCode, "PROVIDERS_DISABLED");
  assert.ok(new TextEncoder().encode(JSON.stringify(res)).length < 256 * 1024);
});

test("the same cells in any order give the same bytes; a duplicate is one entry", () => {
  const cells = [
    cell({ recipeId: "b" }),
    cell({ route: "comfyui", recipeId: "c" }),
    cell({ recipeId: "a", state: "unverified", reasons: ["NOT_QUALIFIED"] }),
  ];
  const twin = structuredClone(cells[0]);
  const one = canonicalJson(
    explainRoutes({ operation: "textToVideo" }, report([...cells, twin])),
  );
  const two = canonicalJson(
    explainRoutes(
      { operation: "textToVideo" },
      report([twin, cells[2], cells[1], cells[0]]),
    ),
  );
  assert.equal(one, two);
  assert.equal(JSON.parse(one).eligible.length, 2);
});

test("a route that is not one of this service's own is a hosted provider, and off", () => {
  const hosted = cell({
    route: "replicate" as CapabilityCell["route"],
    recipeId: "h",
  });
  const res = explainRoutes(
    { operation: "textToVideo" },
    report(
      [hosted],
      [
        ...ALL,
        {
          route: "replicate" as CapabilityCell["route"],
          configured: true,
          reason: null,
        },
      ],
    ),
  );
  assert.deepEqual(res.eligible, []);
  assert.deepEqual(codes(res).at(-1), ["replicate", "h", "PROVIDERS_DISABLED"]);
});

test("region and budget are accepted, not applied, and said to be", () => {
  const res = explainRoutes(
    { operation: "textToVideo", region: "eu", remainingBudgetMinor: 0 },
    report([cell()]),
  );
  assert.deepEqual(res.notApplied, ["region", "remainingBudgetMinor"]);
  assert.equal(res.eligible.length, 1);
});

test("a request outside the bounds is refused before any report is built", () => {
  for (const bad of [
    { operation: "textToVideo", extra: 1 },
    {
      operation: "textToVideo",
      output: {
        width: 0,
        height: 480,
        durationTicks: 1,
        fps: { num: 8, den: 1 },
        audio: false,
      },
    },
    {
      operation: "textToVideo",
      output: {
        width: 8193,
        height: 480,
        durationTicks: 1,
        fps: { num: 8, den: 1 },
        audio: false,
      },
    },
    {
      operation: "textToVideo",
      output: {
        width: 720,
        height: 480,
        durationTicks: TICKS * 601,
        fps: { num: 8, den: 1 },
        audio: false,
      },
    },
    {
      operation: "textToVideo",
      output: {
        width: 720,
        height: 480,
        durationTicks: 1,
        fps: { num: 8, den: 0 },
        audio: false,
      },
    },
    { operation: "textToVideo", inputRoles: Array(9).fill("source") },
    { operation: "textToVideo", inputRoles: ["first frame"] },
    { operation: "textToVideo", controls: ["a.b"] },
    { operation: "textToVideo", controls: ["a/b"] },
  ])
    assert.throws(() => explainRoutes(bad), /./, JSON.stringify(bad));
});

test("every code the router can say has a sentence and both translations", () => {
  for (const code of [
    "PROVIDERS_DISABLED",
    "OPERATION_UNSUPPORTED",
    "NOT_QUALIFIED",
    "ROUTE_NOT_CONFIGURED",
    "CONTROL_UNSUPPORTED",
    "INPUT_UNSUPPORTED",
    "OUTPUT_UNSUPPORTED",
    "OFFER_RETIRED",
    "RIGHTS_UNQUALIFIED",
    "OPERATION_NOT_OFFERED",
    "ENGINE_DISABLED",
  ]) {
    assert.ok(ENGINE_REASON_MESSAGES[code], code);
    assert.ok(
      (MESSAGES.en as Record<string, string>)[`engine.reason.${code}`],
      code,
    );
    assert.ok(
      (MESSAGES.ar as Record<string, string>)[`engine.reason.${code}`],
      code,
    );
  }
});

// The real command, on the real catalog. The Kaggle program named is not there: nothing may run it.
async function context(over: Partial<CommandContext> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-router-"));
  bases.push(root);
  const store = new ProjectStore(root);
  handles.push(store);
  await store.initialize();
  const queue = new JobSupervisor(store);
  handles.push(queue);
  return {
    store,
    queue,
    principal: { id: "local-client", scopes: new Set(Scopes) },
    ...over,
  } as CommandContext;
}
const KAGGLE = {
  cli: path.join(tmpdir(), "no-such-folder", "kaggle.exe"),
  username: "someone",
};
const ask = async (ctx: CommandContext, operation: string, input = {}) =>
  (await execute(ctx, operation, input)).result as any;

test("the command: nothing configured, then Kaggle, against generation options", async () => {
  const none = await ask(await context(), "yamakan.router.explain", {
    operation: "textToVideo",
  });
  assert.deepEqual(none.eligible, []);
  assert.ok(
    none.rejected.some(
      (r: any) =>
        r.reasonCode === "ROUTE_NOT_CONFIGURED" ||
        r.reasonCode === "NOT_QUALIFIED" ||
        r.reasonCode === "RIGHTS_UNQUALIFIED",
    ),
  );
  const ctx = await context({ kaggle: KAGGLE });
  for (const operation of ["textToVideo", "imageToVideo"]) {
    const routed = await ask(ctx, "yamakan.router.explain", { operation });
    const options = await ask(ctx, "yamakan.generation.options");
    const offered = options.models
      .filter((m: any) => m.operation === operation)
      .map((m: any) => m.recipeId)
      .sort();
    assert.deepEqual(
      routed.eligible
        .filter((e: any) => e.routeId === "kaggle")
        .map((e: any) => e.recipeId)
        .sort(),
      offered,
      operation,
    );
    const named = new Set([
      ...routed.eligible.map((e: any) => e.recipeId),
      ...routed.rejected.map((r: any) => r.recipeId),
    ]);
    for (const id of offered) assert.ok(named.has(id), id);
    // Same request, same bytes.
    assert.equal(
      canonicalJson(routed),
      canonicalJson(await ask(ctx, "yamakan.router.explain", { operation })),
    );
    assert.doesNotMatch(
      JSON.stringify(routed),
      /someone|no-such-folder|https?:/,
    );
  }
});

test("the command needs project:read", async () => {
  const ctx = await context({
    principal: { id: "agent:x", scopes: new Set(["job:read"]) },
  } as Partial<CommandContext>);
  const error = await execute(ctx, "yamakan.router.explain", {
    operation: "textToVideo",
  }).then(() => null, toCommandError);
  assert.equal(error?.code, "SCOPE_DENIED");
});

test("two models' cells on one route, both without a recipe, are two rejections", () => {
  const one = cell({
    route: "local",
    recipeId: null,
    state: "unsupported",
    reasons: ["OPERATION_NOT_OFFERED"],
  });
  const other = cell({
    route: "local",
    recipeId: null,
    state: "unverified",
    reasons: ["NOT_QUALIFIED"],
  });
  const res = explainRoutes({ operation: "textToVideo" }, report([one, other]));
  assert.deepEqual(
    res.rejected
      .filter((r) => r.routeId !== "*")
      .map((r) => [r.catalogId, r.reasonCode])
      .sort(),
    [
      [one.catalogId, "OPERATION_NOT_OFFERED"],
      [other.catalogId, "NOT_QUALIFIED"],
    ].sort(),
  );
});

test("an unsupported cell keeps its own reason on a route not set up; an unverified one gets the route's", () => {
  const res = explainRoutes(
    { operation: "textToVideo" },
    report(
      [
        cell({
          recipeId: "gone",
          state: "unsupported",
          reasons: ["RIGHTS_UNQUALIFIED"],
        }),
        cell({
          recipeId: "maybe",
          state: "unverified",
          reasons: ["NOT_QUALIFIED"],
        }),
      ],
      routes({ kaggle: false, comfyui: false, local: false }),
    ),
  );
  assert.deepEqual(res.eligible, []);
  assert.deepEqual(codes(res).slice(1), [
    ["kaggle", "gone", "RIGHTS_UNQUALIFIED"],
    ["kaggle", "maybe", "ROUTE_NOT_CONFIGURED"],
  ]);
});

test("with 256 or more eligible routes, the reason that covers every route still stays", () => {
  const cells = Array.from({ length: 300 }, (_, i) =>
    cell({ recipeId: `e${String(i).padStart(3, "0")}` }),
  );
  const res = explainRoutes({ operation: "textToVideo" }, report(cells));
  assert.equal(res.eligible.length, ROUTER_EXPLAIN_LIMIT - 1);
  assert.deepEqual(codes(res), [["*", null, "PROVIDERS_DISABLED"]]);
  assert.equal(res.truncated, true);
});

test("a request out of bounds is refused VALIDATION by the command, before any report", async () => {
  const ctx = await context();
  for (const bad of [
    {
      operation: "textToVideo",
      output: {
        width: 720,
        height: 0,
        durationTicks: 1,
        fps: { num: 8, den: 1 },
        audio: false,
      },
    },
    {
      operation: "textToVideo",
      output: {
        width: 720,
        height: 480,
        durationTicks: 0,
        fps: { num: 8, den: 1 },
        audio: false,
      },
    },
    { operation: "textToVideo", unknown: true },
  ]) {
    const error = await execute(ctx, "yamakan.router.explain", bad).then(
      () => null,
      toCommandError,
    );
    assert.equal(error?.code, "VALIDATION", JSON.stringify(bad));
  }
});

test("the real command rejects every cell it does not list", async () => {
  const ctx = await context({ kaggle: KAGGLE });
  const { report: real } = await ask(ctx, "yamakan.engines.capabilities");
  for (const operation of ["textToVideo", "imageToVideo", "transcribe"]) {
    const routed = await ask(ctx, "yamakan.router.explain", { operation });
    const cells = real.cells.filter((c: any) => c.operation === operation);
    assert.equal(
      routed.eligible.length +
        routed.rejected.filter((r: any) => r.routeId !== "*").length,
      cells.length,
      operation,
    );
  }
});
