// What the proposal review shows (MPR-303), kept pure so it is tested without a page: the list and
// read answers parsed, each operation described by the shot it touches (or its track and time) and
// never by an id, and refusals mapped to their messages.
import type { MessageKey } from "../i18n.ts";

export type ProposalEntry =
  | {
      proposalId: string;
      proposalHash: string;
      author: string;
      // The agent token's label, beside its id; null for a person, or a token with no label.
      authorLabel: string | null;
      note: string;
      createdAtMs: number;
      expiresAtMs: number;
      operationCount: number;
      current: boolean;
      expired: boolean;
    }
  | { proposalId: string; unreadable: true };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;
const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** The list answer, or null when it is not one. */
export function proposalList(value: unknown): ProposalEntry[] | null {
  if (!isObject(value) || !Array.isArray(value.proposals)) return null;
  const out: ProposalEntry[] = [];
  for (const p of value.proposals) {
    if (!isObject(p) || !str(p.proposalId)) return null;
    if (p.unreadable === true) {
      out.push({ proposalId: p.proposalId, unreadable: true });
      continue;
    }
    if (
      !str(p.proposalHash) ||
      !str(p.author) ||
      !str(p.note) ||
      !num(p.createdAtMs) ||
      !num(p.expiresAtMs) ||
      !num(p.operationCount) ||
      typeof p.current !== "boolean" ||
      typeof p.expired !== "boolean"
    )
      return null;
    out.push({
      proposalId: p.proposalId,
      proposalHash: p.proposalHash,
      author: p.author,
      authorLabel: typeof p.authorLabel === "string" ? p.authorLabel : null,
      note: p.note,
      createdAtMs: p.createdAtMs,
      expiresAtMs: p.expiresAtMs,
      operationCount: p.operationCount,
      current: p.current,
      expired: p.expired,
    });
  }
  return out;
}

export type DescribedOperation = {
  index: number;
  type: string;
  trackId: string | null;
  clipId: string | null;
  startTicks: number | null;
};
export type Totals = {
  clipsAdded: number;
  clipsRemoved: number;
  clipsChanged: number;
  tracksAdded: number;
  tracksRemoved: number;
  durationBeforeTicks: number;
  durationAfterTicks: number;
};
export type ProposalDetail = {
  proposalHash: string;
  current: boolean;
  expired: boolean;
  description: { operations: DescribedOperation[]; totals: Totals } | null;
};

/** The read answer, or null when it is not one. */
export function proposalDetail(value: unknown): ProposalDetail | null {
  if (!isObject(value) || !isObject(value.proposal)) return null;
  const hash = value.proposal.proposalHash;
  if (
    !str(hash) ||
    typeof value.current !== "boolean" ||
    typeof value.expired !== "boolean"
  )
    return null;
  const d = value.description;
  if (d === null)
    return {
      proposalHash: hash,
      current: value.current,
      expired: value.expired,
      description: null,
    };
  if (!isObject(d) || !Array.isArray(d.operations) || !isObject(d.totals))
    return null;
  const ops: DescribedOperation[] = [];
  for (const o of d.operations) {
    if (!isObject(o) || !num(o.index) || !str(o.type)) return null;
    ops.push({
      index: o.index,
      type: o.type,
      trackId: str(o.trackId) ? o.trackId : null,
      clipId: str(o.clipId) ? o.clipId : null,
      startTicks: num(o.startTicks) ? o.startTicks : null,
    });
  }
  const t = d.totals;
  const keys = [
    "clipsAdded",
    "clipsRemoved",
    "clipsChanged",
    "tracksAdded",
    "tracksRemoved",
    "durationBeforeTicks",
    "durationAfterTicks",
  ] as const;
  if (!keys.every((k) => num(t[k]))) return null;
  return {
    proposalHash: hash,
    current: value.current,
    expired: value.expired,
    description: { operations: ops, totals: t as unknown as Totals },
  };
}

// One message per family of operation, not per type.
export function operationKey(type: string): MessageKey {
  if (type === "clip.add") return "proposal.op.clipAdd";
  if (type === "clip.remove") return "proposal.op.clipRemove";
  if (type.startsWith("clip.")) return "proposal.op.clipChange";
  if (type === "track.add") return "proposal.op.trackAdd";
  if (type === "track.remove") return "proposal.op.trackRemove";
  if (type.startsWith("track.")) return "proposal.op.trackChange";
  if (type.startsWith("scene.") || type.startsWith("shot."))
    return "proposal.op.sceneChange";
  return "proposal.op.timelineChange";
}

export type OpenProject = {
  tracks: { id: string; name: string }[];
  clips: { id: string; trackId: string }[];
  scenes: {
    id: string;
    name: string;
    shots?: { id: string; name: string; clipIds: string[] }[];
  }[];
};

export type Where =
  | { kind: "shot"; name: string }
  | { kind: "track"; name: string; seconds: string }
  | { kind: "none" };

export const ticksToSeconds = (ticks: number) =>
  (ticks / 705_600_000).toFixed(2);

/**
 * Where an operation acts, in names a person reads: the shot that holds its clip; else its track
 * and the time; else nothing. Ids are looked up in the project the page has open, never shown.
 */
export function whereOf(op: DescribedOperation, project: OpenProject): Where {
  if (op.clipId) {
    for (const scene of project.scenes)
      for (const shot of scene.shots ?? [])
        if (shot.clipIds.includes(op.clipId))
          return { kind: "shot", name: shot.name };
  }
  const clip = op.clipId
    ? project.clips.find((c) => c.id === op.clipId)
    : undefined;
  const trackId = op.trackId ?? clip?.trackId ?? null;
  const track = trackId
    ? project.tracks.find((t) => t.id === trackId)
    : undefined;
  const ticks = op.startTicks;
  if (track && ticks !== null)
    return { kind: "track", name: track.name, seconds: ticksToSeconds(ticks) };
  if (track) return { kind: "track", name: track.name, seconds: "" };
  return { kind: "none" };
}

/** Why Apply is off, or null when it may be pressed. */
export function applyBlocked(entry: {
  current: boolean;
  expired: boolean;
}): "stale" | "expired" | null {
  if (entry.expired) return "expired";
  if (!entry.current) return "stale";
  return null;
}

/** A refusal the service gave, as the message a person reads. */
export function refusalKey(code: string, message: string): MessageKey {
  if (code === "SCOPE_DENIED") return "proposal.refused.own";
  if (message.includes("expired")) return "proposal.refused.expired";
  if (code === "REVISION_CONFLICT") return "proposal.refused.stale";
  if (code === "NOT_FOUND") return "proposal.refused.gone";
  return "proposal.refused.other";
}

export type ProposalApplyOutcome =
  | { kind: "applied"; revision: number }
  | { kind: "refused"; code: string; message: string }
  | { kind: "busy" }
  | { kind: "unknown" };
