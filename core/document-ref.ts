// Pure constants and schemas for creative document references (YU-010):
// imported by core/canonical.ts, which the browser bundle includes, so no
// Node APIs and no document validators here (those are core/documents.ts).
import { z } from "zod";
import { Id } from "./project.ts";

// Route-specific ceilings for one whole document (docs/OPERATIONAL_CONTRACTS.md,
// "Creative documents"). They apply to the raw bytes received and to the
// canonical bytes stored; the general 2 MiB command and snapshot caps are
// unchanged.
export const DOCUMENT_LIMITS = Object.freeze({
  documentBytes: 8 * 1024 * 1024,
  depth: 64,
  nodes: 10_000,
  documentsPerProject: 32,
  // Staged uploads (YU-010b): sealed bytes wait in the workspace database
  // for one commit. Reservations are taken before any byte is read.
  activeUploadsPerPrincipal: 2,
  reservedUploadBytes: 24 * 1024 * 1024,
  // One Studio layer bitmap (PNG) uploaded into the project object store.
  bitmapBytes: 64 * 1024 * 1024,
  // All Studio bitmaps of one project, and how many; unreferenced ones are
  // collected after the garbage-collection grace period.
  projectBitmapBytes: 2 * 1024 * 1024 * 1024,
  projectBitmaps: 10_000,
  // Across all projects: Studio bitmaps, and distinct stored document bytes
  // (every retained revision keeps the documents it names).
  workspaceBitmapBytes: 8 * 1024 * 1024 * 1024,
  workspaceDocumentBytes: 4 * 1024 * 1024 * 1024,
  // Bitmap uploads one principal may have in progress at once.
  activeBitmapUploadsPerPrincipal: 2,
  // Cinema 3D models (.glb, core/cinema/glb.ts): one model, a project's and the workspace's
  // models, and uploads in progress. A model is checked whole, so it is held in memory while
  // it is checked; at most two per principal.
  modelBytes: 64 * 1024 * 1024,
  projectModelBytes: 2 * 1024 * 1024 * 1024,
  projectModels: 1_000,
  workspaceModelBytes: 8 * 1024 * 1024 * 1024,
  activeModelUploadsPerPrincipal: 2,
  // And across the workspace, since each is held in memory while it is checked: all agents
  // share two, and no more than four are checked at once.
  activeModelUploadsForAgents: 2,
  activeModelUploads: 4,
  // No principal holds more than one document's worth, and agents share
  // one more document's worth between them, so agents can never lock out
  // the person at the keyboard or the local CLI and SDK.
  reservedBytesPerPrincipal: 8 * 1024 * 1024,
  reservedBytesForAgents: 8 * 1024 * 1024,
  uploadTtlMs: 15 * 60 * 1000,
});

// YU-031 adds story documents and reference packs.
export const DocumentKind = z.enum([
  "studio",
  "cinemaScene",
  "story",
  "referencePack",
  // YU-024: caption tracks (timed text).
  "captions",
  // YU-023: 3D color LUTs.
  "lut",
  // The prompt library's presets kept with the project (one document per project).
  "promptPresets",
  // MPR-101: how a take was made, held by its take's hash. Never a project document.
  "takeRecord",
  // MPR-107: a take replacement as it was applied, held for its story. Never a project document.
  "takeReplacement",
  // A set of timeline edits filed for a person to apply (MPR-303).
  "editProposal",
]);
// Kinds that only the service writes, beside something else: no project document, and not saved
// by themselves.
export const SERVICE_KINDS: readonly string[] = Object.freeze([
  "takeRecord",
  "takeReplacement",
]);
export type DocumentKind = z.infer<typeof DocumentKind>;

// The schema version each kind is written with today.
export const DOCUMENT_SCHEMA_VERSIONS: Readonly<Record<DocumentKind, number>> =
  Object.freeze({
    studio: 1,
    cinemaScene: 1,
    story: 2,
    referencePack: 1,
    captions: 1,
    lut: 1,
    promptPresets: 1,
    takeRecord: 1,
    takeReplacement: 1,
    editProposal: 1,
  });

// The versions of each kind this build reads (a stored document is never rewritten).
export const DOCUMENT_READ_VERSIONS: Readonly<
  Record<DocumentKind, readonly number[]>
> = Object.freeze({
  studio: [1],
  cinemaScene: [1],
  story: [1, 2],
  referencePack: [1],
  captions: [1],
  lut: [1],
  promptPresets: [1],
  takeRecord: [1],
  takeReplacement: [1],
  editProposal: [1],
});

export const DocumentRefSchema = z
  .object({
    id: Id,
    kind: DocumentKind.refine(
      (kind) => !SERVICE_KINDS.includes(kind),
      "A take's record or replacement note is not a project document.",
    ),
    schemaVersion: z.number().int().min(1).max(1000),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type DocumentRef = z.infer<typeof DocumentRefSchema>;
