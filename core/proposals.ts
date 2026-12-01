// Edit proposals (MPR-303): a set of timeline operations filed for a person to read and apply,
// stored as one immutable creative document of kind `editProposal`. A proposal is bound by hash to
// its operations, the revision and timeline they were checked against, its author and its expiry;
// it applies only to that timeline, only before it expires, and never by the agent that filed it.
import { z } from "zod";
import type { CanonicalProject } from "./canonical.ts";
import { CommandError } from "./command/errors.ts";
import { canonicalJson, sha256Hex } from "./hash/canonical.ts";
import { Id } from "./project.ts";
import {
  OperationSchema,
  applyBatch,
  type Operation,
} from "./timeline/operations.ts";

export const EDIT_PROPOSAL_FORMAT = "yamakan.edit-proposal" as const;

export const EDIT_PROPOSAL_LIMITS = Object.freeze({
  // Ten batches of 64.
  operations: 640,
  // Canonical bytes of one proposal.
  bytes: 196_608,
  // Every JSON node of canonical text takes at least two bytes (a value and its comma or
  // bracket), so the byte ceiling bounds the nodes: this is that bound. The generic ceiling of
  // 10,000 nodes is smaller than 640 operations can need.
  nodes: 98_304,
  pendingPerProject: 4,
  noteChars: 240,
  expiresInHours: Object.freeze({ min: 1, max: 720, default: 168 }),
});

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Ms = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const ProposalOperationsSchema = z
  .array(OperationSchema)
  .min(1)
  .max(EDIT_PROPOSAL_LIMITS.operations)
  .refine((ops) => ops.every((op) => op.type !== "asset.relink"), {
    message: "Relink media with yamakan.asset.relinkApply.",
  });

const ProposalBody = z
  .object({
    format: z.literal(EDIT_PROPOSAL_FORMAT),
    formatVersion: z.literal(1),
    projectId: Id,
    baseRevision: z.number().int().nonnegative().max(10000),
    baseTimelineHash: Sha256,
    // The filing principal's id, set by the service.
    author: z.string().min(1).max(200),
    note: z.string().max(EDIT_PROPOSAL_LIMITS.noteChars),
    createdAtMs: Ms,
    expiresAtMs: Ms,
    operations: ProposalOperationsSchema,
    operationsHash: Sha256,
    proposalHash: Sha256,
  })
  .strict()
  .refine((p) => p.expiresAtMs > p.createdAtMs, {
    message: "A proposal expires after it is filed.",
  });
export type EditProposal = z.infer<typeof ProposalBody>;

export const operationsHashOf = (operations: readonly Operation[]) =>
  sha256Hex(canonicalJson(operations));

// Binds the operations, the base revision and timeline, the author and the expiry.
export const proposalHashOf = (body: Omit<EditProposal, "proposalHash">) =>
  sha256Hex(canonicalJson(body));

/** A proposal's body with both hashes made from it. */
export function sealProposal(
  body: Omit<
    EditProposal,
    "operationsHash" | "proposalHash" | "format" | "formatVersion"
  >,
): EditProposal {
  const unsealed = {
    format: EDIT_PROPOSAL_FORMAT,
    formatVersion: 1 as const,
    ...body,
    operationsHash: operationsHashOf(body.operations),
  };
  return { ...unsealed, proposalHash: proposalHashOf(unsealed) };
}

/** The stored body, checked: its schema, and both hashes recomputed from it. */
export function validateProposal(value: unknown): EditProposal {
  const parsed = ProposalBody.safeParse(value);
  if (!parsed.success)
    throw new CommandError("VALIDATION", "This is not an edit proposal.");
  const { proposalHash, ...rest } = parsed.data;
  if (
    operationsHashOf(rest.operations) !== rest.operationsHash ||
    proposalHashOf(rest) !== proposalHash
  )
    throw new CommandError(
      "VALIDATION",
      "The proposal's hashes do not match its content.",
    );
  return parsed.data;
}

/** Applies operations as a batch does, 64 at a time, all or nothing. */
export function applyInSlices(
  project: CanonicalProject,
  operations: readonly Operation[],
): CanonicalProject {
  let next = project;
  for (let i = 0; i < operations.length; i += 64)
    next = applyBatch(next, operations.slice(i, i + 64));
  return next;
}

export type ProposalDescription = {
  operations: {
    index: number;
    type: Operation["type"];
    trackId: string | null;
    clipId: string | null;
    startTicks: number | null;
    durationTicks: number | null;
    assetId: string | null;
  }[];
  totals: {
    clipsAdded: number;
    clipsRemoved: number;
    clipsChanged: number;
    tracksAdded: number;
    tracksRemoved: number;
    durationBeforeTicks: number;
    durationAfterTicks: number;
  };
};

const end = (p: CanonicalProject) =>
  p.clips.reduce((at, c) => Math.max(at, c.startTicks + c.durationTicks), 0);

/**
 * What a proposal would do to a project, in ids and numbers only, never free text from the
 * project: one row per operation and the totals of applying them all.
 */
export function describeBatch(
  project: CanonicalProject,
  operations: readonly Operation[],
): ProposalDescription {
  const field = (op: Operation, key: string) => {
    const v = (op as Record<string, unknown>)[key];
    return typeof v === "string" || typeof v === "number" ? v : null;
  };
  const after = applyInSlices(project, operations);
  const before = new Map(project.clips.map((c) => [c.id, canonicalJson(c)]));
  const now = new Map(after.clips.map((c) => [c.id, canonicalJson(c)]));
  const tracksBefore = new Set(project.tracks.map((t) => t.id));
  const tracksAfter = new Set(after.tracks.map((t) => t.id));
  return {
    operations: operations.map((op, index) => ({
      index,
      type: op.type,
      trackId: field(op, "trackId") as string | null,
      clipId: field(op, "clipId") as string | null,
      startTicks: field(op, "startTicks") as number | null,
      durationTicks: field(op, "durationTicks") as number | null,
      assetId: field(op, "assetId") as string | null,
    })),
    totals: {
      clipsAdded: [...now.keys()].filter((id) => !before.has(id)).length,
      clipsRemoved: [...before.keys()].filter((id) => !now.has(id)).length,
      clipsChanged: [...now].filter(
        ([id, json]) => before.has(id) && before.get(id) !== json,
      ).length,
      tracksAdded: [...tracksAfter].filter((id) => !tracksBefore.has(id))
        .length,
      tracksRemoved: [...tracksBefore].filter((id) => !tracksAfter.has(id))
        .length,
      durationBeforeTicks: end(project),
      durationAfterTicks: end(after),
    },
  };
}
