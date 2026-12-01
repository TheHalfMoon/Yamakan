// What an export's provenance manifest (MPR-701) is built from, read from the workspace: the frozen
// revision, its stories' takes and their records, the generation ledger, the consents its reference
// packs link, the chain of revisions that led to it, and the tools that ran. The building itself is
// pure (core/export-manifest.ts); this is the one place that reads for it, and the one lineage
// resolver (MPR-506 adopts it).
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  EXPORT_MANIFEST_LIMITS,
  buildExportManifest,
  buildIdentity,
  provenanceReport,
  verifyExportManifest,
  type ReportLanguage,
  type VerifyCheck,
  type ExportManifest,
  type ExportManifestInput,
  type HistoryStep,
  type TakeLink,
} from "./export-manifest.ts";
import type { ProjectStore } from "./store.ts";
import { CommandError, toCommandError } from "./command/errors.ts";
import { canonicalJson } from "./hash/canonical.ts";
import type { CanonicalProject } from "./canonical.ts";
import type { TakeRecord } from "./take-record.ts";
import type { GenerationLedger } from "./engines/generation.ts";
import {
  ReferencePackSchema,
  StoredStorySchema,
  upgradeStory,
} from "./story.ts";
import { RENDERER_VERSION, type RenderReceipt } from "./render.ts";
import { BLENDER_PIN } from "./blender/runtime.ts";
import { VENDOR_FFMPEG_DIR, mediaTools } from "./process/workers.ts";

/** SHA-256 of a file, read as a stream in pieces of at most 1 MiB. */
export async function sha256OfFile(
  file: string,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file, {
    highWaterMark: 1 << 20,
  })) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

// The binaries' hashes, once per file version: a 100 MB tool is not hashed for every export. A
// failed read is not kept, so the next export tries again.
const toolHashes = new Map<string, Promise<string>>();
async function toolSha256(file: string) {
  const stat = statSync(file);
  const key = `${file}\u0000${stat.size}\u0000${stat.mtimeMs}`;
  let known = toolHashes.get(key);
  if (!known) {
    known = sha256OfFile(file).then(
      (x) => x.sha256,
      (e) => {
        toolHashes.delete(key);
        throw e;
      },
    );
    toolHashes.set(key, known);
  }
  return known;
}

type PinnedBuild = {
  receipt: string;
  ffmpegVersion: string;
  libassVersion: string;
  ffmpegSha256: string;
  ffprobeSha256: string;
};
let pinned: PinnedBuild | null | undefined;
function pinnedBuild(): PinnedBuild | null {
  if (pinned === undefined) {
    try {
      pinned = JSON.parse(
        readFileSync(path.join(VENDOR_FFMPEG_DIR, "BUILD.json"), "utf8"),
      ) as PinnedBuild;
    } catch {
      pinned = null;
    }
  }
  return pinned;
}

/**
 * The tools that made an export. FFmpeg's build receipt, version and libass's version are stated
 * only when the binary that ran is the pinned build (its SHA-256 is the one BUILD.json records);
 * otherwise they are null and listed as not recorded. The hash is always that of what ran.
 */
export async function exportTools(
  receipt: RenderReceipt,
  rendered: boolean,
  tools: { ffmpeg: string; ffprobe: string } = mediaTools(),
): Promise<{
  tools: ExportManifestInput["tools"];
  notRecorded: ExportManifestInput["notRecorded"];
}> {
  const build = buildIdentity();
  const notRecorded = [...build.notRecorded];
  const [ffmpegSha, ffprobeSha] = await Promise.all([
    toolSha256(tools.ffmpeg),
    toolSha256(tools.ffprobe),
  ]);
  const pin = pinnedBuild();
  const isPinned =
    pin !== null &&
    pin.ffmpegSha256 === ffmpegSha &&
    pin.ffprobeSha256 === ffprobeSha;
  if (!isPinned)
    notRecorded.push(
      { subject: "tool", id: "ffmpeg", field: "version" },
      { subject: "tool", id: "ffmpeg", field: "receipt" },
      { subject: "tool", id: "libass", field: "version" },
    );
  return {
    tools: {
      yamakan: build.identity,
      rendererVersion: RENDERER_VERSION,
      ffmpeg: {
        receipt: isPinned ? pin.receipt : null,
        version: isPinned ? pin.ffmpegVersion : null,
        sha256: ffmpegSha,
      },
      ffprobe: { sha256: ffprobeSha },
      libass: {
        version: isPinned ? pin.libassVersion : null,
        api: receipt.libassApi,
      },
      blender: rendered
        ? { version: BLENDER_PIN.version, commit: BLENDER_PIN.commit }
        : null,
    },
    notRecorded,
  };
}

type NotRecorded = ExportManifestInput["notRecorded"];

/**
 * The takes of a revision's stories, and the records they name. A story or record that cannot be
 * read is listed as not recorded, not a reason to refuse the export: the renderer never needed it.
 */
function takesOf(store: ProjectStore, project: CanonicalProject) {
  const takes: TakeLink[] = [];
  const records = new Map<string, TakeRecord>();
  const packs: { contentHash: string }[] = [];
  const notRecorded: NotRecorded = [];
  const assetHash = new Map(project.assets.map((a) => [a.id, a.hash]));
  for (const ref of project.documents) {
    if (ref.kind !== "story") continue;
    let story;
    try {
      story = upgradeStory(
        StoredStorySchema.parse(
          JSON.parse(store.documentBytes(ref).toString("utf8")),
        ),
      );
    } catch {
      notRecorded.push({ subject: "story", id: ref.id, field: "unreadable" });
      continue;
    }
    for (const scene of story.scenes)
      for (const shot of scene.shots) {
        for (const pin of shot.referencePacks)
          packs.push({ contentHash: pin.contentHash });
        for (const take of shot.takes) {
          const hash = assetHash.get(take.assetId);
          if (!hash) continue;
          takes.push({
            documentId: ref.id,
            storyContentHash: ref.contentHash,
            shotId: shot.id,
            takeId: take.id,
            assetHash: hash,
            recordHash: take.recordHash ?? null,
          });
          if (take.recordHash && !records.has(take.recordHash))
            try {
              records.set(
                take.recordHash,
                store.takeRecord(project.id, ref.id, take.recordHash),
              );
            } catch {
              notRecorded.push({
                subject: "record",
                id: take.recordHash,
                field: "unreadable",
              });
            }
        }
      }
  }
  return { takes, records, packs, notRecorded };
}

/** Each media hash's consents: a pack entry that is that file, or that its record used as input. */
function consentLinksOf(
  store: ProjectStore,
  packs: { contentHash: string }[],
  records: Map<string, TakeRecord>,
  used: Set<string>,
  notRecorded: NotRecorded,
) {
  const byEntry = new Map<string, Set<string>>();
  for (const hash of new Set(packs.map((p) => p.contentHash))) {
    let pack;
    try {
      pack = ReferencePackSchema.parse(
        JSON.parse(
          store
            .documentBytes({
              id: "00000000-0000-4000-8000-000000000000",
              kind: "referencePack",
              schemaVersion: 1,
              contentHash: hash,
            })
            .toString("utf8"),
        ),
      );
    } catch {
      notRecorded.push({ subject: "story", id: hash, field: "referencePack" });
      continue;
    }
    for (const e of pack.entries)
      if (e.consentId && e.characterId) {
        const set = byEntry.get(e.assetHash) ?? new Set<string>();
        set.add(e.consentId);
        byEntry.set(e.assetHash, set);
      }
  }
  const links = new Map<string, string[]>();
  const add = (media: string, from: string) => {
    for (const id of byEntry.get(from) ?? []) {
      const list = links.get(media) ?? [];
      if (!list.includes(id)) list.push(id);
      links.set(media, list);
    }
  };
  for (const media of used) add(media, media);
  for (const r of records.values())
    if (used.has(r.output.sha256))
      for (const i of r.inputs) add(r.output.sha256, i.assetHash);
  return links;
}

/** Each consent's state at a moment: revoked by then, past its end, or active. */
function consentStates(db: DatabaseSync, ids: string[], atMs: number) {
  const out: ExportManifestInput["consents"] = [];
  for (const id of ids) {
    const row = db
      .prepare(
        "SELECT c.id, c.purpose, c.expires_at AS expiresAt, r.revoked_at AS revokedAt FROM likeness_consents c LEFT JOIN consent_revocations r ON r.consent_id = c.id WHERE c.id = ?",
      )
      .get(id) as
      | {
          id: string;
          purpose: string;
          expiresAt: number;
          revokedAt: number | null;
        }
      | undefined;
    if (row)
      out.push({
        id: row.id,
        purpose: row.purpose,
        state:
          row.revokedAt !== null && row.revokedAt <= atMs
            ? "revoked"
            : row.expiresAt <= atMs
              ? "expired"
              : "active",
      });
  }
  return out;
}

const PROPOSAL_OPERATIONS = new Set([
  "proposal.create",
  "proposal.apply",
  "proposal.discard",
]);

/**
 * The chain of revisions that led to this one, oldest first, with who made each. Proposals are read
 * from the snapshots of the steps that filed or settled them, each snapshot once.
 */
function historyOf(
  store: ProjectStore,
  projectId: string,
  revision: number,
): HistoryStep[] {
  const rows = store.read((db) => {
    const chain: {
      revision: number;
      parent: number | null;
      operation: string;
      principal: string | null;
    }[] = [];
    let at: number | null = revision;
    const step = db.prepare(
      "SELECT r.revision, r.parent_revision AS parent, r.operation, coalesce(r.principal_id, c.principal_id) AS principal FROM revisions r LEFT JOIN command_receipts c ON c.id = r.receipt_id WHERE r.project_id = ? AND r.revision = ?",
    );
    const seen = new Set<number>();
    while (at !== null && !seen.has(at)) {
      seen.add(at);
      const row = step.get(projectId, at) as (typeof chain)[number] | undefined;
      if (!row) break;
      chain.push(row);
      at = row.parent;
    }
    return chain.reverse();
  });
  const held = new Map<number, Map<string, string>>();
  const proposalsOf = (rev: number) => {
    let known = held.get(rev);
    if (!known) {
      const { project } = store.revisionCanonical(projectId, rev);
      known = new Map(
        project.documents
          .filter((d) => d.kind === "editProposal")
          .map((d) => [d.id, d.contentHash]),
      );
      held.set(rev, known);
    }
    return known;
  };
  return rows.map((r) => {
    let added: HistoryStep["proposalsAdded"] = [];
    let removed: string[] = [];
    if (PROPOSAL_OPERATIONS.has(r.operation) && r.parent !== null) {
      const now = proposalsOf(r.revision);
      const before = proposalsOf(r.parent);
      added = [...now]
        .filter(([id]) => !before.has(id))
        .map(([documentId, contentHash]) => ({ documentId, contentHash }));
      removed = [...before.keys()].filter((id) => !now.has(id));
    }
    return {
      revision: r.revision,
      operation: r.operation,
      principalId: r.principal,
      proposalsAdded: added,
      proposalsRemoved: removed,
    };
  });
}

/** The manifest of one export attempt, from the frozen revision the renderer drew. */
export async function exportManifestFor(input: {
  store: ProjectStore;
  ledger: GenerationLedger;
  projectId: string;
  revision: number;
  jobId: string;
  attempt: number;
  video: { sha256: string; bytes: number };
  receipt: RenderReceipt;
  segments: number;
  variant: { width: number; height: number } | null;
  normalizeLoudness: boolean;
  madeAtMs: number;
  tools?: { ffmpeg: string; ffprobe: string };
  // The tools a stored manifest names, when it is rebuilt to be compared: nothing is run or hashed.
  knownTools?: ExportManifestInput["tools"];
}): Promise<ExportManifest> {
  const { store } = input;
  const { project, snapshotHash } = store.revisionCanonical(
    input.projectId,
    input.revision,
  );
  const { takes, records, packs, notRecorded } = takesOf(store, project);
  const used = new Set(
    project.clips
      .filter((c) => c.assetId !== null)
      .map((c) => project.assets.find((a) => a.id === c.assetId)?.hash)
      .filter((h): h is string => typeof h === "string"),
  );
  const consentLinks = consentLinksOf(store, packs, records, used, notRecorded);
  const consentIds = [...new Set([...consentLinks.values()].flat())];
  const consents = store.read((db) =>
    consentStates(db, consentIds, input.madeAtMs),
  );
  // Each output's first run: a later run that brought in the same bytes does not replace it.
  const ledger = new Map<
    string,
    {
      startedAt: number;
      recipe: { id: string; hash: string } | null;
      modelManifestHash: string | null;
    }
  >();
  for (const run of input.ledger.list(input.projectId)) {
    const lineage = run.imported?.lineage;
    if (!lineage || !used.has(lineage.outputHash)) continue;
    const prior = ledger.get(lineage.outputHash);
    if (prior && prior.startedAt <= run.startedAt) continue;
    ledger.set(lineage.outputHash, {
      startedAt: run.startedAt,
      recipe: { id: lineage.recipeId, hash: lineage.recipeHash },
      modelManifestHash: lineage.modelManifestHash,
    });
  }
  const rendered = [...records.values()].some(
    (r) => r.origin === "render" && used.has(r.output.sha256),
  );
  const tools = input.knownTools
    ? { tools: input.knownTools, notRecorded: [] }
    : await exportTools(input.receipt, rendered, input.tools);
  const rate = project.output.fps;
  return buildExportManifest({
    subject: {
      jobId: input.jobId,
      attempt: input.attempt,
      sha256: input.video.sha256,
      bytes: input.video.bytes,
      width: input.receipt.width,
      height: input.receipt.height,
      frameRate: { num: rate.num, den: rate.den },
      durationFrames: input.receipt.durationFrames,
      hasAudio: input.receipt.hasAudio,
      normalizeLoudness: input.normalizeLoudness,
      madeAtMs: input.madeAtMs,
    },
    project: {
      canonical: project,
      snapshotHash,
      planHash: input.receipt.planHash,
    },
    render: {
      segments: input.segments,
      variant: input.variant,
      loudness: input.receipt.loudness,
    },
    tools: tools.tools,
    records,
    takes,
    ledger: new Map(
      [...ledger].map(([hash, { recipe, modelManifestHash }]) => [
        hash,
        { recipe, modelManifestHash },
      ]),
    ),
    consentLinks,
    consents,
    history: historyOf(store, input.projectId, input.revision),
    // The catalog names a model by its host, model and revision, not by a manifest hash, so it
    // cannot say a licence here: only a take's own record does.
    catalogLicence: () => null,
    notRecorded: [...tools.notRecorded, ...notRecorded],
  });
}

// ---------------------------------------------------------------------------------------------
// Reading an export's manifest, its report, and checking it against the workspace

const BEFORE_MANIFESTS =
  "This export was made before manifests were written; export again to get one.";

type SucceededExport = {
  projectId: string;
  revision: number;
  attempt: number;
  artifact: string;
  manifestSha256: string | null;
};

/** A completed export job and its succeeded attempt, or a refusal. */
export function succeededExport(
  store: ProjectStore,
  jobId: string,
): SucceededExport {
  const found = store.read((db) => {
    const job = db
      .prepare(
        "SELECT project_id, kind, state, frozen_revision, artifact FROM jobs WHERE job_id = ?",
      )
      .get(jobId) as
      | {
          project_id: string;
          kind: string;
          state: string;
          frozen_revision: number;
          artifact: string | null;
        }
      | undefined;
    if (!job) return null;
    const attempt = db
      .prepare(
        "SELECT attempt_no, receipt FROM attempts WHERE job_id = ? AND state = 'succeeded' ORDER BY attempt_no DESC",
      )
      .get(jobId) as { attempt_no: number; receipt: string | null } | undefined;
    return { job, attempt };
  });
  if (!found) throw new CommandError("NOT_FOUND", "Job not found.");
  const { job, attempt } = found;
  if (
    job.kind !== "export" ||
    job.state !== "succeeded" ||
    !attempt ||
    !job.artifact
  )
    throw new CommandError(
      "NOT_FOUND",
      "Only a completed export has a provenance manifest.",
    );
  let manifestSha256: string | null = null;
  try {
    const receipt = attempt.receipt
      ? (JSON.parse(attempt.receipt) as { manifestSha256?: unknown })
      : null;
    if (
      typeof receipt?.manifestSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.manifestSha256)
    )
      manifestSha256 = receipt.manifestSha256;
  } catch {
    // An unreadable receipt states no manifest.
  }
  return {
    projectId: job.project_id,
    revision: job.frozen_revision,
    attempt: attempt.attempt_no,
    artifact: job.artifact,
    manifestSha256,
  };
}

/**
 * The stored manifest of a completed export, checked against the hash its attempt recorded and
 * against its own hash. Only `exports/<jobId>/manifest-<attempt>.json` is ever opened.
 */
export async function readExportManifest(
  store: ProjectStore,
  jobId: string,
): Promise<{ manifest: ExportManifest; sha256: string }> {
  const done = succeededExport(store, jobId);
  if (!done.manifestSha256)
    throw new CommandError("NOT_FOUND", BEFORE_MANIFESTS);
  const file = await store.file(
    done.projectId,
    "exports",
    jobId,
    `manifest-${done.attempt}.json`,
  );
  let bytes: Buffer;
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > EXPORT_MANIFEST_LIMITS.bytes)
      throw new Error("size");
    bytes = readFileSync(file);
  } catch {
    throw new CommandError(
      "RECOVERY_REQUIRED",
      "The export's provenance manifest is missing or damaged; export again to get a new one.",
    );
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== done.manifestSha256)
    throw new CommandError(
      "RECOVERY_REQUIRED",
      "The export's provenance manifest was changed after it was written; export again to get a new one.",
    );
  const manifest = verifyExportManifest(bytes.toString("utf8"));
  if (
    manifest.subject.kind !== "video" ||
    manifest.subject.jobId !== jobId ||
    manifest.subject.attempt !== done.attempt
  )
    throw new CommandError(
      "RECOVERY_REQUIRED",
      "The export's provenance manifest names another export.",
    );
  return { manifest, sha256 };
}

/** The plain report of a completed export. Prompt text stays refused until FD-2 allows it. */
export async function exportProvenanceReport(
  store: ProjectStore,
  input: {
    jobId: string;
    prompts?: "hash" | "text";
    language?: ReportLanguage;
  },
) {
  if (input.prompts === "text")
    throw new CommandError(
      "VALIDATION",
      "A report with prompt text is not available: no founder decision allows an export's prompts to be shown (FD-2).",
    );
  const { manifest } = await readExportManifest(store, input.jobId);
  const report = provenanceReport(manifest, input.language ?? "en");
  return {
    report: { language: input.language ?? "en", sections: report.sections },
    text: report.text,
  };
}

/**
 * An independent check of one completed export against the workspace, each check stated. It
 * re-hashes the video and the manifest, rebuilds the manifest's account of the frozen revision
 * from the workspace and compares it, and re-hashes every media file the manifest names. A pass
 * says the files and records agree; it does not say who made the video.
 */
export async function verifyExport(
  store: ProjectStore,
  ledger: GenerationLedger,
  jobId: string,
): Promise<{ ok: boolean; checks: VerifyCheck[] }> {
  const checks: VerifyCheck[] = [];
  const add = (check: string, ok: boolean, detail: string) =>
    checks.push({ check, ok, detail });
  const done = succeededExport(store, jobId);
  if (!done.manifestSha256)
    throw new CommandError("NOT_FOUND", BEFORE_MANIFESTS);
  let manifest: ExportManifest | null = null;
  try {
    manifest = (await readExportManifest(store, jobId)).manifest;
    add(
      "manifest",
      true,
      "The manifest is the one the export recorded, and matches its own hash.",
    );
  } catch (e) {
    add("manifest", false, toCommandError(e).message);
  }
  if (!manifest) return { ok: false, checks };
  const subject = manifest.subject;
  // The video the artifact route serves.
  const videoFile = await store.file(
    done.projectId,
    "exports",
    jobId,
    `render-${done.attempt}.mp4`,
  );
  try {
    const video = await sha256OfFile(videoFile);
    add(
      "video",
      video.sha256 === subject.sha256 && video.bytes === subject.bytes,
      video.sha256 === subject.sha256 && video.bytes === subject.bytes
        ? "The video is the file the manifest describes."
        : "The video differs from the file the manifest describes: it was changed or replaced.",
    );
  } catch {
    add("video", false, "The export's video is missing.");
  }
  // The revision the manifest names is the one the job froze.
  const revisionOk =
    manifest.project.id === done.projectId &&
    manifest.project.revision === done.revision;
  add(
    "revision",
    revisionOk,
    revisionOk
      ? "The manifest names the revision the export rendered."
      : "The manifest names another project or revision.",
  );
  if (revisionOk) {
    const { snapshotHash } = store.revisionCanonical(
      done.projectId,
      done.revision,
    );
    add(
      "snapshot",
      snapshotHash === manifest.project.snapshotHash,
      snapshotHash === manifest.project.snapshotHash
        ? "The revision's stored snapshot is the one the manifest names."
        : "The revision's stored snapshot differs from the one the manifest names.",
    );
    // The account of the revision, rebuilt from the workspace now. Tools and the time it was hashed
    // are facts of the run, not of the workspace, so they are not rebuilt.
    try {
      const rebuilt = await exportManifestFor({
        store,
        ledger,
        projectId: done.projectId,
        revision: done.revision,
        jobId,
        attempt: done.attempt,
        video: { sha256: subject.sha256, bytes: subject.bytes },
        receipt: {
          planHash: manifest.project.planHash ?? "0".repeat(64),
          width: subject.kind === "video" ? subject.width : 2,
          height: subject.kind === "video" ? subject.height : 2,
          durationFrames: subject.kind === "video" ? subject.durationFrames : 1,
          hasAudio: subject.kind === "video" ? subject.hasAudio : false,
          libassApi: manifest.tools.libass?.api ?? null,
          loudness: manifest.render?.loudness ?? null,
        },
        segments: manifest.render?.segments ?? 1,
        variant: manifest.render?.variant ?? null,
        normalizeLoudness:
          subject.kind === "video" ? subject.normalizeLoudness : false,
        // Consent states are as of the moment the export was hashed.
        madeAtMs: subject.madeAtMs,
        // The tools are facts of the run: named as stored, never run or hashed again.
        knownTools: manifest.tools,
      });
      for (const part of ["media", "clips", "history"] as const) {
        const same =
          canonicalJson(rebuilt[part]) === canonicalJson(manifest[part]);
        add(
          part,
          same,
          same
            ? `The ${part} the manifest states are what the workspace records.`
            : `The ${part} the manifest states differ from what the workspace records.`,
        );
      }
      // Which consents, for what: a revocation recorded later than the export is not an
      // inconsistency, so the states are reported on their own and do not fail the check.
      const idsAndPurposes = (xs: ExportManifest["consents"]) =>
        canonicalJson(xs.map((c) => [c.id, c.purpose]));
      const sameConsents =
        idsAndPurposes(rebuilt.consents) === idsAndPurposes(manifest.consents);
      add(
        "consents",
        sameConsents,
        sameConsents
          ? "The consents the manifest names are those the workspace links to these media."
          : "The consents the manifest names differ from those the workspace links to these media.",
      );
      const now = store.read((db) =>
        consentStates(
          db,
          manifest.consents.map((c) => c.id),
          Date.now(),
        ),
      );
      const changed = manifest.consents.filter(
        (c) => now.find((n) => n.id === c.id)?.state !== c.state,
      ).length;
      add(
        "consentsNow",
        true,
        changed === 0
          ? "No consent's state has changed since the export."
          : `${changed} consent(s) changed state since the export (revoked or past their end); the manifest states them as they were.`,
      );
      // Only a document that could be read when the export was made and can no longer be: one
      // the manifest already lists as unreadable is no change.
      const unreadableKey = (n: ExportManifest["notRecorded"][number]) =>
        n.field === "unreadable" || n.field === "referencePack"
          ? `${n.subject}\u0000${n.id}\u0000${n.field}`
          : null;
      const already = new Set(
        manifest.notRecorded.map(unreadableKey).filter((k) => k !== null),
      );
      const unreadable = rebuilt.notRecorded.filter((n) => {
        const key = unreadableKey(n);
        return key !== null && !already.has(key);
      }).length;
      add(
        "records",
        unreadable === 0,
        unreadable === 0
          ? "Every story, record and reference pack that could be read at the export still can."
          : `${unreadable} story, record or reference pack document(s) of this revision can no longer be read.`,
      );
    } catch (e) {
      const known = e instanceof CommandError && e.code !== "INTERNAL";
      add(
        "records",
        false,
        known
          ? `The workspace's records of this revision could not be read: ${e.message}`
          : "The workspace's records of this revision could not be read.",
      );
    }
    // Every media file, re-hashed: a file replaced in the object store is found here.
    const { project } = store.revisionCanonical(done.projectId, done.revision);
    let replaced = 0;
    let missing = 0;
    for (const m of manifest.media) {
      const asset = project.assets.find(
        (a) => m.assetIds.includes(a.id) && a.hash === m.sha256,
      );
      if (!asset) {
        missing += 1;
        continue;
      }
      try {
        const file = await store.readyObjectFile(done.projectId, asset);
        if ((await sha256OfFile(file)).sha256 !== m.sha256) replaced += 1;
      } catch {
        missing += 1;
      }
    }
    add(
      "mediaFiles",
      replaced === 0 && missing === 0,
      replaced === 0 && missing === 0
        ? `Each of the ${manifest.media.length} media files still has the hash the manifest states.`
        : `${replaced} media file(s) no longer have the hash the manifest states, and ${missing} are missing.`,
    );
  }
  return { ok: checks.every((c) => c.ok), checks };
}
