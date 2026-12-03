// MPR-302: the production plan view's reading of a Flow snapshot (version 2). Pure, no React: it
// checks the answer, finds the one stage a person can act on and what they can do there, and
// names refusals by message key. The page renders what this returns and nothing it does not know.
import type { PlanKey } from "./plan-messages.ts";

export const PLAN_PIPELINE = "production";

export const PLAN_STATUSES = [
  "not_started",
  "pending",
  "in_progress",
  "awaiting_human",
  "completed",
  "failed",
] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const APPROVAL_STATES = [
  "notRequired",
  "none",
  "awaiting",
  "approved",
  "expired",
  "stale",
] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

export const STALE_REASONS = [
  "restored",
  "upstreamChanged",
  "outputChanged",
] as const;
export type StaleReason = (typeof STALE_REASONS)[number];

export type PlanOutput = {
  ready: boolean;
  outputHash: string | null;
  problems: string[];
};

export type PlanStage = {
  name: string;
  status: PlanStatus;
  requiresApproval: boolean;
  outputHash: string | null;
  produces: string[];
  requiredArtifactsIn: string[];
  outputKind: string | null;
  current: PlanOutput | null;
  summary: { shots: number; totalDurationTicks: number } | null;
  approval: {
    state: ApprovalState;
    approvedOutputHash: string | null;
    expiresAtMs: number | null;
    staleReason: StaleReason | null;
  };
};

export type PlanSnapshot = {
  pipelineName: string;
  runId: string | null;
  runVersion: number | null;
  generatedAtMs: number;
  done: boolean;
  stages: PlanStage[];
};

const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const nullable = <T>(v: unknown, is: (v: unknown) => v is T): v is T | null =>
  v === null || is(v);
const oneOf =
  <T extends string>(list: readonly T[]) =>
  (v: unknown): v is T =>
    typeof v === "string" && (list as readonly string[]).includes(v);
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 64 && v.every(isString);

function parseOutput(v: unknown): PlanOutput | null | undefined {
  if (v === null) return null;
  const o = v as Record<string, unknown> | undefined;
  if (
    typeof o?.ready !== "boolean" ||
    !nullable(o.outputHash, isString) ||
    !Array.isArray(o.problems) ||
    o.problems.length > 8
  )
    return undefined;
  const problems: string[] = [];
  for (const p of o.problems) {
    const code = (p as { code?: unknown } | null)?.code;
    if (!isString(code)) return undefined;
    problems.push(code);
  }
  return { ready: o.ready, outputHash: o.outputHash, problems };
}

function parseStage(v: unknown): PlanStage | null {
  const s = v as Record<string, unknown> | undefined;
  const a = s?.approval as Record<string, unknown> | undefined;
  const summary = s?.summary as Record<string, unknown> | null | undefined;
  if (
    !s ||
    !isString(s.name) ||
    !oneOf(PLAN_STATUSES)(s.status) ||
    typeof s.requiresApproval !== "boolean" ||
    !nullable(s.outputHash, isString) ||
    !strings(s.produces) ||
    !strings(s.requiredArtifactsIn) ||
    !nullable(s.outputKind, isString) ||
    !a ||
    !oneOf(APPROVAL_STATES)(a.state) ||
    !nullable(a.approvedOutputHash, isString) ||
    !nullable(a.expiresAtMs, isNumber) ||
    !nullable(a.staleReason, oneOf(STALE_REASONS)) ||
    (summary !== null &&
      (!summary ||
        !isNumber(summary.shots) ||
        !isNumber(summary.totalDurationTicks)))
  )
    return null;
  const current = parseOutput(s.current);
  if (current === undefined) return null;
  return {
    name: s.name,
    status: s.status,
    requiresApproval: s.requiresApproval,
    outputHash: s.outputHash,
    produces: s.produces,
    requiredArtifactsIn: s.requiredArtifactsIn,
    outputKind: s.outputKind,
    current,
    summary: summary
      ? {
          shots: summary.shots as number,
          totalDurationTicks: summary.totalDurationTicks as number,
        }
      : null,
    approval: {
      state: a.state,
      approvedOutputHash: a.approvedOutputHash,
      expiresAtMs: a.expiresAtMs,
      staleReason: a.staleReason,
    },
  };
}

/** A version-2 snapshot of the production plan, or null for anything else. */
export function parseSnapshot(value: unknown): PlanSnapshot | null {
  const v = value as Record<string, unknown> | null | undefined;
  if (
    v?.format !== "yamakan.flow-snapshot" ||
    v.formatVersion !== 2 ||
    !isString(v.pipelineName) ||
    !nullable(v.runId, isString) ||
    !nullable(v.runVersion, isNumber) ||
    !isNumber(v.generatedAtMs) ||
    !Array.isArray(v.stages) ||
    v.stages.length === 0 ||
    v.stages.length > 32
  )
    return null;
  const stages: PlanStage[] = [];
  for (const s of v.stages) {
    const stage = parseStage(s);
    if (!stage) return null;
    stages.push(stage);
  }
  // A run needs its version to act on it.
  if (v.runId !== null && v.runVersion === null) return null;
  const next = v.next as { kind?: unknown } | null;
  return {
    pipelineName: v.pipelineName,
    runId: v.runId,
    runVersion: v.runVersion,
    generatedAtMs: v.generatedAtMs,
    done: next?.kind === "done",
    stages,
  };
}

export type PlanAction =
  "start" | "submit" | "markDone" | "approve" | "submitAgain" | "none";

export type PlanRow = {
  stage: PlanStage;
  // The stage a person acts on next (one at most): aria-current="step".
  current: boolean;
  action: PlanAction;
  // The output an action sends: the stage's output now, or what was submitted for approval.
  outputHash: string | null;
  problems: string[];
};

const settled = (s: PlanStage) =>
  s.status === "completed" &&
  (s.approval.state === "approved" || s.approval.state === "notRequired");

/**
 * One row per stage. The first stage that is not completed with an approval that stands is the
 * one to act on: approve what waits for a person, submit (or mark done) what is ready, submit
 * again what went stale or expired, and nothing where the output is not ready (its problems are
 * listed). A record stage's output is given by `nextOutput`, asked for when it is next.
 */
export function planRows(
  snapshot: PlanSnapshot,
  nextOutput: PlanOutput | null = null,
): PlanRow[] {
  const focus = snapshot.done
    ? -1
    : snapshot.runId === null
      ? 0
      : snapshot.stages.findIndex((s) => !settled(s));
  return snapshot.stages.map((stage, i) => {
    const row: PlanRow = {
      stage,
      current: i === focus,
      action: "none",
      outputHash: null,
      problems: [],
    };
    if (i !== focus) return row;
    if (snapshot.runId === null) return { ...row, action: "start" };
    const state = stage.approval.state;
    // Awaiting a person: they approve what was submitted.
    if (state === "awaiting" && stage.outputHash)
      return { ...row, action: "approve", outputHash: stage.outputHash };
    const output = stage.current ?? nextOutput;
    if (!output) return row;
    if (!output.ready) return { ...row, problems: output.problems };
    const again = state === "stale" || state === "expired";
    return {
      ...row,
      action: !stage.requiresApproval
        ? "markDone"
        : again
          ? "submitAgain"
          : "submit",
      outputHash: output.outputHash,
    };
  });
}

const HOUR_MS = 60 * 60 * 1000;
/** Approval lengths offered: an hour, a day (the default), a week, 30 days (the command's limit). */
export const EXPIRY_CHOICES_MS = [
  HOUR_MS,
  24 * HOUR_MS,
  7 * 24 * HOUR_MS,
  30 * 24 * HOUR_MS,
] as const;
export const DEFAULT_EXPIRY_MS = EXPIRY_CHOICES_MS[1];
export const EXPIRY_KEYS: Record<(typeof EXPIRY_CHOICES_MS)[number], PlanKey> =
  {
    [EXPIRY_CHOICES_MS[0]]: "plan.expiry.hour",
    [EXPIRY_CHOICES_MS[1]]: "plan.expiry.day",
    [EXPIRY_CHOICES_MS[2]]: "plan.expiry.week",
    [EXPIRY_CHOICES_MS[3]]: "plan.expiry.month",
  };

/** The message for a refused action, by its code; null for anything else. */
export function refusalKey(error: unknown): PlanKey | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "REVISION_CONFLICT") return "plan.refused.stale";
  if (code === "SCOPE_DENIED") return "plan.agentCannotApprove";
  if (code === "VALIDATION") return "plan.refused.changed";
  return null;
}

/** A stage's message key; a stage the build does not name reads as not known. */
export const STAGE_KEYS: Record<string, PlanKey> = {
  brief: "plan.stage.brief",
  script: "plan.stage.script",
  storyboard: "plan.stage.storyboard",
  shot_list: "plan.stage.shot_list",
  model_selection: "plan.stage.model_selection",
  generation: "plan.stage.generation",
  editing: "plan.stage.editing",
  sound: "plan.stage.sound",
  export: "plan.stage.export",
};
