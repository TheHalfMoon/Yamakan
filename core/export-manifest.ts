// Export provenance (MPR-701): a bounded, hash-bound manifest stored beside every video export,
// stating which frozen revision, clips, media, records, models, licences, consents, edits and
// tools produced the file, and a plain report read from it. This module is pure: it opens no
// file and no database; its callers pass the frozen project, the job's facts, the tool
// identities and the lookups. A manifest is a receipt, not a signature: it says what this
// workspace recorded, and a hash in it proves only that bytes are unchanged since it was written,
// never who made them.
import { z } from "zod";
import { readFileSync } from "node:fs";
import { CommandError } from "./command/errors.ts";
import { canonicalJson, sha256Hex } from "./hash/canonical.ts";
import type { CanonicalProject } from "./canonical.ts";
import type { TakeRecord } from "./take-record.ts";

export const EXPORT_MANIFEST_LIMITS = Object.freeze({
  clips: 200,
  media: 200,
  consents: 64,
  consentsPerMedia: 16,
  inputsPerMedia: 8,
  notRecorded: 600,
  operations: 64,
  authors: 256,
  proposals: 64,
  bytes: 1_048_576,
  reportChars: 65_536,
});

export const EXPORT_MANIFEST_FORMAT = "yamakan.export-manifest";
export const EXPORT_MANIFEST_VERSION = 1;

/** The report's fixed closing line (C2PA signing is deferred under X-02). */
export const REPORT_CLOSING = {
  en: "This report states what the project recorded. It is not a signature and does not prove who made the file.",
  ar: "يذكر هذا التقرير ما سجّله المشروع. ليس توقيعًا، ولا يثبت من صنع الملف.",
} as const;

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Uuid = z.uuid();
const Whole = z.number().int().nonnegative();
const Positive = z.number().int().positive();
const Finite = z.number().finite();
const Short = (max: number) => z.string().min(1).max(max);
// A principal as the service names it: the browser session, an agent token's id, or a service
// part; never a token, a name or a path.
const Principal = z
  .string()
  .max(80)
  .regex(/^(browser-ui|agent:[A-Za-z0-9_-]{1,64}|[a-z][a-z0-9.-]{0,40})$/);
const Rational = z.object({ num: Positive, den: Positive }).strict();
const Origin = z.enum(["imported", "generated", "rendered"]);

const VideoSubject = z
  .object({
    kind: z.literal("video"),
    jobId: Uuid,
    attempt: Positive,
    sha256: Sha256,
    bytes: Positive,
    container: z.literal("mp4"),
    width: Positive,
    height: Positive,
    frameRate: Rational,
    durationFrames: Positive,
    hasAudio: z.boolean(),
    normalizeLoudness: z.boolean(),
    // When the export's bytes were hashed, epoch milliseconds.
    madeAtMs: Whole,
  })
  .strict();
// Reserved for MPR-702: an OTIO file, made by no job and no FFmpeg.
const OtioSubject = z
  .object({
    kind: z.literal("otio"),
    jobId: z.null(),
    attempt: z.null(),
    sha256: Sha256,
    bytes: Positive,
    container: z.null(),
    width: z.null(),
    height: z.null(),
    frameRate: z.null(),
    durationFrames: z.null(),
    hasAudio: z.null(),
    normalizeLoudness: z.null(),
    madeAtMs: Whole,
  })
  .strict();

const ToolsSchema = z
  .object({
    yamakan: z
      .object({
        version: Short(40),
        commit: z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .nullable(),
      })
      .strict(),
    rendererVersion: Positive.nullable(),
    ffmpeg: z
      .object({
        receipt: Short(80).nullable(),
        version: Short(40).nullable(),
        sha256: Sha256,
      })
      .strict()
      .nullable(),
    ffprobe: z.object({ sha256: Sha256 }).strict().nullable(),
    libass: z
      .object({ version: Short(40).nullable(), api: Whole.nullable() })
      .strict()
      .nullable(),
    blender: z
      .object({
        version: Short(40),
        commit: z.string().regex(/^[a-f0-9]{40}$/),
      })
      .strict()
      .nullable(),
  })
  .strict();

// How a file was made, without its prompt or seed: the record holds those, in the workspace.
const MadeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("generation"),
      route: z.enum(["kaggle", "comfyui"]),
      operation: Short(40),
      recipe: z
        .object({ id: Short(80), hash: Sha256 })
        .strict()
        .nullable(),
      width: Whole.nullable(),
      height: Whole.nullable(),
      durationFrames: Whole.nullable(),
      fps: Finite.positive().nullable(),
      steps: Whole.nullable(),
      reportedModel: z
        .object({ id: Short(200), version: Short(80).nullable() })
        .strict()
        .nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("render"),
      blenderVersion: Short(40),
      sceneHash: Sha256,
      width: Whole,
      height: Whole,
      fps: Finite.positive(),
      frames: Whole,
      samples: Whole,
    })
    .strict(),
  // A person's receipt file says how it was made; Yamakan did not run it.
  z.object({ kind: z.literal("declared") }).strict(),
  // A run of the generation service recorded before take records (MPR-101) existed.
  z
    .object({
      kind: z.literal("ledger"),
      recipe: z
        .object({ id: Short(80), hash: Sha256 })
        .strict()
        .nullable(),
    })
    .strict(),
]);

const MediaSchema = z
  .object({
    // Every asset id that names these bytes on the timeline: one file imported twice is one file.
    assetIds: z.array(Uuid).min(1).max(EXPORT_MANIFEST_LIMITS.clips),
    sha256: Sha256,
    kind: z.enum(["image", "video", "audio"]),
    bytes: Whole,
    origin: Origin,
    recordHash: Sha256.nullable(),
    // Only for an export the person opted in for under FD-2; null otherwise.
    promptHash: Sha256.nullable(),
    model: z
      .object({
        id: Short(200).nullable(),
        revision: Short(80).nullable(),
        manifestHash: Sha256.nullable(),
        licence: Short(80).nullable(),
      })
      .strict()
      .nullable(),
    licence: Short(80).nullable(),
    consentIds: z.array(Uuid).max(EXPORT_MANIFEST_LIMITS.consentsPerMedia),
    made: MadeSchema.nullable(),
    inputs: z
      .array(
        z
          .object({
            sha256: Sha256,
            role: z.enum([
              "firstFrame",
              "lastFrame",
              "source",
              "mask",
              "audio",
              "reference",
              "plate",
            ]),
          })
          .strict(),
      )
      .max(EXPORT_MANIFEST_LIMITS.inputsPerMedia),
  })
  .strict();

const ClipSchema = z
  .object({
    clipId: Uuid,
    trackKind: z.enum(["video", "audio"]),
    startTicks: Whole,
    durationTicks: Positive,
    sourceStartTicks: Whole,
    assetId: Uuid.nullable(),
    origin: z.enum(["imported", "generated", "rendered", "title"]),
    take: z
      .object({
        documentId: Uuid,
        storyContentHash: Sha256,
        shotId: Uuid,
        takeId: Uuid,
      })
      .strict()
      .nullable(),
  })
  .strict();

const ConsentSchema = z
  .object({
    id: Uuid,
    purpose: Short(40),
    // At the moment of export: revoked, past its end, or neither.
    state: z.enum(["active", "revoked", "expired"]),
  })
  .strict();

const NotRecordedSchema = z
  .object({
    subject: z.enum([
      "asset",
      "clip",
      "build",
      "tool",
      "history",
      "story",
      "record",
    ]),
    id: z.string().max(80),
    field: Short(40),
  })
  .strict();

// What edited the frozen revision, read from its own chain of revisions: no other branch.
const HistorySchema = z
  .object({
    revisions: Whole,
    operations: z
      .array(z.object({ operation: Short(60), count: Positive }).strict())
      .max(EXPORT_MANIFEST_LIMITS.operations),
    authors: z
      .array(
        z
          .object({
            principal: Principal,
            kind: z.enum(["person", "agent", "local", "service"]),
            revisions: Positive,
          })
          .strict(),
      )
      .max(EXPORT_MANIFEST_LIMITS.authors),
    proposals: z
      .array(
        z
          .object({
            documentId: Uuid,
            contentHash: Sha256,
            filedRevision: Whole,
            filedBy: Principal.nullable(),
            // "removed": no longer in the revision, though no apply or discard settled it (an undo
            // or a restore took it away).
            outcome: z.enum(["applied", "discarded", "pending", "removed"]),
            settledRevision: Whole.nullable(),
            settledBy: Principal.nullable(),
          })
          .strict(),
      )
      .max(EXPORT_MANIFEST_LIMITS.proposals),
  })
  .strict();

const RenderSchema = z
  .object({
    segments: Positive,
    variant: z
      .object({ width: Positive, height: Positive })
      .strict()
      .nullable(),
    loudness: z.object({ inputI: Finite, targetI: Finite }).strict().nullable(),
  })
  .strict();

const ManifestBody = z
  .object({
    format: z.literal(EXPORT_MANIFEST_FORMAT),
    formatVersion: z.literal(EXPORT_MANIFEST_VERSION),
    subject: z.discriminatedUnion("kind", [VideoSubject, OtioSubject]),
    project: z
      .object({
        id: Uuid,
        revision: Whole,
        snapshotHash: Sha256,
        planHash: Sha256.nullable(),
      })
      .strict(),
    tools: ToolsSchema,
    render: RenderSchema.nullable(),
    media: z.array(MediaSchema).max(EXPORT_MANIFEST_LIMITS.media),
    clips: z.array(ClipSchema).max(EXPORT_MANIFEST_LIMITS.clips),
    consents: z.array(ConsentSchema).max(EXPORT_MANIFEST_LIMITS.consents),
    history: HistorySchema,
    notRecorded: z
      .array(NotRecordedSchema)
      .max(EXPORT_MANIFEST_LIMITS.notRecorded),
  })
  .strict();

export const ExportManifestSchema = ManifestBody.extend({
  manifestHash: Sha256,
})
  .strict()
  .superRefine((m, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    const video = m.subject.kind === "video";
    if (video !== (m.render !== null))
      fail("Only a video export states how it was rendered.");
    if (
      !video &&
      (m.project.planHash !== null ||
        m.tools.ffmpeg ||
        m.tools.ffprobe ||
        m.tools.libass)
    )
      fail("An OTIO export ran no render and no FFmpeg.");
    const unique = <T>(xs: T[], key: (x: T) => string, what: string) => {
      if (new Set(xs.map(key)).size !== xs.length)
        fail(`Each ${what} appears once.`);
    };
    unique(m.media, (x) => x.sha256, "media file");
    unique(m.clips, (x) => x.clipId, "clip");
    unique(m.consents, (x) => x.id, "consent");
    const sorted = (xs: string[]) =>
      xs.every((x, i) => i === 0 || xs[i - 1] < x);
    if (!sorted(m.media.map((x) => x.sha256)))
      fail("Media are sorted by their hash.");
    const assetIds = new Set(m.media.flatMap((x) => x.assetIds));
    if (assetIds.size !== m.media.reduce((n, x) => n + x.assetIds.length, 0))
      fail("Each asset id belongs to one media file.");
    for (const c of m.clips) {
      if ((c.assetId === null) !== (c.origin === "title"))
        fail("A clip without media is a title, and only it.");
      if (c.assetId !== null && !assetIds.has(c.assetId))
        fail("Every clip's media is listed.");
    }
    for (const x of m.media)
      if (
        (x.origin === "imported") !==
        (x.made === null && x.recordHash === null)
      )
        fail("Only media no record refers to are imported.");
    const consentIds = new Set(m.consents.map((x) => x.id));
    for (const x of m.media)
      for (const id of x.consentIds)
        if (!consentIds.has(id)) fail("Every consent a file names is listed.");
  });

export type ExportManifest = z.infer<typeof ExportManifestSchema>;
type ManifestWithoutHash = z.infer<typeof ManifestBody>;

/** The hash of a manifest: SHA-256 of the canonical JSON of everything but the hash. */
export function manifestHashOf(body: ManifestWithoutHash): string {
  const { manifestHash: _ignored, ...rest } = body as ManifestWithoutHash & {
    manifestHash?: string;
  };
  return sha256Hex(canonicalJson(rest));
}

/** The stored bytes of a manifest: two-space JSON, LF line ends, a final newline. */
export const manifestText = (manifest: ExportManifest) =>
  `${JSON.stringify(manifest, null, 2)}\n`;

// ---------------------------------------------------------------------------------------------
// Building

export type TakeLink = {
  documentId: string;
  storyContentHash: string;
  shotId: string;
  takeId: string;
  assetHash: string;
  recordHash: string | null;
};

export type HistoryStep = {
  revision: number;
  operation: string;
  principalId: string | null;
  // editProposal documents this revision's snapshot holds that its parent's did not, and the ids
  // of those it no longer holds.
  proposalsAdded: { documentId: string; contentHash: string }[];
  proposalsRemoved: string[];
};

export type ExportManifestInput = {
  subject: Omit<z.infer<typeof VideoSubject>, "kind" | "container">;
  project: {
    canonical: CanonicalProject;
    snapshotHash: string;
    planHash: string | null;
  };
  render: z.infer<typeof RenderSchema>;
  tools: z.infer<typeof ToolsSchema>;
  // The records the takes of this revision name, by record hash.
  records: Map<string, TakeRecord>;
  // The takes of this revision's stories, each with the asset hash it shows.
  takes: TakeLink[];
  // Runs of the generation service recorded before take records, by output hash.
  ledger: Map<
    string,
    {
      recipe: { id: string; hash: string } | null;
      modelManifestHash: string | null;
    }
  >;
  // The consents each media file is linked to, by its hash.
  consentLinks: Map<string, string[]>;
  // Every consent named anywhere above, with its state now.
  consents: {
    id: string;
    purpose: string;
    state: "active" | "revoked" | "expired";
  }[];
  // The frozen revision's chain, oldest first, ending at it.
  history: HistoryStep[];
  // The licence of a model by its manifest hash, from the catalog; never inferred.
  catalogLicence: (manifestHash: string) => string | null;
  // Extra build facts not recorded, for example the build commit.
  notRecorded: z.infer<typeof NotRecordedSchema>[];
};

// The page's session is a person; the command line on this computer is "local".
const principalKind = (p: string): "person" | "agent" | "local" | "service" =>
  p === "browser-ui"
    ? "person"
    : p.startsWith("agent:")
      ? "agent"
      : p === "local-client"
        ? "local"
        : "service";

// Free text from a record is kept only in the forms the engine contract allows; anything else (a
// URL, a host path, a sentence) is listed as not recorded rather than copied.
const SAFE_MODEL_ID =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/;
const SAFE_REVISION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
// SPDX-like: letters, digits, dots, plus, hyphens, parentheses and spaces; no URL or path.
const SAFE_LICENCE = /^[A-Za-z0-9][A-Za-z0-9.+() -]{0,79}$/;
const safe = (value: string | null | undefined, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value) && !value.includes("..")
    ? value
    : null;

const tooBig = (what: string) =>
  new CommandError(
    "LIMIT_EXCEEDED",
    `The export's provenance manifest would exceed its limit of ${what}.`,
  );

/**
 * Builds the manifest of one export from the revision the renderer used (never the head). One
 * rule decides each file's origin, in order: rendered when a render record names its hash;
 * generated when a generation record (or a declared receipt, or a ledger run) names it;
 * otherwise imported, which says only that nothing in this project records making it.
 */
export function buildExportManifest(
  input: ExportManifestInput,
): ExportManifest {
  const { canonical } = input.project;
  const notRecorded = [...input.notRecorded];
  const assets = new Map(canonical.assets.map((a) => [a.id, a]));
  const trackOrder = new Map(canonical.tracks.map((t, i) => [t.id, i]));
  const trackKind = new Map(canonical.tracks.map((t) => [t.id, t.kind]));

  // Records by the hash of what they made.
  const madeBy = new Map<string, { record: TakeRecord; recordHash: string }>();
  for (const [recordHash, record] of [...input.records].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const prior = madeBy.get(record.output.sha256);
    // A render record wins over any other for the same bytes; otherwise the first by hash.
    if (
      !prior ||
      (record.origin === "render" && prior.record.origin !== "render")
    )
      madeBy.set(record.output.sha256, { record, recordHash });
  }

  const used = canonical.clips
    .filter((c) => c.assetId !== null)
    .map((c) => assets.get(c.assetId!));
  if (used.some((a) => !a))
    throw new CommandError(
      "VALIDATION",
      "A clip's media is missing from its revision.",
    );
  const byHash = new Map<string, (typeof canonical.assets)[number]>();
  const idsOf = new Map<string, Set<string>>();
  for (const a of used) {
    if (!a) continue;
    if (!byHash.has(a.hash)) byHash.set(a.hash, a);
    const ids = idsOf.get(a.hash) ?? new Set<string>();
    ids.add(a.id);
    idsOf.set(a.hash, ids);
  }
  if (byHash.size > EXPORT_MANIFEST_LIMITS.media)
    throw tooBig(`${EXPORT_MANIFEST_LIMITS.media} media files`);
  if (canonical.clips.length > EXPORT_MANIFEST_LIMITS.clips)
    throw tooBig(`${EXPORT_MANIFEST_LIMITS.clips} clips`);

  const origins = new Map<string, z.infer<typeof Origin>>();
  const media = [...byHash.values()]
    .sort((a, b) => (a.hash < b.hash ? -1 : 1))
    .map((asset) => {
      const found = madeBy.get(asset.hash);
      const ledger = input.ledger.get(asset.hash);
      const consentIds = [
        ...new Set(input.consentLinks.get(asset.hash) ?? []),
      ].sort();
      if (consentIds.length > EXPORT_MANIFEST_LIMITS.consentsPerMedia)
        throw tooBig(
          `${EXPORT_MANIFEST_LIMITS.consentsPerMedia} consents per file`,
        );
      let origin: z.infer<typeof Origin> = "imported";
      let made: z.infer<typeof MadeSchema> | null = null;
      let model: z.infer<typeof MediaSchema>["model"] = null;
      let inputs: z.infer<typeof MediaSchema>["inputs"] = [];
      if (found) {
        const r = found.record;
        inputs = r.inputs
          .map((i) => ({ sha256: i.assetHash, role: i.role }))
          .sort((a, b) => (a.sha256 + a.role < b.sha256 + b.role ? -1 : 1));
        if (r.origin === "render" && r.request.kind === "render") {
          origin = "rendered";
          made = {
            kind: "render",
            blenderVersion: r.request.blenderVersion,
            sceneHash: r.request.sceneHash,
            width: r.request.width,
            height: r.request.height,
            fps: r.request.fps,
            frames: r.request.frames,
            samples: r.request.samples,
          };
        } else if (r.origin === "declared") {
          origin = "generated";
          made = { kind: "declared" };
        } else if (
          r.request.kind === "generation" &&
          (r.route === "kaggle" || r.route === "comfyui")
        ) {
          origin = "generated";
          made = {
            kind: "generation",
            route: r.route,
            operation: String(r.operation),
            recipe: r.recipe,
            width: r.request.width,
            height: r.request.height,
            durationFrames: r.request.durationFrames,
            fps: r.request.fps,
            steps: r.request.steps,
            reportedModel:
              r.reported?.model && safe(r.reported.model.id, SAFE_MODEL_ID)
                ? {
                    id: r.reported.model.id,
                    version: safe(r.reported.model.version, SAFE_REVISION),
                  }
                : null,
          };
        }
        if (r.model) {
          const id = safe(r.model.id, SAFE_MODEL_ID);
          const licence =
            safe(r.model.licence, SAFE_LICENCE) ??
            (r.model.manifestHash
              ? input.catalogLicence(r.model.manifestHash)
              : null);
          model = {
            id,
            revision: safe(r.model.revision, SAFE_REVISION),
            manifestHash: r.model.manifestHash,
            licence,
          };
          if (id === null)
            notRecorded.push({
              subject: "asset",
              id: asset.id,
              field: "model.id",
            });
          if (licence === null)
            notRecorded.push({
              subject: "asset",
              id: asset.id,
              field: "model.licence",
            });
        } else if (origin === "generated")
          notRecorded.push({ subject: "asset", id: asset.id, field: "model" });
      } else if (ledger) {
        origin = "generated";
        made = { kind: "ledger", recipe: ledger.recipe };
        const licence = ledger.modelManifestHash
          ? input.catalogLicence(ledger.modelManifestHash)
          : null;
        model = {
          id: null,
          revision: null,
          manifestHash: ledger.modelManifestHash,
          licence,
        };
        notRecorded.push({ subject: "asset", id: asset.id, field: "record" });
        if (licence === null)
          notRecorded.push({
            subject: "asset",
            id: asset.id,
            field: "model.licence",
          });
      }
      origins.set(asset.hash, origin);
      return {
        assetIds: [...idsOf.get(asset.hash)!].sort(),
        sha256: asset.hash,
        kind: asset.kind,
        bytes: asset.bytes,
        origin,
        recordHash: found?.recordHash ?? null,
        promptHash: null,
        model,
        licence: null,
        consentIds,
        made,
        inputs: inputs.slice(0, EXPORT_MANIFEST_LIMITS.inputsPerMedia),
      };
    });

  // Takes by the clip they show: the take whose asset hash the clip's media has.
  const takesByHash = new Map<string, TakeLink[]>();
  for (const t of input.takes) {
    const list = takesByHash.get(t.assetHash) ?? [];
    list.push(t);
    takesByHash.set(t.assetHash, list);
  }
  const clips = [...canonical.clips]
    .sort(
      (a, b) =>
        (trackOrder.get(a.trackId) ?? 0) - (trackOrder.get(b.trackId) ?? 0) ||
        a.startTicks - b.startTicks ||
        (a.id < b.id ? -1 : 1),
    )
    .map((c) => {
      const asset = c.assetId ? assets.get(c.assetId)! : null;
      const candidates = asset ? (takesByHash.get(asset.hash) ?? []) : [];
      // Only a take that names one file unambiguously is stated.
      const take = candidates.length === 1 ? candidates[0] : null;
      if (candidates.length > 1)
        notRecorded.push({ subject: "clip", id: c.id, field: "take" });
      const kind = trackKind.get(c.trackId);
      if (kind !== "video" && kind !== "audio")
        throw new CommandError("VALIDATION", "A clip's track is missing.");
      return {
        clipId: c.id,
        trackKind: kind,
        startTicks: c.startTicks,
        durationTicks: c.durationTicks,
        sourceStartTicks: c.sourceStartTicks,
        assetId: asset ? asset.id : null,
        origin: asset ? origins.get(asset.hash)! : ("title" as const),
        take: take
          ? {
              documentId: take.documentId,
              storyContentHash: take.storyContentHash,
              shotId: take.shotId,
              takeId: take.takeId,
            }
          : null,
      };
    });

  // The licence of a file itself is never recorded by a project: stated once, for all of them.
  if (media.length)
    notRecorded.push({ subject: "asset", id: "all", field: "licence" });
  const named = new Set(media.flatMap((m) => m.consentIds));
  const consents = input.consents
    .filter((c) => named.has(c.id))
    .map((c) => ({ id: c.id, purpose: c.purpose, state: c.state }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const id of named)
    if (!consents.some((c) => c.id === id))
      throw new CommandError("VALIDATION", "A linked consent is missing.");
  if (consents.length > EXPORT_MANIFEST_LIMITS.consents)
    throw tooBig(`${EXPORT_MANIFEST_LIMITS.consents} consents`);

  const history = summarizeHistory(
    input.history,
    new Set(
      canonical.documents
        .filter((d) => d.kind === "editProposal")
        .map((d) => d.id),
    ),
    notRecorded,
  );

  if (notRecorded.length > EXPORT_MANIFEST_LIMITS.notRecorded)
    throw tooBig(`${EXPORT_MANIFEST_LIMITS.notRecorded} unrecorded values`);
  notRecorded.sort((a, b) =>
    canonicalJson(a) < canonicalJson(b)
      ? -1
      : canonicalJson(a) > canonicalJson(b)
        ? 1
        : 0,
  );

  const body: ManifestWithoutHash = {
    format: EXPORT_MANIFEST_FORMAT,
    formatVersion: EXPORT_MANIFEST_VERSION,
    subject: { kind: "video", container: "mp4", ...input.subject },
    project: {
      id: canonical.id,
      revision: canonical.revision,
      snapshotHash: input.project.snapshotHash,
      planHash: input.project.planHash,
    },
    tools: input.tools,
    render: input.render,
    media,
    clips,
    consents,
    history,
    notRecorded,
  };
  const manifest = { ...body, manifestHash: manifestHashOf(body) };
  const checked = ExportManifestSchema.safeParse(manifest);
  if (!checked.success)
    throw new CommandError(
      "VALIDATION",
      `The export's provenance manifest is not valid: ${checked.error.issues
        .slice(0, 3)
        .map((i) => i.message)
        .join("; ")}`,
    );
  if (
    Buffer.byteLength(manifestText(checked.data)) > EXPORT_MANIFEST_LIMITS.bytes
  )
    throw tooBig(`${EXPORT_MANIFEST_LIMITS.bytes} bytes`);
  return checked.data;
}

function summarizeHistory(
  steps: HistoryStep[],
  stillHeld: Set<string>,
  notRecorded: z.infer<typeof NotRecordedSchema>[],
): z.infer<typeof HistorySchema> {
  const counts = new Map<string, number>();
  const authors = new Map<string, number>();
  const proposals = new Map<
    string,
    z.infer<typeof HistorySchema>["proposals"][number]
  >();
  const principal = (p: string | null) =>
    p !== null && Principal.safeParse(p).success ? p : null;
  for (const s of steps) {
    const name = s.operation.slice(0, 60);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const who = principal(s.principalId);
    if (who) authors.set(who, (authors.get(who) ?? 0) + 1);
    for (const added of s.proposalsAdded)
      proposals.set(added.documentId, {
        documentId: added.documentId,
        contentHash: added.contentHash,
        filedRevision: s.revision,
        filedBy: who,
        outcome: "pending",
        settledRevision: null,
        settledBy: null,
      });
    for (const id of s.proposalsRemoved) {
      const p = proposals.get(id);
      if (!p) continue;
      p.outcome = s.operation === "proposal.apply" ? "applied" : "discarded";
      p.settledRevision = s.revision;
      p.settledBy = who;
    }
  }
  // A proposal the revision no longer holds that no apply or discard settled was taken away by an
  // undo or a restore.
  for (const p of proposals.values())
    if (p.outcome === "pending" && !stillHeld.has(p.documentId))
      p.outcome = "removed";
  const operations = [...counts]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([operation, count]) => ({ operation, count }));
  const authorList = [...authors]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([p, n]) => ({ principal: p, kind: principalKind(p), revisions: n }));
  let proposalList = [...proposals.values()].sort(
    (a, b) =>
      a.filedRevision - b.filedRevision ||
      (a.documentId < b.documentId ? -1 : 1),
  );
  // The newest are kept when there are more than the limit; the cut is stated.
  if (proposalList.length > EXPORT_MANIFEST_LIMITS.proposals) {
    proposalList = proposalList.slice(-EXPORT_MANIFEST_LIMITS.proposals);
    notRecorded.push({ subject: "history", id: "proposals", field: "older" });
  }
  if (operations.length > EXPORT_MANIFEST_LIMITS.operations)
    throw tooBig(`${EXPORT_MANIFEST_LIMITS.operations} kinds of edit`);
  if (authorList.length > EXPORT_MANIFEST_LIMITS.authors)
    throw tooBig(`${EXPORT_MANIFEST_LIMITS.authors} authors of edits`);
  if (
    steps.some(
      (s) => s.principalId !== null && principal(s.principalId) === null,
    ) ||
    steps.some((s) => s.principalId === null && s.revision > 0)
  )
    notRecorded.push({ subject: "history", id: "authors", field: "principal" });
  return {
    revisions: steps.length,
    operations,
    authors: authorList,
    proposals: proposalList,
  };
}

// ---------------------------------------------------------------------------------------------
// Reading and verifying

/**
 * Reads a stored manifest: its size first, then its schema, then its own hash. Throws
 * `RECOVERY_REQUIRED` (an integrity failure) for a manifest whose bytes no longer match the hash it states.
 */
export function verifyExportManifest(text: string): ExportManifest {
  if (Buffer.byteLength(text) > EXPORT_MANIFEST_LIMITS.bytes)
    throw new CommandError(
      "RECOVERY_REQUIRED",
      "The provenance manifest is larger than any Yamakan writes.",
    );
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CommandError(
      "RECOVERY_REQUIRED",
      "The provenance manifest is not JSON.",
    );
  }
  const parsed = ExportManifestSchema.safeParse(value);
  if (!parsed.success)
    throw new CommandError(
      "RECOVERY_REQUIRED",
      "The provenance manifest does not match its format.",
    );
  if (manifestHashOf(parsed.data) !== parsed.data.manifestHash)
    throw new CommandError(
      "RECOVERY_REQUIRED",
      "The provenance manifest was changed after it was written.",
    );
  return parsed.data;
}

export type VerifyCheck = {
  check: string;
  ok: boolean;
  detail: string;
};

/**
 * The checks anyone can run with only the two files: the manifest's own hash, and that the video
 * is the one it describes. A pass says the bytes are those Yamakan recorded, not who made them.
 */
export function verifyExportFiles(input: {
  manifestText: string;
  videoSha256: string;
  videoBytes: number;
}): { ok: boolean; manifest: ExportManifest | null; checks: VerifyCheck[] } {
  const checks: VerifyCheck[] = [];
  let manifest: ExportManifest | null = null;
  try {
    manifest = verifyExportManifest(input.manifestText);
    checks.push({
      check: "manifest",
      ok: true,
      detail: "The manifest matches its own hash.",
    });
  } catch (e) {
    checks.push({
      check: "manifest",
      ok: false,
      detail: e instanceof Error ? e.message : String(e),
    });
  }
  if (manifest) {
    const same = manifest.subject.sha256 === input.videoSha256;
    checks.push({
      check: "video.sha256",
      ok: same,
      detail: same
        ? "The video's SHA-256 is the one the manifest states."
        : "The video's SHA-256 differs from the one the manifest states: the file was changed or is another file.",
    });
    const size = manifest.subject.bytes === input.videoBytes;
    checks.push({
      check: "video.bytes",
      ok: size,
      detail: size
        ? "The video's size is the one the manifest states."
        : "The video's size differs from the manifest.",
    });
  }
  return { ok: checks.every((c) => c.ok), manifest, checks };
}

// ---------------------------------------------------------------------------------------------
// Build identity

let packageVersion: string | null = null;
/** The service's version (package.json) and build commit (YAMAKAN_BUILD_COMMIT), when set. */
export function buildIdentity(env: NodeJS.ProcessEnv = process.env): {
  identity: { version: string; commit: string | null };
  notRecorded: z.infer<typeof NotRecordedSchema>[];
} {
  if (packageVersion === null) {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as {
      version?: unknown;
    };
    packageVersion =
      typeof pkg.version === "string" && pkg.version.length <= 40
        ? pkg.version
        : "unknown";
  }
  const commit = env.YAMAKAN_BUILD_COMMIT;
  const known = typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit);
  return {
    identity: { version: packageVersion, commit: known ? commit : null },
    notRecorded: known
      ? []
      : [{ subject: "build", id: "yamakan", field: "commit" }],
  };
}

// ---------------------------------------------------------------------------------------------
// The report

export type ReportLanguage = "en" | "ar";
export type ReportSection = { title: string; lines: string[] };

const WORDS = {
  en: {
    title: "Provenance report",
    subject: "The file",
    project: "The project",
    tools: "The tools",
    render: "How it was rendered",
    media: "The media it uses",
    clips: "The timeline",
    consents: "Consents",
    history: "How the timeline was edited",
    notRecorded: "Not recorded",
    video: (
      w: number,
      h: number,
      frames: number,
      rate: string,
      audio: boolean,
    ) =>
      `An MP4 video, ${w}×${h}, ${frames} frames at ${rate} frames per second, ${audio ? "with" : "without"} sound.`,
    sha: (s: string) => `SHA-256: ${s}`,
    bytes: (n: number) => `Size: ${n} bytes.`,
    job: (j: string, a: number) => `Export job ${j}, attempt ${a}.`,
    madeAt: (iso: string) => `Hashed at ${iso} (UTC).`,
    revision: (r: number, s: string) =>
      `Revision ${r} of project, snapshot ${s}.`,
    plan: (p: string | null) => (p ? `Render plan ${p}.` : "No render plan."),
    yamakan: (v: string, c: string | null) =>
      `Yamakan ${v}${c ? `, commit ${c}` : ", build commit not recorded"}.`,
    renderer: (v: number | null) =>
      v === null ? "No renderer." : `Renderer version ${v}.`,
    ffmpeg: (v: string | null, r: string | null, s: string) =>
      `FFmpeg ${v ?? "of an unpinned build"}${r ? ` (${r})` : ""}, SHA-256 ${s}.`,
    blender: (v: string, c: string) => `Blender ${v}, commit ${c}.`,
    variant: (w: number, h: number) => `Exported as a ${w}×${h} variant.`,
    segments: (n: number) =>
      n === 1 ? "Rendered in one pass." : `Rendered in ${n} segments.`,
    loudness: (i: number, t: number) =>
      `Loudness normalised from ${i} to ${t} LUFS.`,
    noLoudness: "Loudness was not normalised.",
    origin: {
      imported:
        "no generation or render record in this project refers to this file",
      generated: "generated, as a record in this project states",
      rendered: "rendered with Blender, as a record in this project states",
    },
    declared:
      "a person's receipt file states how it was made; Yamakan did not run it",
    ledger:
      "a run of the generation service made it; its full record predates take records",
    file: (kind: string, s: string, o: string) => `A ${kind} file, ${s}: ${o}.`,
    model: (id: string | null, rev: string | null, lic: string | null) =>
      `  Model: ${id ?? "not named"}${rev ? ` (${rev})` : ""}; licence: ${lic ?? "not recorded"}.`,
    recipe: (id: string, h: string) => `  Recipe ${id}, ${h}.`,
    record: (h: string) => `  Record ${h} (kept in the workspace).`,
    params: (p: string) => `  Asked for: ${p}.`,
    inputs: (n: number) => `  Made from ${n} input file${n === 1 ? "" : "s"}.`,
    consentsOf: (n: number) => `  Linked to ${n} consent${n === 1 ? "" : "s"}.`,
    clipCount: (v: number, a: number, t: number) =>
      `${v} video clips, ${a} audio clips, ${t} titles.`,
    clipLine: (o: string, start: string, dur: string) =>
      `${o} at ${start} s for ${dur} s.`,
    consentLine: (id: string, purpose: string, state: string) =>
      `${id}: ${purpose}, ${state === "revoked" ? "revoked" : state === "expired" ? "past its end" : "active"}.`,
    noConsents: "No consent is linked to the media of this export.",
    revisions: (n: number) =>
      `The chain to this revision holds ${n} revisions, this one included.`,
    opLine: (op: string, n: number) => `${op}: ${n}`,
    authorLine: (p: string, k: string, n: number) =>
      `${p} (${k}): ${n} revisions.`,
    proposalLine: (
      id: string,
      outcome: string,
      filed: number,
      settled: number | null,
    ) =>
      `Proposal ${id}, filed at revision ${filed}: ${outcome}${settled === null ? "" : ` at revision ${settled}`}.`,
    outcome: {
      applied: "applied",
      discarded: "discarded",
      pending: "still pending",
      removed: "taken away by an undo or a restore",
    },
    kind: {
      person: "a person",
      agent: "an agent",
      local: "the command line on this computer",
      service: "the service",
    },
    nr: (s: string, id: string, f: string) => `${s} ${id}: ${f}`,
    nothingMissing: "Everything this format holds was recorded.",
    hashNote:
      "The manifest's hash shows only that its bytes are unchanged since it was written; anyone who changes a manifest can recompute it. Verification in the workspace compares it with what the workspace recorded.",
    short: {
      imported: "Imported media",
      generated: "Generated media",
      rendered: "Rendered media",
      title: "A title",
    },
  },
  ar: {
    title: "تقرير المصدر",
    subject: "الملف",
    project: "المشروع",
    tools: "الأدوات",
    render: "طريقة التصيير",
    media: "الوسائط المستخدمة",
    clips: "الخط الزمني",
    consents: "الموافقات",
    history: "طريقة تحرير الخط الزمني",
    notRecorded: "ما لم يُسجَّل",
    video: (
      w: number,
      h: number,
      frames: number,
      rate: string,
      audio: boolean,
    ) =>
      `فيديو MP4، ‏${w}×${h}، عدد الإطارات: ${frames}، بمعدل ${rate} إطار في الثانية، ${audio ? "مع صوت" : "بلا صوت"}.`,
    sha: (s: string) => `SHA-256: ${s}`,
    bytes: (n: number) => `الحجم بالبايت: ${n}.`,
    job: (j: string, a: number) => `مهمة التصدير ${j}، المحاولة: ${a}.`,
    madeAt: (iso: string) => `وقت حساب البصمة: ${iso} (UTC).`,
    revision: (r: number, s: string) => `مراجعة المشروع: ${r}، اللقطة ${s}.`,
    plan: (p: string | null) =>
      p ? `خطة التصيير: ${p}.` : "لا توجد خطة تصيير.",
    yamakan: (v: string, c: string | null) =>
      `Yamakan ${v}${c ? `، الإيداع ${c}` : "، إيداع البناء غير مسجَّل"}.`,
    renderer: (v: number | null) =>
      v === null ? "لا يوجد مُصيِّر." : `إصدار المُصيِّر: ${v}.`,
    ffmpeg: (v: string | null, r: string | null, s: string) =>
      `FFmpeg ${v ?? "من بناء غير مثبَّت"}${r ? ` (${r})` : ""}، SHA-256 ${s}.`,
    blender: (v: string, c: string) => `Blender ${v}، الإيداع ${c}.`,
    variant: (w: number, h: number) => `صُدِّر بنسخة مقاسها ${w}×${h}.`,
    segments: (n: number) =>
      n === 1 ? "صُيِّر في مرور واحد." : `عدد مقاطع التصيير: ${n}.`,
    loudness: (i: number, t: number) =>
      `ضُبط مستوى الصوت من ${i} إلى ${t} LUFS.`,
    noLoudness: "لم يُضبط مستوى الصوت.",
    origin: {
      imported: "لا يشير إلى هذا الملف أي سجل توليد أو تصيير في هذا المشروع",
      generated: "مولَّد، كما يذكر سجل في هذا المشروع",
      rendered: "مصيَّر ببرنامج Blender، كما يذكر سجل في هذا المشروع",
    },
    declared: "يذكر ملف إيصال قدّمه شخص طريقة صنعه؛ لم يشغّله Yamakan",
    ledger: "صنعه تشغيل لخدمة التوليد؛ سجله الكامل أقدم من سجلات اللقطات",
    file: (kind: string, s: string, o: string) => `ملف (${kind})، ${s}: ${o}.`,
    model: (id: string | null, rev: string | null, lic: string | null) =>
      `  النموذج: ${id ?? "غير مسمّى"}${rev ? ` (${rev})` : ""}؛ الترخيص: ${lic ?? "غير مسجَّل"}.`,
    recipe: (id: string, h: string) => `  الوصفة ${id}، ${h}.`,
    record: (h: string) => `  السجل ${h} (محفوظ في مساحة العمل).`,
    params: (p: string) => `  المطلوب: ${p}.`,
    inputs: (n: number) => `  عدد ملفات الإدخال: ${n}.`,
    consentsOf: (n: number) => `  عدد الموافقات المرتبطة: ${n}.`,
    clipCount: (v: number, a: number, t: number) =>
      `مقاطع الفيديو: ${v}، المقاطع الصوتية: ${a}، العناوين: ${t}.`,
    clipLine: (o: string, start: string, dur: string) =>
      `${o} عند ${start} ث لمدة ${dur} ث.`,
    consentLine: (id: string, purpose: string, state: string) =>
      `${id}: ${purpose}، ${state === "revoked" ? "مسحوبة" : state === "expired" ? "منتهية المدة" : "سارية"}.`,
    noConsents: "لا ترتبط أي موافقة بوسائط هذا التصدير.",
    revisions: (n: number) =>
      `عدد المراجعات في السلسلة حتى هذه، وهي منها: ${n}.`,
    opLine: (op: string, n: number) => `${op}: ${n}`,
    authorLine: (p: string, k: string, n: number) =>
      `${p} (${k}): عدد المراجعات ${n}.`,
    proposalLine: (
      id: string,
      outcome: string,
      filed: number,
      settled: number | null,
    ) =>
      `الاقتراح ${id}، قُدِّم عند المراجعة ${filed}: ${outcome}${settled === null ? "" : ` عند المراجعة ${settled}`}.`,
    outcome: {
      applied: "طُبِّق",
      discarded: "استُبعد",
      pending: "ما زال معلّقًا",
      removed: "أزاله تراجع أو استعادة",
    },
    kind: {
      person: "شخص",
      agent: "وكيل",
      local: "سطر الأوامر على هذا الحاسوب",
      service: "الخدمة",
    },
    nr: (s: string, id: string, f: string) => `${s} ${id}: ${f}`,
    nothingMissing: "سُجِّل كل ما يحمله هذا التنسيق.",
    hashNote:
      "تُثبت بصمة البيان فقط أن بايتاته لم تتغير منذ كتابته؛ ومن يغيّر بيانًا يستطيع أن يعيد حسابها. أما التحقق في مساحة العمل فيقارنه بما سجّلته.",
    short: {
      imported: "وسائط مستوردة",
      generated: "وسائط مولَّدة",
      rendered: "وسائط مصيَّرة",
      title: "عنوان",
    },
  },
} as const;

const TICKS_PER_SECOND = 705_600_000;
const secs = (ticks: number) => (ticks / TICKS_PER_SECOND).toFixed(2);

/**
 * A plain report of one manifest, in English or Arabic. It names no person and holds no prompt:
 * the manifest holds none. Its last line says what it is not.
 */
export function provenanceReport(
  manifest: ExportManifest,
  lang: ReportLanguage = "en",
): { sections: ReportSection[]; text: string } {
  const w = WORDS[lang];
  const sections: ReportSection[] = [];
  const s = manifest.subject;
  const subject: string[] = [];
  if (s.kind === "video") {
    subject.push(
      w.video(
        s.width,
        s.height,
        s.durationFrames,
        `${s.frameRate.num}/${s.frameRate.den}`,
        s.hasAudio,
      ),
      w.job(s.jobId, s.attempt),
    );
  }
  subject.push(
    w.sha(s.sha256),
    w.bytes(s.bytes),
    w.madeAt(new Date(s.madeAtMs).toISOString()),
    w.hashNote,
  );
  sections.push({ title: w.subject, lines: subject });
  sections.push({
    title: w.project,
    lines: [
      w.revision(manifest.project.revision, manifest.project.snapshotHash),
      w.plan(manifest.project.planHash),
    ],
  });
  const t = manifest.tools;
  const tools = [
    w.yamakan(t.yamakan.version, t.yamakan.commit),
    w.renderer(t.rendererVersion),
  ];
  if (t.ffmpeg)
    tools.push(w.ffmpeg(t.ffmpeg.version, t.ffmpeg.receipt, t.ffmpeg.sha256));
  if (t.blender) tools.push(w.blender(t.blender.version, t.blender.commit));
  sections.push({ title: w.tools, lines: tools });
  if (manifest.render) {
    const r = manifest.render;
    const lines = [w.segments(r.segments)];
    if (r.variant) lines.push(w.variant(r.variant.width, r.variant.height));
    lines.push(
      r.loudness
        ? w.loudness(r.loudness.inputI, r.loudness.targetI)
        : w.noLoudness,
    );
    sections.push({ title: w.render, lines });
  }
  const media: string[] = [];
  for (const m of manifest.media) {
    const origin =
      m.made?.kind === "declared"
        ? w.declared
        : m.made?.kind === "ledger"
          ? w.ledger
          : w.origin[m.origin];
    media.push(w.file(m.kind, m.sha256, origin));
    if (m.model)
      media.push(w.model(m.model.id, m.model.revision, m.model.licence));
    if (m.made?.kind === "generation" && m.made.recipe)
      media.push(w.recipe(m.made.recipe.id, m.made.recipe.hash));
    if (m.made?.kind === "generation") {
      const p = [
        m.made.width && m.made.height
          ? `${m.made.width}×${m.made.height}`
          : null,
        m.made.durationFrames ? `${m.made.durationFrames}f` : null,
        m.made.fps ? `${m.made.fps} fps` : null,
        m.made.steps ? `${m.made.steps} steps` : null,
      ].filter(Boolean);
      if (p.length) media.push(w.params(p.join(", ")));
    }
    if (m.made?.kind === "render")
      media.push(
        w.params(
          `${m.made.width}×${m.made.height}, ${m.made.frames}f, ${m.made.fps} fps, ${m.made.samples} samples`,
        ),
      );
    if (m.recordHash) media.push(w.record(m.recordHash));
    if (m.inputs.length) media.push(w.inputs(m.inputs.length));
    if (m.consentIds.length) media.push(w.consentsOf(m.consentIds.length));
  }
  sections.push({ title: w.media, lines: media });
  const clipLines = [
    w.clipCount(
      manifest.clips.filter(
        (c) => c.trackKind === "video" && c.origin !== "title",
      ).length,
      manifest.clips.filter((c) => c.trackKind === "audio").length,
      manifest.clips.filter((c) => c.origin === "title").length,
    ),
  ];
  for (const c of manifest.clips)
    clipLines.push(
      w.clipLine(w.short[c.origin], secs(c.startTicks), secs(c.durationTicks)),
    );
  sections.push({ title: w.clips, lines: clipLines });
  sections.push({
    title: w.consents,
    lines: manifest.consents.length
      ? manifest.consents.map((c) => w.consentLine(c.id, c.purpose, c.state))
      : [w.noConsents],
  });
  const h = manifest.history;
  sections.push({
    title: w.history,
    lines: [
      w.revisions(h.revisions),
      ...h.operations.map((o) => w.opLine(o.operation, o.count)),
      ...h.authors.map((a) =>
        w.authorLine(a.principal, w.kind[a.kind], a.revisions),
      ),
      ...h.proposals.map((p) =>
        w.proposalLine(
          p.documentId,
          w.outcome[p.outcome],
          p.filedRevision,
          p.settledRevision,
        ),
      ),
    ],
  });
  sections.push({
    title: w.notRecorded,
    lines: manifest.notRecorded.length
      ? manifest.notRecorded.map((n) => w.nr(n.subject, n.id, n.field))
      : [w.nothingMissing],
  });
  let text = [w.title, ""]
    .concat(
      sections.flatMap((x) => [x.title, ...x.lines.map((l) => `  ${l}`), ""]),
    )
    .concat([REPORT_CLOSING[lang]])
    .join("\n");
  if (text.length > EXPORT_MANIFEST_LIMITS.reportChars) {
    const closing = `\n…\n${REPORT_CLOSING[lang]}`;
    text =
      text.slice(0, EXPORT_MANIFEST_LIMITS.reportChars - closing.length) +
      closing;
  }
  return { sections, text };
}
