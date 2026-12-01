/**
 * Smart Router explain (original): for one operation, which routes this service could use, in a
 * fixed order, and a plain reason for every route it leaves out (MPR-305). A pure function of the
 * request and the MPR-202 capability report: no store, clock, environment, network or spend, and
 * the same input always gives the same answer. Paid and hosted provider routes stay off.
 */
import { z } from "zod";
import type {
  CapabilityCell,
  CapabilityReport,
} from "../engines/capability-report.ts";
import {
  CONTROL_NAME,
  ENGINE_V2_LIMITS,
  Fps,
  ROLE_NAME,
  constraintMismatch,
  type Constraints,
} from "../engines/contract-v2.ts";
import { ENGINE_REASON_MESSAGES } from "../engines/reasons.ts";

export const ROUTER_EXPLAIN_FORMAT = "yamakan.router-explain/v2";

/** No paid/cloud providers are enabled on the offline MVP path. */
export const ROUTER_PROVIDERS_ENABLED = false;

// Eligible and rejected together, at most; past it rejected entries go first.
export const ROUTER_EXPLAIN_LIMIT = 256;

const TICKS_PER_SECOND = 705_600_000;

export const RouterExplainRequestSchema = z
  .object({
    // A string, so an unknown operation gets a reason instead of a parse refusal.
    operation: z.string().min(1).max(80),
    region: z.string().min(1).max(40).optional(),
    remainingBudgetMinor: z.number().int().nonnegative().optional(),
    output: z
      .object({
        width: z.number().int().positive().max(ENGINE_V2_LIMITS.dimension),
        height: z.number().int().positive().max(ENGINE_V2_LIMITS.dimension),
        durationTicks: z
          .number()
          .int()
          .positive()
          .max(ENGINE_V2_LIMITS.durationTicks),
        fps: Fps,
        audio: z.boolean(),
      })
      .strict()
      .optional(),
    // The name patterns of the engine contract's constraints, shared.
    inputRoles: z.array(z.string().regex(ROLE_NAME)).max(8).optional(),
    controls: z.array(z.string().regex(CONTROL_NAME)).max(32).optional(),
  })
  .strict();

export type RouterExplainRequest = z.infer<typeof RouterExplainRequestSchema>;

export type RouterRejection = {
  routeId: string;
  recipeId: string | null;
  // The catalog model the cell is of; null for a reason that covers every route.
  catalogId: string | null;
  reasonCode: string;
  detail: string;
};

export type RouterEligible = {
  rank: number;
  routeId: string;
  recipeId: string | null;
  catalogId: string;
  // As the report names the model: its published name and revision (the report holds no licence;
  // yamakan.generation.options and the licence gate say that).
  model: { name: string; revision: string; licence: null } | null;
  location: "local" | "remote";
  // Measured seconds to make one, where the catalog records them; none does yet.
  expectedSeconds: number | null;
  limits: CapabilityCell["limits"];
  // Whether an `output` was compared with the cell's limits, as an engine's refusal compares it: at
  // most its size, within its length, at its rate. The output is what an engine is asked for; the
  // generation service may move a request onto a recipe's own rate and length, and a Kaggle recipe
  // makes only its own size, which this does not decide.
  fitChecked: boolean;
};

export type RouterExplainResult = {
  format: typeof ROUTER_EXPLAIN_FORMAT;
  operation: string;
  providersEnabled: false;
  eligible: RouterEligible[];
  rejected: RouterRejection[];
  order: readonly ["location", "expectedSeconds", "routeId", "recipeId"];
  // Accepted and not used, so nobody reads the answer as checked against them.
  notApplied: ("region" | "remainingBudgetMinor")[];
  truncated: boolean;
};

// Where a route runs, from one fixed table; a route not in it is a hosted provider, and off.
const LOCATION: Readonly<Record<string, "local" | "remote">> = Object.freeze({
  kaggle: "remote",
  comfyui: "local",
  local: "local",
});

const ORDER = Object.freeze([
  "location",
  "expectedSeconds",
  "routeId",
  "recipeId",
] as const);

const EMPTY_REPORT: Pick<CapabilityReport, "routes" | "cells"> = {
  routes: [],
  cells: [],
};

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const nullFirst = (a: string | null, b: string | null) =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : byCodeUnit(a, b);

// What a cell makes, as the engine contract's constraints, so its fit is decided by the same
// comparisons a refusal makes.
function constraintsOf(limits: NonNullable<CapabilityCell["limits"]>) {
  const ticks = (frames: number) =>
    Math.round((frames / limits.fps) * TICKS_PER_SECOND);
  return {
    maxWidth: limits.width,
    maxHeight: limits.height,
    fps: [{ num: limits.fps, den: 1 }],
    minDurationTicks: ticks(limits.durationFrames.min),
    maxDurationTicks: ticks(limits.durationFrames.max),
    audio: limits.audioOut,
    controls: [],
    roles: [...limits.roles],
  } satisfies Constraints;
}

const reject = (
  routeId: string,
  recipeId: string | null,
  catalogId: string | null,
  reasonCode: string,
): RouterRejection => ({
  routeId,
  recipeId,
  catalogId,
  reasonCode,
  detail: ENGINE_REASON_MESSAGES[reasonCode] ?? "This route cannot be used.",
});

/**
 * Hard filters first, one rejection per excluded cell; the survivors in a fixed order. With no
 * report every route is rejected and the answer says why.
 */
export function explainRoutes(
  raw: unknown,
  report: Pick<CapabilityReport, "routes" | "cells"> = EMPTY_REPORT,
): RouterExplainResult {
  const req = RouterExplainRequestSchema.parse(raw);
  const wildcards: RouterRejection[] = [];
  if (!ROUTER_PROVIDERS_ENABLED)
    wildcards.push(reject("*", null, null, "PROVIDERS_DISABLED"));
  // One cell per route, model and recipe: the first in a fixed order, whatever order they came in.
  const seen = new Set<string>();
  const cells = report.cells
    .filter((c) => c.operation === req.operation)
    .map((c) => ({ c, key: JSON.stringify(c) }))
    .sort(
      (a, b) =>
        byCodeUnit(a.c.route, b.c.route) ||
        nullFirst(a.c.recipeId, b.c.recipeId) ||
        byCodeUnit(a.c.catalogId, b.c.catalogId) ||
        byCodeUnit(a.key, b.key),
    )
    .map(({ c }) => c)
    .filter((c) => {
      const id = `${c.route}\u0000${c.catalogId}\u0000${c.recipeId ?? ""}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  if (cells.length === 0)
    wildcards.push(reject("*", null, null, "OPERATION_UNSUPPORTED"));
  const routeOf = new Map(report.routes.map((r) => [r.route, r]));
  const fitAsked =
    req.output !== undefined ||
    (req.inputRoles?.length ?? 0) > 0 ||
    (req.controls?.length ?? 0) > 0;
  const rejected: RouterRejection[] = [];
  const survivors: Omit<RouterEligible, "rank">[] = [];
  for (const c of cells) {
    const location = LOCATION[c.route];
    if (location === undefined) {
      rejected.push(
        reject(c.route, c.recipeId, c.catalogId, "PROVIDERS_DISABLED"),
      );
      continue;
    }
    if (c.state === "unsupported") {
      rejected.push(
        reject(
          c.route,
          c.recipeId,
          c.catalogId,
          c.reasons[0] ?? "OPERATION_NOT_OFFERED",
        ),
      );
      continue;
    }
    const route = routeOf.get(c.route);
    if (!route?.configured) {
      rejected.push(
        reject(
          c.route,
          c.recipeId,
          c.catalogId,
          route?.reason ?? "ROUTE_NOT_CONFIGURED",
        ),
      );
      continue;
    }
    if (c.state === "unverified") {
      rejected.push(reject(c.route, c.recipeId, c.catalogId, "NOT_QUALIFIED"));
      continue;
    }
    if (fitAsked) {
      const mismatch = c.limits
        ? constraintMismatch(constraintsOf(c.limits), {
            controls: req.controls ?? [],
            roles: req.inputRoles ?? [],
            output: req.output,
          })
        : "OUTPUT_UNSUPPORTED";
      if (mismatch) {
        rejected.push(reject(c.route, c.recipeId, c.catalogId, mismatch));
        continue;
      }
    }
    survivors.push({
      routeId: c.route,
      recipeId: c.recipeId,
      catalogId: c.catalogId,
      // The report holds no licence: generation options and the licence gate say it.
      model: {
        name: c.identity.model,
        revision: c.identity.revision,
        licence: null,
      },
      location,
      expectedSeconds: null,
      limits: c.limits,
      fitChecked: req.output !== undefined,
    });
  }
  survivors.sort(
    (a, b) =>
      (a.location === b.location ? 0 : a.location === "local" ? -1 : 1) ||
      (a.expectedSeconds === b.expectedSeconds
        ? 0
        : a.expectedSeconds === null
          ? 1
          : b.expectedSeconds === null
            ? -1
            : a.expectedSeconds - b.expectedSeconds) ||
      byCodeUnit(a.routeId, b.routeId) ||
      nullFirst(a.recipeId, b.recipeId) ||
      byCodeUnit(a.catalogId, b.catalogId),
  );
  const eligible = survivors
    .slice(0, ROUTER_EXPLAIN_LIMIT - wildcards.length)
    .map((s, i) => ({ rank: i + 1, ...s }));
  const allRejected = [...wildcards, ...rejected];
  const room = ROUTER_EXPLAIN_LIMIT - eligible.length;
  return {
    format: ROUTER_EXPLAIN_FORMAT,
    operation: req.operation,
    providersEnabled: false,
    eligible,
    rejected: allRejected.slice(0, Math.max(0, room)),
    order: ORDER,
    notApplied: (["region", "remainingBudgetMinor"] as const).filter(
      (k) => req[k] !== undefined,
    ),
    truncated: survivors.length > eligible.length || allRejected.length > room,
  };
}
