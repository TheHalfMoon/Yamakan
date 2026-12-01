// What a production stage outputs (MPR-301): a section of the project as it is now, or a record
// computed once, each named by a hash the stage is bound to. Pure: the caller reads the head, the
// story and which media objects are ready, and passes them in; nothing here opens a file, a
// database or a network. A section is recomputed whenever a run is read, so a change to what was
// approved makes the approval stale.
import { canonicalJson, sha256Hex } from "../hash/canonical.ts";
import { timelineHash } from "../timeline-hash.ts";
import type { CanonicalProject } from "../canonical.ts";
import type { StoryDocument } from "../story.ts";
import type { DocumentRef } from "../document-ref.ts";

export const STAGE_OUTPUT_FORMAT = "yamakan.stage-output";

// The fixed problems a section can have, by code; a page translates by code.
export const STAGE_OUTPUT_PROBLEMS = Object.freeze({
  STORY_MISSING: "The production plan needs a project with one story.",
  STORY_NOT_SINGLE: "The production plan needs a project with one story.",
  BRIEF_EMPTY: "The story has no brief yet.",
  SCRIPT_EMPTY: "A scene has no script yet.",
  SCENE_WITHOUT_SHOTS: "A scene has no shots yet.",
  SHOT_INTENT_MISSING: "A shot does not say yet what it is meant to show.",
  TAKE_NOT_SELECTED: "A shot has no selected take.",
  TAKE_MEDIA_NOT_READY: "A selected take's media is not ready in this project.",
  NO_VIDEO_CLIP: "The timeline has no video clip yet.",
  EXPORT_MANIFEST_MISSING:
    "No export of the current cut has a provenance manifest yet.",
} as const);
export type StageOutputProblemCode = keyof typeof STAGE_OUTPUT_PROBLEMS;
export type StageOutputProblem = {
  code: StageOutputProblemCode;
  message: string;
};

export const SECTION_KINDS = [
  "storyBrief",
  "storyScript",
  "storyBoard",
  "shotList",
  "shotTakes",
  "timelinePicture",
  "finalCut",
] as const;
export const RECORD_KINDS = ["routePlan", "exportManifest"] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];
export type RecordKind = (typeof RECORD_KINDS)[number];
export const isSectionKind = (kind: string): kind is SectionKind =>
  (SECTION_KINDS as readonly string[]).includes(kind);

export type StageOutput =
  | { ready: true; outputHash: string }
  | { ready: false; problems: StageOutputProblem[] };

export type SectionContext = {
  projectId: string;
  project: CanonicalProject;
  // The head's story documents: the production plan reads exactly one.
  stories: { documentId: string; story: StoryDocument }[];
  // Caption document references of the head, as the project names them.
  captions: DocumentRef[];
  // The hashes of the project's media objects that are ready.
  readyHashes: ReadonlySet<string>;
};

/** The hash a stage is bound to: the canonical JSON of the output's envelope. */
export function stageOutputHash(
  kind: string,
  projectId: string,
  body: unknown,
): string {
  return sha256Hex(
    canonicalJson({
      format: STAGE_OUTPUT_FORMAT,
      formatVersion: 1,
      kind,
      projectId,
      body,
    }),
  );
}

const problem = (code: StageOutputProblemCode): StageOutputProblem => ({
  code,
  message: STAGE_OUTPUT_PROBLEMS[code],
});
const notReady = (codes: StageOutputProblemCode[]): StageOutput => ({
  ready: false,
  // Each code once, at most eight.
  problems: [...new Set(codes)].slice(0, 8).map(problem),
});

/** A section's body, or the problems that keep it from being ready. */
export function sectionBody(
  kind: SectionKind,
  c: SectionContext,
): { body: unknown } | { problems: StageOutputProblemCode[] } {
  const p = c.project;
  // The timeline sections need no story; the story sections need exactly one.
  if (kind === "timelinePicture" || kind === "finalCut") {
    const videoTracks = p.tracks.filter((t) => t.kind === "video");
    const videoIds = new Set(videoTracks.map((t) => t.id));
    const videoClips = p.clips.filter(
      (cl) => videoIds.has(cl.trackId) && cl.assetId !== null,
    );
    if (!videoClips.length) return { problems: ["NO_VIDEO_CLIP"] };
    if (kind === "timelinePicture")
      return {
        body: {
          output: p.output,
          tracks: videoTracks.map((t) => ({
            id: t.id,
            muted: t.muted,
            solo: t.solo,
            clips: p.clips
              .filter((cl) => cl.trackId === t.id)
              .map((cl) => {
                // The picture only: a clip's sound is the sound stage's.
                const {
                  gainDb: _gain,
                  fadeInTicks: _in,
                  fadeOutTicks: _out,
                  sound: _sound,
                  ...picture
                } = cl as typeof cl & Record<string, unknown>;
                return picture;
              }),
          })),
        },
      };
    const used = new Set(
      p.clips.map((cl) => cl.assetId).filter((id): id is string => id !== null),
    );
    return {
      body: {
        timelineHash: timelineHash(p),
        assets: p.assets
          .filter((a) => used.has(a.id))
          .map((a) => ({ id: a.id, hash: a.hash }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        captions: c.captions
          .map((d) => ({ id: d.id, contentHash: d.contentHash }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      },
    };
  }
  if (c.stories.length === 0) return { problems: ["STORY_MISSING"] };
  if (c.stories.length > 1) return { problems: ["STORY_NOT_SINGLE"] };
  const { documentId, story } = c.stories[0];
  const shots = story.scenes.flatMap((scene) =>
    scene.shots.map((shot) => ({ scene, shot })),
  );
  switch (kind) {
    case "storyBrief":
      return story.brief
        ? { body: { storyDocumentId: documentId, brief: story.brief } }
        : { problems: ["BRIEF_EMPTY"] };
    case "storyScript":
      if (!story.scenes.length || story.scenes.some((s) => !s.sceneText))
        return { problems: ["SCRIPT_EMPTY"] };
      return {
        body: {
          scenes: story.scenes.map((s) => ({
            id: s.id,
            name: s.name,
            text: s.sceneText,
          })),
        },
      };
    case "storyBoard": {
      const codes: StageOutputProblemCode[] = [];
      if (!story.scenes.length || story.scenes.some((s) => !s.shots.length))
        codes.push("SCENE_WITHOUT_SHOTS");
      if (shots.some(({ shot }) => !shot.intent))
        codes.push("SHOT_INTENT_MISSING");
      if (codes.length) return { problems: codes };
      return {
        body: {
          scenes: story.scenes.map((s) => ({
            id: s.id,
            shots: s.shots.map((shot) => ({
              id: shot.id,
              name: shot.name,
              intent: shot.intent,
              referencePacks: shot.referencePacks,
            })),
          })),
        },
      };
    }
    case "shotList":
      if (!story.scenes.length || story.scenes.some((s) => !s.shots.length))
        return { problems: ["SCENE_WITHOUT_SHOTS"] };
      return {
        body: {
          shots: shots.map(({ scene, shot }) => ({
            id: shot.id,
            sceneId: scene.id,
            durationTicks: shot.durationTicks,
          })),
          envelope: {
            shots: shots.length,
            totalDurationTicks: shots.reduce(
              (n, { shot }) => n + shot.durationTicks,
              0,
            ),
          },
        },
      };
    case "shotTakes": {
      if (!shots.length) return { problems: ["SCENE_WITHOUT_SHOTS"] };
      const codes: StageOutputProblemCode[] = [];
      const hashOf = new Map(p.assets.map((a) => [a.id, a.hash]));
      const rows = shots.map(({ shot }) => {
        const take = shot.takes.find((t) => t.id === shot.selectedTakeId);
        if (!take) {
          codes.push("TAKE_NOT_SELECTED");
          return null;
        }
        const assetHash = hashOf.get(take.assetId) ?? null;
        if (!assetHash || !c.readyHashes.has(assetHash))
          codes.push("TAKE_MEDIA_NOT_READY");
        return {
          id: shot.id,
          selectedTakeId: take.id,
          assetHash,
          recordHash: take.recordHash ?? null,
        };
      });
      if (codes.length) return { problems: codes };
      return { body: { shots: rows } };
    }
  }
}

/** A section's output for a stage, as `yamakan.director.stageOutput` reports it. */
export function stageOutput(kind: SectionKind, c: SectionContext): StageOutput {
  const made = sectionBody(kind, c);
  return "problems" in made
    ? notReady(made.problems)
    : {
        ready: true,
        outputHash: stageOutputHash(kind, c.projectId, made.body),
      };
}

/** A record's output: its body hashed in the same envelope, or a problem. */
export function recordOutput(
  kind: RecordKind,
  projectId: string,
  body: unknown | null,
  missing: StageOutputProblemCode,
): StageOutput {
  return body === null
    ? notReady([missing])
    : { ready: true, outputHash: stageOutputHash(kind, projectId, body) };
}
