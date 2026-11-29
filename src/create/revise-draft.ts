// Revising a story shot from Create (MPR-104): what a take's request, as
// `yamakan.take.revisionDraft` reads it back, sets in Create, and what is said of it. Only a
// well-formed answer is used.
import {
  composePrompt,
  validSeed,
  CREATE_MODELS,
  type CreateBrief,
} from "./create-model.ts";

/** Which shot a person asked to make a take for, and from which of its takes; null: from none. */
export type ReviseIntent = {
  projectId: string;
  documentId: string;
  shotId: string;
  takeId: string | null;
  shotName: string;
  // Counts the asking, so that the same shot can be asked for again.
  asked: number;
};

export type RevisionDraft = {
  recipeId: string | null;
  prompt: string | null;
  seed: number | null;
  firstFrameAssetId: string | null;
};
const STATES = ["unavailable", "unknown", "changed", "ok"] as const;
export type RevisionCheck = {
  field: string;
  state: (typeof STATES)[number];
  message: string;
};
export type RevisionAnswer = {
  draft: RevisionDraft | null;
  startable: boolean;
  checks: RevisionCheck[];
  // Why there is no draft.
  reason: string | null;
};

const text = (v: unknown) => (typeof v === "string" ? v : null);

export function revisionAnswer(value: unknown): RevisionAnswer | null {
  const answer = value as Record<string, unknown> | null;
  if (
    typeof answer !== "object" ||
    answer === null ||
    typeof answer.startable !== "boolean" ||
    !Array.isArray(answer.checks)
  )
    return null;
  const checks: RevisionCheck[] = [];
  for (const c of answer.checks as Record<string, unknown>[]) {
    const state = STATES.find((s) => s === c?.state);
    if (!state || typeof c.field !== "string" || typeof c.message !== "string")
      return null;
    checks.push({ field: c.field, state, message: c.message });
  }
  if (answer.draft === null)
    return {
      draft: null,
      startable: false,
      checks,
      reason: text(answer.reason),
    };
  const draft = answer.draft as Record<string, unknown> | undefined;
  if (typeof draft !== "object") return null;
  return {
    draft: {
      recipeId: text(draft.recipeId),
      prompt: text(draft.prompt),
      seed:
        typeof draft.seed === "number" && validSeed(draft.seed)
          ? draft.seed
          : null,
      firstFrameAssetId: text(draft.firstFrameAssetId),
    },
    startable: answer.startable,
    checks,
    reason: null,
  };
}

/**
 * Create's fields set from a draft; what it does not hold stays as it was. The stored prompt is
 * the whole text that was sent, so the direction is cleared: its words are in it already.
 */
export function applyDraft(
  brief: CreateBrief,
  draft: RevisionDraft,
  models: readonly { recipeId: string; model: string }[],
): CreateBrief {
  const model = models.find((m) => m.recipeId === draft.recipeId)?.model;
  return {
    prompt: draft.prompt ?? brief.prompt,
    modelId:
      model !== undefined && CREATE_MODELS.some((m) => m.id === model)
        ? model
        : brief.modelId,
    seed: draft.seed ?? brief.seed,
    direction: draft.prompt === null ? brief.direction : {},
  };
}

/** Whether using the draft would lose words that a person typed. */
export const needsConfirm = (brief: CreateBrief, draft: RevisionDraft) =>
  draft.prompt !== null &&
  brief.prompt.trim() !== "" &&
  composePrompt(brief) !== draft.prompt.trim();

/** The checks with what stops a start first, each group in the order it came. */
export const checkRows = (checks: readonly RevisionCheck[]): RevisionCheck[] =>
  STATES.flatMap((state) => checks.filter((c) => c.state === state));

/** The shot of a project's stories that holds a video, and which take of it that is. */
export function shotOfVideo(
  stories: readonly {
    documentId: string;
    story: {
      scenes: readonly {
        shots: readonly {
          id: string;
          name?: string;
          takes?: readonly {
            id: string;
            assetId?: string;
            recordHash?: string;
          }[];
        }[];
      }[];
    };
  }[],
  assetId: string,
): Omit<ReviseIntent, "projectId" | "asked"> | null {
  let found: Omit<ReviseIntent, "projectId" | "asked"> | null = null;
  for (const { documentId, story } of stories)
    for (const scene of story.scenes)
      for (const shot of scene.shots)
        for (const take of shot.takes ?? []) {
          if (take.assetId !== assetId) continue;
          const here = {
            documentId,
            shotId: shot.id,
            takeId: take.id,
            shotName: shot.name ?? "",
          };
          // One whose making was kept can be read back; the first of those, or the first.
          if (take.recordHash !== undefined) return here;
          found ??= here;
        }
  return found;
}
