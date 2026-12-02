// M12 / W15, YU-013: Director runs and likeness consent, durable in the
// workspace database. Every mutation is one transaction: runs advance by
// compare-and-swap on their version and keep an append-only attempt log;
// consents are immutable, revoked or revalidated by append-only rows, and an
// identity encoding is valid only while its consent is (derived, never a
// stored flag), so a revocation invalidates its encodings atomically. A
// workspace execution epoch, minted fresh by a restore or import, voids
// earlier approvals and requires restored consents to be revalidated.
// Replayed requests return their original result. The Director feature flag
// stays off for the UI.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ProjectStore, RequestReceipt } from "../store.ts";
import { CommandError } from "../command/errors.ts";
import { parseStory } from "../story.ts";
import { timelineHash } from "../timeline-hash.ts";
import {
  isSectionKind,
  stageOutput,
  type SectionContext,
  type SectionKind,
  type StageOutput,
} from "./outputs.ts";
import {
  ConsentRecordSchema,
  IdentityEncodingSchema,
  assertConsentForEncoding,
  type ConsentPurpose,
  type ConsentRecord,
  type IdentityEncoding,
} from "../identity.ts";
import {
  builtinManifest,
  stageRequiresApproval,
  type PipelineManifest,
} from "./manifest.ts";
import {
  StageReceiptSchema,
  applyApproval,
  enforceStagePrerequisites,
  nextStage,
  type DirectorRun,
  type StageReceipt,
  type StageStatus,
} from "./stages.ts";

export async function loadManifestFromAssets(
  name: string,
): Promise<PipelineManifest> {
  return builtinManifest(name);
}

/** A run as stored, with its compare-and-swap version. */
export type VersionedRun = DirectorRun & { version: number };

export const epochOf = (db: DatabaseSync) =>
  (
    db
      .prepare("SELECT value FROM director_epoch WHERE singleton = 1")
      .get() as { value: number }
  ).value;

/**
 * Mints a fresh execution epoch (YU-013). Called after a restore or import,
 * before anything runs: approvals recorded under an earlier epoch no longer
 * count, and consents granted under one must be revalidated before use.
 */
export function bumpDirectorEpoch(db: DatabaseSync): number {
  db.prepare(
    "UPDATE director_epoch SET value = value + 1 WHERE singleton = 1",
  ).run();
  return epochOf(db);
}

// A replayable mutation: a retry under the same request id returns the
// stored result; the same id with a different request is refused.
export function once<T>(
  db: DatabaseSync,
  receipt: RequestReceipt | undefined,
  compute: () => T,
): T {
  if (!receipt) return compute();
  const prior = db
    .prepare(
      "SELECT digest, result, epoch FROM director_requests WHERE principal_id = ? AND request_id = ?",
    )
    .get(receipt.principalId, receipt.requestId) as
    { digest: string; result: string; epoch: number } | undefined;
  if (prior) {
    if (prior.digest !== receipt.digest)
      throw new CommandError(
        "IDEMPOTENCY_MISMATCH",
        "Request ID was already used for a different request.",
      );
    // A result from before a restore describes a state that no longer
    // holds (its approvals are void): never replayed.
    if (prior.epoch !== epochOf(db))
      throw new CommandError(
        "REVISION_CONFLICT",
        "This request was made before the workspace was restored; reload and send it again with a new request id.",
      );
    return JSON.parse(prior.result) as T;
  }
  const result = compute();
  db.prepare(
    "INSERT INTO director_requests(principal_id, request_id, digest, result, epoch, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    receipt.principalId,
    receipt.requestId,
    receipt.digest,
    JSON.stringify(result),
    epochOf(db),
    Date.now(),
  );
  return result;
}

type ConsentRow = {
  id: string;
  character_id: string;
  purpose: string;
  version: string;
  granted_at: number;
  expires_at: number;
  grantor_principal_id: string;
  epoch: number;
  revoked_at: number | null;
};

function consentRow(db: DatabaseSync, id: string): ConsentRow | undefined {
  return db
    .prepare(
      "SELECT c.*, r.revoked_at FROM likeness_consents c LEFT JOIN consent_revocations r ON r.consent_id = c.id WHERE c.id = ?",
    )
    .get(id) as ConsentRow | undefined;
}

const consentRecord = (row: ConsentRow): ConsentRecord =>
  ConsentRecordSchema.parse({
    format: "yamakan.likeness-consent",
    formatVersion: 1,
    id: row.id,
    characterId: row.character_id,
    purpose: row.purpose,
    version: row.version,
    grantedAtMs: row.granted_at,
    expiresAtMs: row.expires_at,
    revokedAtMs: row.revoked_at,
    grantorPrincipalId: row.grantor_principal_id,
  });

// Whether a consent granted under an earlier epoch was revalidated in this one.
function revalidated(db: DatabaseSync, row: ConsentRow, epoch: number) {
  return (
    row.epoch === epoch ||
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM consent_revalidations WHERE consent_id = ? AND epoch = ?",
        )
        .get(row.id, epoch),
    )
  );
}

/** Whether a consent was granted, or revalidated, in the current epoch. */
export function consentInCurrentEpoch(db: DatabaseSync, consentId: string) {
  const row = consentRow(db, consentId);
  return Boolean(row && revalidated(db, row, epochOf(db)));
}

/**
 * Inside a caller's transaction: a consent that exists, matches its
 * character and purpose, is unrevoked and unexpired, and belongs to (or was
 * revalidated in) the current epoch (YU-031 reference packs). The consent
 * ledger is separate from project revisions, so undo or restore never
 * brings back a revoked consent.
 */
export function assertConsentUsable(
  db: DatabaseSync,
  consentId: string,
  opts: { characterId: string; purpose: ConsentPurpose; nowMs: number },
): ConsentRecord {
  const row = consentRow(db, consentId);
  if (!row)
    throw new CommandError("VALIDATION", "Likeness consent was not found.");
  const record = assertConsentForEncoding(consentRecord(row), opts);
  if (!revalidated(db, row, epochOf(db)))
    throw new CommandError(
      "VALIDATION",
      "Likeness consent must be revalidated after a restore or import.",
    );
  return record;
}

function assertCovers(
  db: DatabaseSync,
  coveredId: string,
  characterId: string,
) {
  const covered = consentRow(db, coveredId);
  if (
    !covered ||
    covered.purpose !== "likeness-generate" ||
    covered.character_id !== characterId ||
    covered.revoked_at !== null ||
    !revalidated(db, covered, epochOf(db))
  )
    throw new CommandError(
      "VALIDATION",
      "Consent to send must cover an unrevoked consent to generate for the same character, revalidated after any restore.",
    );
}

// What a consent to send covers, from a table a restored backup brought: one row, or none.
function coverOf(db: DatabaseSync, consentId: string) {
  const rows = db
    .prepare(
      "SELECT covers_consent_id AS covered FROM send_consent_covers WHERE consent_id = ?",
    )
    .all(consentId) as { covered: string }[];
  return rows.length === 1 ? rows[0].covered : null;
}

export type ListedConsent = ConsentRecord & {
  // Granted or revalidated in this epoch: one from before a restore needs revalidating.
  current: boolean;
  // For consent to send: the consent to generate it covers, or null if it covers none.
  coversConsentId: string | null;
};

/** Every likeness consent in the workspace, oldest first, for a person to see. */
export async function listConsents(
  store: ProjectStore,
): Promise<ListedConsent[]> {
  return store.read((db) => {
    const epoch = epochOf(db);
    const rows = db
      .prepare(
        "SELECT c.*, r.revoked_at FROM likeness_consents c LEFT JOIN consent_revocations r ON r.consent_id = c.id ORDER BY c.granted_at, c.id",
      )
      .all() as ConsentRow[];
    return rows.map((row) => ({
      ...consentRecord(row),
      current: revalidated(db, row, epoch),
      coversConsentId:
        row.purpose === "likeness-send" ? coverOf(db, row.id) : null,
    }));
  });
}

export async function grantConsent(
  store: ProjectStore,
  input: {
    characterId: string;
    purpose: ConsentPurpose;
    version: string;
    ttlMs: number;
    principalId: string;
    nowMs?: number;
    // For consent to send only: the person's consent to generate it covers.
    coversConsentId?: string;
  },
  receipt?: RequestReceipt,
): Promise<ConsentRecord & { coversConsentId?: string }> {
  const now = input.nowMs ?? Date.now();
  if (input.ttlMs < 60_000 || input.ttlMs > 366 * 24 * 60 * 60 * 1000)
    throw new CommandError("VALIDATION", "Consent TTL out of range.");
  const sending = input.purpose === "likeness-send";
  if (sending !== (input.coversConsentId !== undefined))
    throw new CommandError(
      "VALIDATION",
      sending
        ? "Consent to send must name the person's consent to generate that it covers."
        : "Only consent to send covers another consent.",
    );
  const record = ConsentRecordSchema.parse({
    format: "yamakan.likeness-consent",
    formatVersion: 1,
    id: randomUUID(),
    characterId: input.characterId,
    purpose: input.purpose,
    version: input.version,
    grantedAtMs: now,
    expiresAtMs: now + input.ttlMs,
    revokedAtMs: null,
    grantorPrincipalId: input.principalId,
  });
  return store.transaction((db) =>
    once(db, receipt, () => {
      if (input.coversConsentId !== undefined) {
        // Who it is about is that record, so it must be the same character's consent to
        // generate, unrevoked and of this epoch. It may have expired: it still says who,
        // and an image once linked to it needs it covered to be sent.
        assertCovers(db, input.coversConsentId, input.characterId);
      }
      db.prepare(
        "INSERT INTO likeness_consents(id, character_id, purpose, version, granted_at, expires_at, grantor_principal_id, epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        record.id,
        record.characterId,
        record.purpose,
        record.version,
        record.grantedAtMs,
        record.expiresAtMs,
        record.grantorPrincipalId,
        epochOf(db),
      );
      if (input.coversConsentId === undefined) return record;
      db.prepare(
        "INSERT INTO send_consent_covers(consent_id, covers_consent_id) VALUES (?, ?)",
      ).run(record.id, input.coversConsentId);
      return { ...record, coversConsentId: input.coversConsentId };
    }),
  );
}

/**
 * Revokes a consent, once and for good (an append-only row); its encodings
 * are invalid from the same commit, since validity is derived from it.
 */
export async function revokeConsentRecord(
  store: ProjectStore,
  consentId: string,
  nowMs = Date.now(),
  principalId = "local-client",
  receipt?: RequestReceipt,
): Promise<{ consent: ConsentRecord; encodings: IdentityEncoding[] }> {
  return store.transaction((db) =>
    once(db, receipt, () => {
      const row = consentRow(db, consentId);
      if (!row) throw new CommandError("NOT_FOUND", "Consent not found.");
      if (row.revoked_at !== null)
        throw new CommandError("VALIDATION", "Consent is already revoked.");
      db.prepare(
        "INSERT INTO consent_revocations(consent_id, revoked_at, principal_id) VALUES (?, ?, ?)",
      ).run(consentId, nowMs, principalId);
      return {
        consent: consentRecord({ ...row, revoked_at: nowMs }),
        encodings: encodingsOf(db, consentId, nowMs),
      };
    }),
  );
}

/** Revalidates a consent granted before the current epoch (after restore). */
export async function revalidateConsent(
  store: ProjectStore,
  consentId: string,
  principalId: string,
  nowMs = Date.now(),
): Promise<ConsentRecord & { coversConsentId?: string }> {
  return store.transaction((db) => {
    const row = consentRow(db, consentId);
    if (!row) throw new CommandError("NOT_FOUND", "Consent not found.");
    if (row.revoked_at !== null)
      throw new CommandError(
        "VALIDATION",
        "A revoked consent cannot be revalidated.",
      );
    // A restored consent to send is checked again for whom it covers, which that consent
    // must itself have been revalidated to show, and the answer names it.
    let coversConsentId: string | undefined;
    if (row.purpose === "likeness-send") {
      const covered = coverOf(db, consentId);
      if (covered === null)
        throw new CommandError(
          "VALIDATION",
          "This consent to send does not say whose consent to generate it covers.",
        );
      assertCovers(db, covered, row.character_id);
      coversConsentId = covered;
    }
    db.prepare(
      "INSERT INTO consent_revalidations(consent_id, epoch, revalidated_at, principal_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    ).run(consentId, epochOf(db), nowMs, principalId);
    const record = consentRecord(row);
    return coversConsentId === undefined
      ? record
      : { ...record, coversConsentId };
  });
}

type EncodingRow = {
  id: string;
  character_id: string;
  consent_id: string;
  provider: string;
  method: string;
  payload_hash: string;
  revoked_at: number | null;
  expires_at: number;
  // 1 when the consent belongs to this epoch or was revalidated in it.
  current: number;
};

function encodingFrom(row: EncodingRow, nowMs: number): IdentityEncoding {
  return IdentityEncodingSchema.parse({
    format: "yamakan.identity-encoding",
    formatVersion: 1,
    id: row.id,
    characterId: row.character_id,
    provider: row.provider,
    method: row.method,
    payloadHash: row.payload_hash,
    consentId: row.consent_id,
    metadata: {},
    // Derived: a revoked or expired consent invalidates its encodings.
    // (and so does one awaiting revalidation after a restore or import).
    invalidated:
      row.revoked_at !== null || nowMs >= row.expires_at || row.current !== 1,
  });
}

function encodingsOf(
  db: DatabaseSync,
  consentId: string | null,
  nowMs: number,
) {
  const rows = db
    .prepare(
      `SELECT e.*, r.revoked_at, c.expires_at, (c.epoch = d.value OR EXISTS (SELECT 1 FROM consent_revalidations v WHERE v.consent_id = c.id AND v.epoch = d.value)) AS current FROM identity_encodings e JOIN likeness_consents c ON c.id = e.consent_id JOIN director_epoch d ON d.singleton = 1 LEFT JOIN consent_revocations r ON r.consent_id = e.consent_id${consentId ? " WHERE e.consent_id = ?" : ""} ORDER BY e.created_at, e.id`,
    )
    .all(...(consentId ? [consentId] : [])) as EncodingRow[];
  return rows.map((r) => encodingFrom(r, nowMs));
}

export async function listEncodings(
  store: ProjectStore,
  nowMs = Date.now(),
): Promise<IdentityEncoding[]> {
  return store.read((db) => encodingsOf(db, null, nowMs));
}

export async function recordEncoding(
  store: ProjectStore,
  input: {
    characterId: string;
    purpose: ConsentPurpose;
    consentId: string;
    provider: string;
    method: string;
    payloadHash: string;
    nowMs?: number;
  },
  receipt?: RequestReceipt,
): Promise<IdentityEncoding> {
  const now = input.nowMs ?? Date.now();
  return store.transaction((db) =>
    once(db, receipt, () => {
      // Checked in the same transaction as the insert: a revocation either
      // came first (refused here) or invalidates this encoding after.
      const row = consentRow(db, input.consentId);
      const consent = assertConsentForEncoding(
        row ? consentRecord(row) : null,
        { characterId: input.characterId, purpose: input.purpose, nowMs: now },
      );
      if (row && !revalidated(db, row, epochOf(db)))
        throw new CommandError(
          "VALIDATION",
          "This consent predates a restore and must be revalidated before use.",
        );
      const encoding = IdentityEncodingSchema.parse({
        format: "yamakan.identity-encoding",
        formatVersion: 1,
        id: randomUUID(),
        characterId: input.characterId,
        provider: input.provider,
        method: input.method,
        payloadHash: input.payloadHash,
        consentId: consent.id,
        metadata: {},
        invalidated: false,
      });
      db.prepare(
        "INSERT INTO identity_encodings(id, character_id, consent_id, provider, method, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        encoding.id,
        encoding.characterId,
        encoding.consentId,
        encoding.provider,
        encoding.method,
        encoding.payloadHash,
        now,
      );
      return encoding;
    }),
  );
}

type AttemptRow = {
  seq: number;
  stage: string;
  kind: "advance" | "approve";
  status: StageStatus;
  output_hash: string | null;
  approval_expires_at: number | null;
  epoch: number;
};

// A run's receipts derive from its ordered attempts. A new advance makes
// downstream work stale; approval renewal alone preserves that work. This
// adapts Kinewright's exact-base principle to the existing SQLite audit
// (SS-003 evidence), without a second store or persisted validity flag.
/**
 * What a production run's section stages are bound to (MPR-301), read from the project's head in
 * the caller's transaction: the head parsed once, its one story, its captions and its ready media.
 * A story that cannot be read is left out, so the plan reads as having none.
 */
export function sectionContext(
  db: DatabaseSync,
  store: ProjectStore,
  projectId: string,
): SectionContext {
  const head = db
    .prepare("SELECT revision FROM projects WHERE project_id = ?")
    .get(projectId) as { revision: number } | undefined;
  if (!head) throw new CommandError("NOT_FOUND", "Project not found.");
  const { project } = store.revisionCanonical(projectId, head.revision);
  const stories: SectionContext["stories"] = [];
  for (const ref of project.documents)
    if (ref.kind === "story")
      try {
        stories.push({
          documentId: ref.id,
          story: parseStory(
            JSON.parse(store.documentBytes(ref).toString("utf8")),
          ),
        });
      } catch {
        // Unreadable: not the plan's story.
      }
  const readyHashes = new Set(
    (
      db
        .prepare(
          "SELECT digest FROM asset_objects WHERE project_id = ? AND state = 'ready'",
        )
        .all(projectId) as { digest: string }[]
    ).map((r) => r.digest),
  );
  return {
    projectId,
    project,
    stories,
    captions: project.documents.filter((d) => d.kind === "captions"),
    readyHashes,
  };
}

// The output kinds a pipeline's stages name; none for a pipeline that is not built in.
function outputKindsOf(pipelineName: string): string[] {
  try {
    return builtinManifest(pipelineName).stages.flatMap((s) =>
      s.output_kind ? [s.output_kind] : [],
    );
  } catch {
    return [];
  }
}

// A stage's output kind, or undefined: a stage without one is bound to a stored media object.
function outputKindOf(pipelineName: string, stage: string) {
  try {
    return builtinManifest(pipelineName).stages.find((s) => s.name === stage)
      ?.output_kind;
  } catch {
    return undefined;
  }
}

/** Why a stage's earlier approval no longer counts (MPR-302). */
export type DroppedApprovalReason =
  "restored" | "upstreamChanged" | "outputChanged";
/** An approval a stage had that its receipt no longer carries, and why. */
export type DroppedApproval = {
  reason: DroppedApprovalReason;
  approvedOutputHash: string | null;
  expiresAtMs: number | null;
};
/** The head a read's section stages use, and each section's output, computed at most once. */
export type SharedSections = {
  context: SectionContext | null;
  outputs: Map<SectionKind, StageOutput>;
};
const newSections = (): SharedSections => ({
  context: null,
  outputs: new Map(),
});
function sectionOf(
  db: DatabaseSync,
  store: ProjectStore,
  projectId: string,
  sections: SharedSections,
  kind: SectionKind,
): StageOutput {
  let out = sections.outputs.get(kind);
  if (!out) {
    sections.context ??= sectionContext(db, store, projectId);
    out = stageOutput(kind, sections.context);
    sections.outputs.set(kind, out);
  }
  return out;
}

/** A run, and for each stage whose earlier approval was dropped, that approval and why. */
export type RunView = {
  run: VersionedRun;
  approvals: Record<string, DroppedApproval>;
};

type RunRow = {
  id: string;
  project_id: string;
  pipeline_name: string;
  version: number;
};

function runFrom(
  db: DatabaseSync,
  row: RunRow,
  store: ProjectStore,
): VersionedRun {
  return runViewFrom(db, row, store).run;
}

function runViewFrom(
  db: DatabaseSync,
  row: RunRow,
  store: ProjectStore,
  // The head read for the sections and each section's output, shared with a caller that reads
  // them too, so each is computed once per read.
  sections: SharedSections = newSections(),
): RunView {
  const currentHash = (kind: SectionKind) => {
    const out = sectionOf(db, store, row.project_id, sections, kind);
    return out.ready ? out.outputHash : null;
  };
  const epoch = epochOf(db);
  const attempts = db
    .prepare(
      "SELECT seq, stage, kind, status, output_hash, approval_expires_at, epoch FROM director_attempts WHERE run_id = ? ORDER BY seq",
    )
    .all(row.id) as AttemptRow[];
  const latest = new Map<string, AttemptRow>();
  const invalidated = new Set<string>();
  // The latest approval of each stage since its own last advance, and the approvals an upstream
  // advance dropped: read from the same walk, for what a view says about them.
  const approvedSince = new Map<string, AttemptRow>();
  const upstreamDropped = new Map<string, AttemptRow>();
  let order: string[] = [];
  try {
    order = builtinManifest(row.pipeline_name).stages.map((s) => s.name);
  } catch (error) {
    // Legacy snapshots can name unavailable pipelines. Keep them readable;
    // their dependencies are unknown and execution still refuses them.
    if (!(error instanceof CommandError) || error.code !== "NOT_FOUND")
      throw error;
  }
  for (const a of attempts) {
    if (a.kind === "advance" && a.epoch !== 0) {
      // Epoch zero is the legacy import's unordered receipt snapshot,
      // not an execution history. Its rows seed the baseline unchanged.
      const index = order.indexOf(a.stage);
      if (index >= 0)
        for (const downstream of order.slice(index + 1))
          if (latest.has(downstream)) {
            invalidated.add(downstream);
            const approval = approvedSince.get(downstream);
            if (approval) upstreamDropped.set(downstream, approval);
          }
    }
    // Pre-fix histories may contain an approval of an already stale
    // output. Only a fresh advance can establish downstream work again.
    if (a.kind === "approve" && invalidated.has(a.stage)) continue;
    if (a.kind === "advance") {
      approvedSince.delete(a.stage);
      upstreamDropped.delete(a.stage);
    } else approvedSince.set(a.stage, a);
    latest.set(a.stage, a);
    invalidated.delete(a.stage);
  }
  const approvals: Record<string, DroppedApproval> = {};
  const drop = (
    stage: string,
    reason: DroppedApprovalReason,
    a: AttemptRow,
  ) => {
    approvals[stage] = {
      reason,
      approvedOutputHash: a.output_hash,
      expiresAtMs: a.approval_expires_at,
    };
  };
  const held = db.prepare(
    "SELECT 1 FROM asset_objects WHERE project_id = ? AND digest = ? AND state = 'ready'",
  );
  const receipts: StageReceipt[] = [...latest.values()].map((a) => {
    // An approval from before a restore is said as restored first (MPR-302), whatever else has
    // changed since; the receipt's status is derived as before.
    const fromBeforeRestore = a.kind === "approve" && a.epoch !== epoch;
    if (fromBeforeRestore) drop(a.stage, "restored", a);
    if (invalidated.has(a.stage)) {
      const approval = upstreamDropped.get(a.stage);
      if (approval && !fromBeforeRestore)
        drop(a.stage, "upstreamChanged", approval);
      return StageReceiptSchema.parse({
        format: "yamakan.stage-receipt",
        formatVersion: 1,
        projectId: row.project_id,
        pipelineName: row.pipeline_name,
        stage: a.stage,
        status: "pending",
        outputHash: null,
        humanApproved: false,
        approvalExpiresAtMs: null,
        approvedOutputHash: null,
      });
    }
    // An output that is no longer what it was bound to completes nothing: for a section stage,
    // the project's section now differs from it (MPR-301); for a record stage, it is kept as it
    // was recorded; otherwise, it is no longer a ready object of the project (lost, quarantined by
    // a restore, or never stored).
    const kind = outputKindOf(row.pipeline_name, a.stage);
    const gone = !a.output_hash
      ? false
      : kind === undefined
        ? !held.get(row.project_id, a.output_hash)
        : isSectionKind(kind)
          ? currentHash(kind) !== a.output_hash
          : false;
    if (gone) {
      const approval = approvedSince.get(a.stage);
      if (approval && !fromBeforeRestore)
        drop(a.stage, "outputChanged", approval);
      return StageReceiptSchema.parse({
        format: "yamakan.stage-receipt",
        formatVersion: 1,
        projectId: row.project_id,
        pipelineName: row.pipeline_name,
        stage: a.stage,
        status: "failed",
        outputHash: a.output_hash,
        humanApproved: false,
        approvalExpiresAtMs: null,
        approvedOutputHash: null,
      });
    }
    const approved = a.kind === "approve" && a.epoch === epoch;
    return StageReceiptSchema.parse({
      format: "yamakan.stage-receipt",
      formatVersion: 1,
      projectId: row.project_id,
      pipelineName: row.pipeline_name,
      stage: a.stage,
      // An approval from before a restore no longer completes its stage.
      status: a.kind === "approve" && !approved ? "awaiting_human" : a.status,
      outputHash: a.output_hash,
      humanApproved: approved,
      approvalExpiresAtMs: approved ? a.approval_expires_at : null,
      approvedOutputHash: approved ? a.output_hash : null,
    });
  });
  return {
    run: {
      format: "yamakan.director-run",
      formatVersion: 1,
      id: row.id,
      projectId: row.project_id,
      pipelineName: row.pipeline_name,
      receipts,
      version: row.version,
    },
    approvals,
  };
}

function runRow(db: DatabaseSync, runId: string) {
  const row = db
    .prepare(
      "SELECT id, project_id, pipeline_name, version FROM director_runs WHERE id = ?",
    )
    .get(runId) as RunRow | undefined;
  if (!row) throw new CommandError("NOT_FOUND", "Director run not found.");
  return row;
}

function assertVersion(
  row: { version: number },
  expectedVersion: number | undefined,
) {
  if (expectedVersion !== undefined && expectedVersion !== row.version)
    throw new CommandError(
      "REVISION_CONFLICT",
      "The Director run changed; reload it before acting.",
    );
}

function appendAttempt(
  db: DatabaseSync,
  run: { id: string; version: number },
  attempt: {
    stage: string;
    kind: "advance" | "approve";
    status: StageStatus;
    outputHash: string | null;
    approvalExpiresAt: number | null;
    principalId: string;
    now: number;
  },
) {
  const seq = run.version;
  db.prepare(
    "INSERT INTO director_attempts(run_id, seq, stage, kind, status, output_hash, approval_expires_at, epoch, principal_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    run.id,
    seq,
    attempt.stage,
    attempt.kind,
    attempt.status,
    attempt.outputHash,
    attempt.approvalExpiresAt,
    epochOf(db),
    attempt.principalId,
    attempt.now,
  );
  // The version moves only if nobody moved it meanwhile.
  const moved = db
    .prepare(
      "UPDATE director_runs SET version = version + 1 WHERE id = ? AND version = ?",
    )
    .run(run.id, run.version);
  if (moved.changes !== 1)
    throw new CommandError(
      "REVISION_CONFLICT",
      "The Director run changed; reload it before acting.",
    );
}

// An output a stage names must be a managed object of the run's project:
// hashes are verified against what the workspace actually holds.
function assertManagedOutput(
  db: DatabaseSync,
  projectId: string,
  outputHash: string,
) {
  const held = db
    .prepare(
      "SELECT 1 FROM asset_objects WHERE project_id = ? AND digest = ? AND state = 'ready'",
    )
    .get(projectId, outputHash);
  if (!held)
    throw new CommandError(
      "VALIDATION",
      "The stage output is not a stored object of this project.",
    );
}

/**
 * Whether an output may be bound to a stage: a stored media object (no output kind, as before),
 * the section of the project as it is now, or a record the command computed (recordHash). A
 * stage that is awaiting a person or complete must name its output.
 */
function checkStageOutput(
  db: DatabaseSync,
  store: ProjectStore,
  run: { project_id: string; pipeline_name: string },
  stage: string,
  status: StageStatus,
  outputHash: string | null,
  recordHash: string | undefined,
  recordCut?: string,
) {
  const kind = outputKindOf(run.pipeline_name, stage);
  if (kind === undefined) {
    if (outputHash) assertManagedOutput(db, run.project_id, outputHash);
    return;
  }
  const notCurrent = () =>
    new CommandError(
      "VALIDATION",
      "The stage output is not the current content of the project.",
    );
  if (!outputHash) {
    if (status === "awaiting_human" || status === "completed")
      throw notCurrent();
    return;
  }
  if (isSectionKind(kind)) {
    const out = stageOutput(kind, sectionContext(db, store, run.project_id));
    if (!out.ready || out.outputHash !== outputHash) throw notCurrent();
    return;
  }
  // A record: only the hash the command computed for this stage is accepted.
  if (!recordHash || recordHash !== outputHash) throw notCurrent();
  // An export's cut, again, in this transaction: an edit since the command read the head makes it
  // an earlier cut's.
  if (kind === "exportManifest") {
    const head = timelineHash(
      sectionContext(db, store, run.project_id).project,
    );
    if (!recordCut || recordCut !== head) throw notCurrent();
  }
}

export async function startDirectorRun(
  store: ProjectStore,
  input: { projectId: string; pipelineName: string; principalId?: string },
  receipt?: RequestReceipt,
): Promise<VersionedRun> {
  const manifest = await loadManifestFromAssets(input.pipelineName);
  // The run belongs to an existing project.
  await store.load(input.projectId);
  return store.transaction((db) =>
    once(db, receipt, () => {
      const id = randomUUID();
      db.prepare(
        "INSERT INTO director_runs(id, project_id, pipeline_name, version, created_at, created_by) VALUES (?, ?, ?, 1, ?, ?)",
      ).run(
        id,
        input.projectId,
        manifest.name,
        Date.now(),
        input.principalId ?? "local-client",
      );
      return runFrom(db, runRow(db, id), store);
    }),
  );
}

export async function loadRun(
  store: ProjectStore,
  runId: string,
): Promise<VersionedRun> {
  return store.read((db) => runFrom(db, runRow(db, runId), store));
}

/**
 * A run and the approvals its stages had and no longer carry, from one read (MPR-302). With
 * `sections`, also the head its section stages read (parsed once) and each section's output
 * (computed once), shared with the run's own checks.
 */
export async function loadRunView(
  store: ProjectStore,
  runId: string,
  options: { sections?: boolean } = {},
): Promise<
  RunView & {
    sections: SectionContext | null;
    outputs: Map<SectionKind, StageOutput>;
  }
> {
  return store.read((db) => {
    const row = runRow(db, runId);
    const shared = newSections();
    const view = runViewFrom(db, row, store, shared);
    // Only a pipeline with section stages reads the head for them.
    if (options.sections)
      for (const kind of outputKindsOf(row.pipeline_name))
        if (isSectionKind(kind))
          sectionOf(db, store, row.project_id, shared, kind);
    return { ...view, sections: shared.context, outputs: shared.outputs };
  });
}

/** The newest run of a pipeline in a project, or null when it has none; NOT_FOUND for no project. */
export async function latestRunId(
  store: ProjectStore,
  projectId: string,
  pipelineName: string,
): Promise<string | null> {
  return store.read((db) => {
    if (
      !db.prepare("SELECT 1 FROM projects WHERE project_id = ?").get(projectId)
    )
      throw new CommandError("NOT_FOUND", "Project not found.");
    return (
      (
        db
          .prepare(
            "SELECT id FROM director_runs WHERE project_id = ? AND pipeline_name = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(projectId, pipelineName) as { id: string } | undefined
      )?.id ?? null
    );
  });
}

export async function advanceStage(
  store: ProjectStore,
  input: {
    runId: string;
    stage: string;
    status: StageStatus;
    outputHash: string | null;
    // For a record stage (MPR-301): the hash the command computed; the advance is refused unless
    // the output is exactly it.
    recordHash?: string;
    // For an export record: the timeline hash of the cut the export was made from, which must still
    // be the head's when the advance commits.
    recordCut?: string;
    expectedVersion?: number;
    principalId?: string;
    nowMs?: number;
  },
  receipt?: RequestReceipt,
): Promise<VersionedRun> {
  const now = input.nowMs ?? Date.now();
  const pipeline = store.read((db) => runRow(db, input.runId).pipeline_name);
  const manifest = await loadManifestFromAssets(pipeline);
  return store.transaction((db) =>
    once(db, receipt, () => {
      const row = runRow(db, input.runId);
      assertVersion(row, input.expectedVersion);
      const run = runFrom(db, row, store);
      const existing = run.receipts.find((r) => r.stage === input.stage);
      if (
        existing?.humanApproved &&
        existing.outputHash &&
        existing.outputHash === input.outputHash
      )
        throw new CommandError(
          "VALIDATION",
          "Cannot rewrite a stage that already has a valid human approval for this output.",
        );
      if (
        stageRequiresApproval(manifest, input.stage) &&
        input.status === "completed"
      )
        throw new CommandError(
          "VALIDATION",
          "Approval-required stages complete only through yamakan.director.approve.",
        );
      enforceStagePrerequisites(manifest, run, input.stage, input.status, now);
      checkStageOutput(
        db,
        store,
        row,
        input.stage,
        input.status,
        input.outputHash,
        input.recordHash,
        input.recordCut,
      );
      appendAttempt(db, row, {
        stage: input.stage,
        kind: "advance",
        status: input.status,
        outputHash: input.outputHash,
        approvalExpiresAt: null,
        principalId: input.principalId ?? "local-client",
        now,
      });
      return runFrom(db, runRow(db, input.runId), store);
    }),
  );
}

export async function approveStage(
  store: ProjectStore,
  input: {
    runId: string;
    stage: string;
    outputHash: string;
    ttlMs: number;
    expectedVersion?: number;
    principalId?: string;
    nowMs?: number;
  },
  receipt?: RequestReceipt,
): Promise<VersionedRun> {
  const now = input.nowMs ?? Date.now();
  return store.transaction((db) =>
    once(db, receipt, () => {
      const row = runRow(db, input.runId);
      assertVersion(row, input.expectedVersion);
      const run = runFrom(db, row, store);
      const current = run.receipts.find((r) => r.stage === input.stage);
      if (!current)
        throw new CommandError("NOT_FOUND", "Stage receipt not found.");
      // Approval completes a stage too: predecessors may have failed or
      // their approvals expired since this output was submitted for review.
      // Recheck under the same transaction as the approval and its receipt.
      enforceStagePrerequisites(
        builtinManifest(row.pipeline_name),
        run,
        input.stage,
        "completed",
        now,
      );
      // Validates the hash binding and expiry (core/director/stages.ts).
      const approved = applyApproval(current, {
        outputHash: input.outputHash,
        nowMs: now,
        expiresAtMs: now + input.ttlMs,
      });
      // A section approved is the section as it is now; a record is approved as recorded.
      const kind = outputKindOf(row.pipeline_name, input.stage);
      if (kind === undefined || isSectionKind(kind))
        checkStageOutput(
          db,
          store,
          row,
          input.stage,
          "completed",
          input.outputHash,
          undefined,
        );
      appendAttempt(db, row, {
        stage: input.stage,
        kind: "approve",
        status: approved.status,
        outputHash: input.outputHash,
        approvalExpiresAt: approved.approvalExpiresAtMs,
        principalId: input.principalId ?? "browser-ui",
        now,
      });
      return runFrom(db, runRow(db, input.runId), store);
    }),
  );
}

export async function directorNext(
  store: ProjectStore,
  runId: string,
  nowMs = Date.now(),
): Promise<ReturnType<typeof nextStage>> {
  const run = await loadRun(store, runId);
  const manifest = await loadManifestFromAssets(run.pipelineName);
  return nextStage(manifest, run, nowMs);
}
