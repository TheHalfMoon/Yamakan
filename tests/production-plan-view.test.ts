// MPR-302: the production plan view's reading of a snapshot (src/director/production-plan.ts):
// only a version-2 answer is shown, one stage at most can be acted on, the right action for each
// state, nothing for a stage whose output is not ready, and refusals named by code.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_EXPIRY_MS,
  EXPIRY_CHOICES_MS,
  EXPIRY_KEYS,
  STAGE_KEYS,
  parseSnapshot,
  planRows,
  refusalKey,
  type PlanSnapshot,
} from "../src/director/production-plan.ts";
import { flowSnapshot } from "../core/flow/snapshot.ts";
import { PRODUCTION_MANIFEST } from "../core/director/production-pipeline.ts";
import { PLAN_MESSAGES, planTranslate } from "../src/director/plan-messages.ts";
import { MESSAGES } from "../src/i18n.ts";

const HASH = "a".repeat(64);
const OTHER = "b".repeat(64);
const NAMES = PRODUCTION_MANIFEST.stages.map((s) => s.name);

type Over = Record<string, unknown>;
// A version-2 snapshot of the production pipeline, as the command answers it, with stages changed.
function raw(stages: Record<string, Over> = {}, top: Over = {}) {
  const base = flowSnapshot(PRODUCTION_MANIFEST, null, {
    nowMs: 1_000,
    next: null,
  });
  return JSON.parse(
    JSON.stringify({
      ...base,
      runId: "run-1",
      runVersion: 3,
      projectId: "project-1",
      ...top,
      stages: base.stages.map((s) => ({ ...s, ...stages[s.name] })),
    }),
  );
}
const done = { status: "completed" };
const approved = (hash = HASH) => ({
  status: "completed",
  outputHash: hash,
  humanApproved: true,
  approval: {
    state: "approved",
    approvedOutputHash: hash,
    expiresAtMs: 99_000,
    staleReason: null,
  },
});
const ready = (hash = HASH) => ({
  current: { ready: true, outputHash: hash, problems: [] },
});
const parsed = (value: unknown): PlanSnapshot => {
  const p = parseSnapshot(value);
  assert.ok(p, "parses");
  return p;
};
const actionable = (rows: ReturnType<typeof planRows>) =>
  rows.filter((r) => r.action !== "none");

test("only a version-2 production snapshot is read; anything else is not known", () => {
  assert.ok(parseSnapshot(raw()));
  for (const bad of [
    null,
    undefined,
    "text",
    { ...raw(), formatVersion: 1 },
    { ...raw(), format: "something" },
    { ...raw(), stages: [] },
    { ...raw(), stages: "nine" },
    { ...raw(), runVersion: null },
    raw({ brief: { status: "finished" } }),
    raw({ brief: { approval: { state: "maybe" } } }),
    raw({ script: { current: { ready: true, outputHash: 7, problems: [] } } }),
    raw({
      script: { current: { ready: false, outputHash: null, problems: [{}] } },
    }),
    raw({ shot_list: { summary: { shots: "two" } } }),
  ])
    assert.equal(parseSnapshot(bad), null, JSON.stringify(bad)?.slice(0, 80));
  // A version-1 answer from an older service: no approval or current fields at all.
  const v1 = raw();
  v1.formatVersion = 1;
  for (const s of v1.stages) delete s.approval;
  assert.equal(parseSnapshot(v1), null);
});

test("with no run, the first stage offers Start and nothing else can be acted on", () => {
  const rows = planRows(parsed(raw({}, { runId: null, runVersion: null })));
  assert.equal(rows.length, 9);
  assert.deepEqual(
    actionable(rows).map((r) => [r.stage.name, r.action]),
    [["brief", "start"]],
  );
  assert.deepEqual(
    rows.filter((r) => r.current).map((r) => r.stage.name),
    ["brief"],
  );
});

test("the first unsettled stage is the one to act on, with the action its state calls for", () => {
  const cases: [Record<string, Over>, string, string][] = [
    // brief needs no approval: Mark done.
    [{ brief: ready() }, "brief", "markDone"],
    // script is ready and needs approval: Submit.
    [{ brief: done, script: ready() }, "script", "submit"],
    // script was submitted: Approve.
    [
      {
        brief: done,
        script: {
          status: "awaiting_human",
          outputHash: HASH,
          approval: {
            state: "awaiting",
            approvedOutputHash: null,
            expiresAtMs: null,
            staleReason: null,
          },
          ...ready(),
        },
      },
      "script",
      "approve",
    ],
    // script's approval went stale (the story changed): Submit again with the new output.
    [
      {
        brief: done,
        script: {
          status: "failed",
          outputHash: HASH,
          approval: {
            state: "stale",
            approvedOutputHash: HASH,
            expiresAtMs: 99_000,
            staleReason: "outputChanged",
          },
          ...ready(OTHER),
        },
      },
      "script",
      "submitAgain",
    ],
    // script's approval expired: Submit again.
    [
      {
        brief: done,
        script: {
          ...approved(),
          approval: { ...approved().approval, state: "expired" },
          ...ready(),
        },
      },
      "script",
      "submitAgain",
    ],
    // storyboard was reset by an upstream change and is ready again.
    [
      {
        brief: done,
        script: approved(),
        storyboard: {
          status: "pending",
          approval: {
            state: "stale",
            approvedOutputHash: OTHER,
            expiresAtMs: 99_000,
            staleReason: "upstreamChanged",
          },
          ...ready(),
        },
      },
      "storyboard",
      "submitAgain",
    ],
  ];
  cases.push(
    // restored: waiting for a person, but its approval is from before a restore: Submit again.
    [
      {
        brief: done,
        script: {
          status: "awaiting_human",
          outputHash: HASH,
          approval: {
            state: "stale",
            approvedOutputHash: HASH,
            expiresAtMs: 99_000,
            staleReason: "restored",
          },
          ...ready(),
        },
      },
      "script",
      "submitAgain",
    ],
    // A resubmitted output that changed since: failed with no approval, ready again: Submit.
    [
      {
        brief: done,
        script: { status: "failed", outputHash: OTHER, ...ready() },
      },
      "script",
      "submit",
    ],
    // In progress and ready: Submit.
    [
      { brief: done, script: { status: "in_progress", ...ready() } },
      "script",
      "submit",
    ],
  );
  for (const [stages, stage, action] of cases) {
    const rows = planRows(parsed(raw(stages)));
    const acting = actionable(rows);
    assert.deepEqual(
      acting.map((r) => [r.stage.name, r.action]),
      [[stage, action]],
      `${stage} ${action}`,
    );
    assert.deepEqual(
      rows.filter((r) => r.current).map((r) => r.stage.name),
      [stage],
    );
    // What the action sends: the output now, or what was submitted for approval.
    assert.equal(
      acting[0].outputHash,
      action === "approve"
        ? HASH
        : stages[stage].current
          ? (stages[stage].current as { outputHash: string }).outputHash
          : null,
    );
  }
});

test("a stage whose output is not ready lists its problems and offers nothing", () => {
  const rows = planRows(
    parsed(
      raw({
        brief: {
          current: {
            ready: false,
            outputHash: null,
            problems: [{ code: "STORY_MISSING", message: "x" }],
          },
        },
      }),
    ),
  );
  assert.deepEqual(actionable(rows), []);
  assert.deepEqual(rows[0].problems, ["STORY_MISSING"]);
  assert.equal(rows[0].current, true);
});

test("a record stage is acted on from the output asked for when it is next, and nothing without it", () => {
  const settledToShotList = {
    brief: done,
    script: approved(),
    storyboard: approved(),
    shot_list: approved(),
  };
  const snap = parsed(raw(settledToShotList));
  assert.equal(snap.stages[4].current, null);
  assert.deepEqual(actionable(planRows(snap)), []);
  const rows = planRows(snap, { ready: true, outputHash: OTHER, problems: [] });
  assert.deepEqual(
    actionable(rows).map((r) => [r.stage.name, r.action, r.outputHash]),
    [["model_selection", "markDone", OTHER]],
  );
  const missing = planRows(snap, {
    ready: false,
    outputHash: null,
    problems: ["EXPORT_MANIFEST_MISSING"],
  });
  assert.deepEqual(actionable(missing), []);
  assert.deepEqual(missing[4].problems, ["EXPORT_MANIFEST_MISSING"]);
});

test("a finished plan offers nothing", () => {
  const all = Object.fromEntries(
    NAMES.map((n) => [
      n,
      PRODUCTION_MANIFEST.stages.find((s) => s.name === n)
        ?.human_approval_default
        ? approved()
        : done,
    ]),
  );
  const rows = planRows(parsed(raw(all, { next: { kind: "done" } })));
  assert.deepEqual(actionable(rows), []);
  assert.ok(rows.every((r) => !r.current));
});

test("refusals are named by code, and the approval lengths never pass the command's 30 days", () => {
  assert.equal(refusalKey({ code: "REVISION_CONFLICT" }), "plan.refused.stale");
  assert.equal(refusalKey({ code: "SCOPE_DENIED" }), "plan.agentCannotApprove");
  assert.equal(refusalKey({ code: "VALIDATION" }), "plan.refused.changed");
  assert.equal(refusalKey({ code: "INTERNAL" }), null);
  assert.equal(refusalKey(new Error("x")), null);
  assert.equal(refusalKey(null), null);
  assert.deepEqual(
    [...EXPIRY_CHOICES_MS],
    [3_600_000, 86_400_000, 604_800_000, 2_592_000_000],
  );
  assert.equal(DEFAULT_EXPIRY_MS, 86_400_000);
  assert.ok(EXPIRY_CHOICES_MS.every((ms) => ms > 0 && ms <= 2_592_000_000));
  for (const ms of EXPIRY_CHOICES_MS) assert.ok(EXPIRY_KEYS[ms]);
});

test("every stage, status, approval, reason, artifact and problem has words in both languages", async () => {
  const { STAGE_OUTPUT_PROBLEMS } = await import("../core/director/outputs.ts");
  const keys: string[] = [
    ...NAMES.map((n) => STAGE_KEYS[n]),
    ...[
      "not_started",
      "pending",
      "in_progress",
      "awaiting_human",
      "completed",
      "failed",
    ].map((s) => `plan.status.${s}`),
    ...["notRequired", "none", "awaiting", "approved", "expired", "stale"].map(
      (s) => `plan.approval.${s}`,
    ),
    ...["restored", "upstreamChanged", "outputChanged"].map(
      (r) => `plan.stale.${r}`,
    ),
    ...PRODUCTION_MANIFEST.stages
      .flatMap((s) => [
        ...(s.produces ?? []),
        ...(s.required_artifacts_in ?? []),
      ])
      .map((a) => `plan.produces.${a}`),
    ...Object.keys(STAGE_OUTPUT_PROBLEMS).map((c) => `plan.problem.${c}`),
  ];
  for (const key of keys)
    for (const lang of ["en", "ar"] as const) {
      assert.ok(Object.hasOwn(PLAN_MESSAGES[lang], key), `${lang} ${key}`);
      const said = planTranslate(lang, key as never, { time: "t", stage: "s" });
      assert.ok(said.trim() && said !== key, `${lang} ${key}`);
    }
});

// The plan's words load with its own chunk (src/director/plan-messages.ts), so the i18n rules are
// checked here for them: the same keys and placeholders in both languages, Arabic in Arabic, and
// the two the page shows before the chunk loads also in the page's own messages.
const placeholders = (text: string) =>
  [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test("the plan's messages exist in English and Arabic with the same placeholders, Arabic in Arabic", () => {
  const keys = Object.keys(PLAN_MESSAGES.en).sort();
  assert.deepEqual(Object.keys(PLAN_MESSAGES.ar).sort(), keys);
  for (const key of keys) {
    const en = PLAN_MESSAGES.en[key as keyof typeof PLAN_MESSAGES.en];
    const ar = PLAN_MESSAGES.ar[key as keyof typeof PLAN_MESSAGES.ar];
    assert.ok(en.trim() && ar.trim(), `${key} is empty`);
    assert.deepEqual(placeholders(ar), placeholders(en), key);
    if (key !== "plan.list.separator")
      assert.match(ar, /[\u0600-\u06ff]/, `${key}: ${ar}`);
  }
  for (const key of ["plan.loading", "plan.unknown"] as const)
    for (const lang of ["en", "ar"] as const)
      assert.equal(MESSAGES[lang][key], PLAN_MESSAGES[lang][key], key);
  // Filled as the page fills its own: inserted text isolated, numbers in the language's digits.
  assert.equal(
    planTranslate("ar", "plan.envelope", { shots: 12, seconds: "3.5" }),
    "عدد اللقطات: \u0661\u0662، المدة الإجمالية: \u20683.5\u2069 ث",
  );
});
