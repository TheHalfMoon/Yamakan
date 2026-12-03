import { z } from "zod";
import { catalogOfferFor } from "../engines/catalog.ts";
import { licenceTerms } from "../engines/licence.ts";
import { fileURLToPath } from "node:url";
import { loadNotices, readNotice, type NoticeIndex } from "../notices.ts";
import {
  OTIO_LIMITS,
  fromOtio,
  otioLossReport,
  toOtio,
} from "../interchange/otio.ts";
import { ProjectSchema, Id, isSupportedRate } from "../project.ts";
import { BatchSchema } from "../timeline/operations.ts";
import {
  EDIT_PROPOSAL_LIMITS,
  ProposalOperationsSchema,
  describeBatch,
  type EditProposal,
} from "../proposals.ts";
import { timelineHash } from "../timeline-hash.ts";
import {
  AnimationPathSchema,
  ClipAnimationSchema,
} from "../timeline/animation-schema.ts";
import { Ticks, framesToTicks } from "../time.ts";
import {
  TRANSITION_LIMITS,
  TransitionAudio,
  previousClip,
} from "../transitions.ts";
import { SNAPSHOT_FORMAT, actingPrincipal } from "../store.ts";
import { EVENT_LIMITS } from "../event-limits.ts";
import type { ProjectStore, RequestReceipt } from "../store.ts";
import { canonicalJson, sha256Hex } from "../hash/canonical.ts";
import {
  BATCH_LIMITS,
  ExportVariant,
  JOB_WAIT,
  type JobSupervisor,
} from "../jobs.ts";
import { CommandError } from "./errors.ts";
import { checkHandoff, HandoffSchema, readHandoff } from "../handoff.ts";
import { readProgress } from "../progress.ts";
import {
  CREATIVE_DOCUMENTS_ENABLED,
  DOCUMENT_READ_VERSIONS,
  DOCUMENT_SCHEMA_VERSIONS,
  DocumentKind,
  creativeDocumentsEnabled,
  DOCUMENTS_OFF,
} from "../documents.ts";

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
import { RESOURCE_POLICY } from "./policy.ts";
import {
  BackupId,
  backupWorkspace,
  backupWorkspaceIdempotent,
  defaultRecoveryHome,
  listBackups,
  restoreFromHome,
  restoreFromHomeIdempotent,
} from "../recovery.ts";
import {
  Scene3DSchema,
  cinemaCapability,
  parseScene3D,
  saveScene3D,
} from "../scene3d.ts";
import {
  BlenderRenderSettingsSchema,
  blenderSceneFromCinema,
  plateFromTrack,
} from "../blender/scene.ts";
import { BLENDER_PIN, blenderRuntime } from "../blender/runtime.ts";
import { TrackLensSchema } from "../blender/track.ts";
import {
  listCinemaScenes,
  loadCinemaScene,
  persistCinemaScene,
} from "../cinema-store.ts";
import {
  inventoryCinemaSidecars,
  migrateCinemaSidecar,
} from "../documents-legacy.ts";
import { directorCapability } from "../director-flags.ts";
import { previewParity } from "../render/parity.ts";
import { buildProxy, cancelProxy, proxyStatus } from "../media/proxies.ts";
import {
  GUIDE_PATHS,
  ShotIntentSchema,
  compileControls,
  serverRecipeCapability,
} from "../cinema/control-compiler.ts";
import { SCENE_CUT_LIMITS, detectSceneCuts } from "../media/repair.ts";
import { assertLanguage, assertTranscribable } from "../audio/transcription.ts";
import { discoverEngineCapabilities } from "../engines/manifests.ts";
import {
  PINNED_COMFY_RECIPES,
  type ComfyRecipe,
  comfyGeneration,
  comfyRecipeHash,
  createComfyEngine,
  probeComfy,
} from "../engines/comfyui.ts";
import {
  buildCapabilityReport,
  projectGenerationOptions,
  type LocalDiscovery,
} from "../engines/capability-report.ts";
import { MODEL_CATALOG } from "../engines/catalog.ts";
import { ENGINE_ENABLED } from "../engines/contract.ts";
import {
  createGenerationService,
  noRemoteUse,
  outcomeOf,
  type GenerationRecipe,
  type GenerationRecord,
} from "../engines/generation.ts";
import {
  createKaggleEngine,
  kaggleCli,
  SCRIPT_BYTES,
  kaggleNetwork,
  kaggleRecipeFacts,
  kaggleRecipes,
  kaggleTimeout,
  ledgerOptions,
  notebookUrl,
  kaggleLicence,
  type KaggleTestOffer,
  offeredKaggleRecipes,
} from "../engines/kaggle.ts";
import { ENGINE_V2_LIMITS } from "../engines/contract-v2.ts";
import {
  StudioDocumentSchema,
  createEmptyStudioDocument,
  saveStudioDocument,
  studioCapability,
} from "../studio.ts";
import { ConsentPurposeSchema } from "../identity.ts";
import {
  CAPTION_LIMITS,
  CaptionDocumentSchema,
  CaptionFormat,
  assertBurnInGlyphs,
  exportCaptions,
  importedCueId,
  storedCaptions,
  parseCaptions,
  splitCue,
  type CaptionDocument,
} from "../captions.ts";
import { ClipEffectsSchema } from "../effects/registry.ts";
import {
  CONTINUITY_STAGES,
  assertMayKeepWithoutConsent,
  assertMayMarkFictional,
  everLinkedByConsent,
  resolveContinuity,
  verifySelectedContinuity,
  verifyStoryContinuity,
} from "../continuity.ts";
import {
  ContinuityRefSchema,
  ReferencePackSchema,
  STORY_LIMITS,
  StoredStorySchema,
  parseStory,
  upgradeStory,
  type StoredStory,
  type StoryDocument,
  assembleOperations,
  assertOnFrames,
  linksConsent,
  marksFictional,
  verifyReferencePack,
  verifyStory,
} from "../story.ts";
import {
  DeclaredSchema,
  TAKE_RECORD_LIMITS,
  buildDeclaredRecord,
  buildRenderRecord,
  recordHashOf,
  type TakeRecord,
  type RecipeFacts,
} from "../take-record.ts";
import {
  TAKE_LIMITS,
  TakeProposalInputSchema,
  appendGeneratedTake,
  generatedRecord,
  generationBase,
  revisionDraft,
  type Offer,
  assertGenerationTarget,
  assertTakeMedia,
  compareTakes,
  listTakes,
  proposeReplace,
  replaceOperations,
  shotWithTake,
  shownTake,
} from "../takes.ts";
import { SHOT_HISTORY_LIMITS, shotHistory } from "../shot-history.ts";
import {
  GATE_LIMITS,
  GATE_ROUTES,
  GateKind,
  GatePurpose,
  GateRoute,
  approveGate,
  consumeGates,
  gateState,
  listGateApprovals,
  requireCounted,
  requireGate,
  revokeGate,
  type GateAsk,
} from "../gates.ts";
import {
  fromEditView,
  parseCanonical,
  type CanonicalProject,
} from "../canonical.ts";
import {
  RelinkProposalSchema,
  proposeRelink,
  relinkOperations,
} from "../relink.ts";
import {
  LUT_LIMITS,
  LutError,
  parseCube,
  type LutDocument,
} from "../effects/color.ts";
import type { DocumentRef } from "../document-ref.ts";
import { randomUUID } from "node:crypto";
import {
  advanceStage,
  approveStage,
  directorNext,
  grantConsent,
  latestRunId,
  listConsents,
  loadRun,
  loadRunView,
  recordEncoding,
  revalidateConsent,
  revokeConsentRecord,
  sectionContext,
  startDirectorRun,
} from "../director/runtime.ts";
import {
  STAGE_OUTPUT_PROBLEMS,
  isSectionKind,
  recordOutput,
  sectionBody,
  stageOutput as sectionOutput,
  stageOutputHash,
  type StageOutput,
} from "../director/outputs.ts";
import { builtinManifest } from "../director/manifest.ts";
import { stageContract, type StageContract } from "../director/contract.ts";
import { importLegacyDirector } from "../director-legacy.ts";
import {
  FLOW_ENABLED,
  flowSnapshot,
  type FlowReading,
} from "../flow/snapshot.ts";
import { nextStage } from "../director/stages.ts";
import {
  QualityComparisonSchema,
  qualityLabCapability,
  summarizeBlindedComparison,
} from "../quality/lab.ts";
import {
  RouterExplainRequestSchema,
  explainRoutes,
} from "../router/explain.ts";
import {
  PROMPT_CATEGORIES,
  PromptFillSchema,
  PromptSearchSchema,
  YOUMIND_TAXONOMY_SOURCE,
  fillPrompt,
  promptTemplate,
  searchPrompts,
} from "../prompts/library.ts";
import { PromptPresetsDocumentSchema } from "../prompts/presets.ts";
import {
  exportProvenanceReport,
  readExportManifest,
  verifyExport,
} from "../export-provenance.ts";
import {
  RenderShotInputSchema,
  renderStoryShot,
} from "../director/cinema-pipeline.ts";
// MPR-301: the production pipeline registers itself as a built-in manifest.
import "../director/production-pipeline.ts";
import {
  evaluateReviewIndependenceV1,
  type ReviewLineageV1,
} from "../agents/lineage.ts";

export const RESOURCE_POLICY_HASH = sha256Hex(canonicalJson(RESOURCE_POLICY));

export const API_VERSION = 1;

export const Scopes = [
  "project:read",
  "project:write",
  "project:recover",
  "render:execute",
  "job:read",
  "job:control",
  "agent:create",
  "agent:revoke",
  "director:approve",
  "consent:grant",
  "consent:revoke",
] as const;
export type Scope = (typeof Scopes)[number];

export const HumanOnlyScopes = [
  "agent:create",
  "agent:revoke",
  "director:approve",
  "consent:grant",
  "consent:revoke",
] as const satisfies readonly Scope[];
export type HumanOnlyScope = (typeof HumanOnlyScopes)[number];

const humanOnly = new Set<Scope>(HumanOnlyScopes);

export function assertAgentScopeCeiling(scopes: ReadonlySet<Scope>) {
  for (const scope of scopes)
    if (humanOnly.has(scope))
      throw new CommandError(
        "VALIDATION",
        `Scope ${scope} is reserved for the browser session.`,
      );
}

export function browserScopes(): ReadonlySet<Scope> {
  return new Set(Scopes);
}

export function cliScopes(): ReadonlySet<Scope> {
  return new Set(Scopes.filter((s) => !humanOnly.has(s))) as ReadonlySet<Scope>;
}

// Principals are derived from the authenticated transport, never from the request.
export type Principal = {
  id: "browser-ui" | "local-client" | `agent:${string}`;
  scopes: ReadonlySet<Scope>;
  // An agent token made to only propose changes (MPR-303); none, or direct, acts directly.
  mode?: "direct" | "proposeOnly";
};

// This checkout's notices, read once, for a caller that gives none.
let checkoutIndex: Promise<NoticeIndex> | undefined;
const checkoutNotices = () =>
  (checkoutIndex ??= loadNotices(
    fileURLToPath(new URL("../..", import.meta.url)),
  ));

export type CommandContext = {
  store: ProjectStore;
  queue: JobSupervisor;
  principal: Principal;
  requestId?: string;
  // Aborted when the client that asked has gone (MPR-502): a held wait stops for it.
  signal?: AbortSignal;
  // Where backups and restored roots go: chosen by the service, never by a
  // request (default: a "-recovery" folder beside the workspace).
  recoveryHome?: string;
  // Where pinned local models live, chosen by the service (unset: none).
  modelRoot?: string;
  // A person-started ComfyUI the service was told to look at (unset: none).
  comfyUrl?: string;
  // The person's Kaggle CLI and username, for runs they start (unset: none).
  kaggle?: {
    cli: string;
    username: string;
    // Tests only: recipes to treat as offered, and their licences. The service never sets it.
    tests?: KaggleTestOffer;
  };
  // The notices and source offer, read at the service's start (MPR-209); unset: this checkout's.
  notices?: NoticeIndex;
  // Tests only: the recipes a shot's controls are lowered to, since this build pins none.
  cinemaRecipes?: readonly ComfyRecipe[];
  // Tests only: a generation service, since this build can build none.
  generation?: {
    service: ReturnType<typeof createGenerationService>;
    recipes: readonly GenerationRecipe[];
  };
};
type RunContext = CommandContext & { receipt?: RequestReceipt };

type Definition<S extends z.ZodType, R> = {
  scope: Scope;
  mutation: boolean;
  humanOnly?: boolean;
  // A mutation that keeps no receipt says so. It refuses a request ID, because
  // a caller who sends one believes a retry is protected. The text says why.
  refusesRequestId?: string;
  // It removes, stops or overwrites something that nothing here keeps a way back to. A change
  // made as a revision is not that: the one before it stays.
  destructive?: true;
  summary: string;
  input: S;
  run: (ctx: RunContext, input: z.output<S>) => Promise<R> | R;
};
const define = <S extends z.ZodType, R>(d: Definition<S, R>) => d;

// The service behind the generation commands. One is built for a store only when
// this build has a qualified recipe and a person named a ComfyUI to use. Pinning a
// recipe is not enough to make this run: nothing here calls the adapter's setup
// check yet, so it would refuse until something does.
type Generation = {
  service: ReturnType<typeof createGenerationService>;
  recipes: readonly GenerationRecipe[];
};
const generations = new WeakMap<ProjectStore, Generation>();
// What each route can do here (MPR-202). What was set up says which routes are, and changes no
// cell.
const capabilityReport = (
  ctx: CommandContext,
  discovery: readonly LocalDiscovery[],
) =>
  buildCapabilityReport({
    catalog: MODEL_CATALOG,
    discovery,
    kaggleConfigured: ctx.kaggle !== undefined,
    comfyConfigured: ctx.comfyUrl !== undefined,
    localConfigured: ENGINE_ENABLED && ctx.modelRoot !== undefined,
  });
// MPR-301: the route plan a production run's model_selection stage records: for each shot of the
// approved shot list, the routes the router says could make it (text to video and image to video
// at the project's size and the shot's length) and the reason each other route cannot. It records
// what is available; it chooses nothing and starts nothing.
async function routePlanOutput(
  ctx: CommandContext,
  projectId: string,
): Promise<StageOutput> {
  const section = ctx.store.read((db) =>
    sectionContext(db, ctx.store, projectId),
  );
  const shots = sectionBody("shotList", section);
  // Without a ready shot list there is no plan: its own problems say why.
  if ("problems" in shots) return sectionOutput("shotList", section);
  const { report } = await discoveredCapabilities(ctx);
  const { width, height, fps } = section.project.output;
  const body = shots.body as {
    shots: { id: string; durationTicks: number }[];
  };
  const reduce = (operation: string, durationTicks: number) => {
    // A shot longer than any route accepts is recorded as such, not thrown.
    if (durationTicks > ENGINE_V2_LIMITS.durationTicks)
      return {
        eligible: [],
        rejected: [{ routeId: "*", reasonCode: "OUTPUT_UNSUPPORTED" }],
      };
    const answer = explainRoutes(
      {
        operation,
        output: {
          width,
          height,
          durationTicks,
          fps: { num: fps.num, den: fps.den },
          audio: false,
        },
      },
      report,
    );
    return {
      eligible: answer.eligible.map((e) => ({
        routeId: e.routeId,
        recipeId: e.recipeId,
      })),
      rejected: answer.rejected.map((r) => ({
        routeId: r.routeId,
        reasonCode: r.reasonCode,
      })),
    };
  };
  return recordOutput(
    "routePlan",
    projectId,
    {
      shotListHash: stageOutputHash("shotList", projectId, shots.body),
      shots: body.shots.map((shot) => ({
        id: shot.id,
        textToVideo: reduce("textToVideo", shot.durationTicks),
        imageToVideo: reduce("imageToVideo", shot.durationTicks),
      })),
    },
    "SCENE_WITHOUT_SHOTS",
  );
}

// MPR-301: the export a production run's export stage is bound to: the provenance manifest (by its
// own hash) of a completed export of this project whose revision's timeline is the head's, so the
// export is of the cut as it is now (the cut the sound stage approved, while that holds). With a
// hash, only that manifest is considered.
async function exportManifestOutput(
  ctx: CommandContext,
  projectId: string,
  wanted: string | null,
): Promise<StageOutput & { cut?: string }> {
  const head = timelineHash(fromEditView(await ctx.store.load(projectId)));
  const jobs = ctx.store.read(
    (db) =>
      db
        .prepare(
          "SELECT job_id FROM jobs WHERE project_id = ? AND kind = 'export' AND state = 'succeeded' ORDER BY rowid DESC LIMIT 50",
        )
        .all(projectId) as { job_id: string }[],
  );
  for (const { job_id } of jobs) {
    let manifest;
    try {
      manifest = (await readExportManifest(ctx.store, job_id)).manifest;
    } catch {
      continue;
    }
    if (wanted !== null && manifest.manifestHash !== wanted) continue;
    if (manifest.project.id !== projectId) continue;
    const cut = timelineHash(
      ctx.store.revisionCanonical(projectId, manifest.project.revision).project,
    );
    if (cut === head)
      return { ready: true, outputHash: manifest.manifestHash, cut };
  }
  return {
    ready: false,
    problems: [
      {
        code: "EXPORT_MANIFEST_MISSING",
        message: STAGE_OUTPUT_PROBLEMS.EXPORT_MANIFEST_MISSING,
      },
    ],
  };
}

// What engines.capabilities answers: this host's discovery, as a status (presence, size and links,
// never every weight's content: an engine start verifies that), and the report built from it.
const discoveredCapabilities = async (ctx: CommandContext) => {
  const operations = (
    await discoverEngineCapabilities({
      modelRoot: ctx.modelRoot ?? null,
      verifyHashes: false,
    })
  ).map((d) => ({
    operation: d.operation,
    available: d.capability.available,
    verified: d.verified,
    reason: d.capability.reason ?? null,
    message: d.message,
    version: d.version ?? null,
    expiresAt: d.expiresAt ?? null,
  }));
  return { operations, report: capabilityReport(ctx, operations) };
};
const kaggleGenerations = new WeakMap<ProjectStore, Generation>();
// What a person approves for the Kaggle route (MPR-204), under the network settings as they are.
const kaggleAsk = (kind: "egress" | "spend", account: string): GateAsk => ({
  kind,
  route: "kaggle",
  host: GATE_ROUTES.kaggle.host,
  account,
  purpose: "generation",
  network: kaggleNetwork(process.env),
});
const NO_ENGINE = "No local engine is configured for this service.";
const comfyRecipes = (): GenerationRecipe[] =>
  PINNED_COMFY_RECIPES.filter(
    (r): r is typeof r & { operation: GenerationRecipe["operation"] } =>
      r.operation === "textToVideo" || r.operation === "imageToVideo",
  ).map((r) => ({
    id: r.id,
    hash: comfyRecipeHash(r),
    operation: r.operation,
    modelManifestHash: r.modelManifestHash,
  }));
function generationOf(ctx: CommandContext): Generation {
  if (ctx.generation) return ctx.generation;
  if (ctx.kaggle) {
    let held = kaggleGenerations.get(ctx.store);
    if (!held) {
      const { store } = ctx;
      const { username } = ctx.kaggle;
      const ledger = ctx.queue.generationLedger();
      held = {
        service: createGenerationService({
          adapter: createKaggleEngine({
            cli: kaggleCli(ctx.kaggle.cli, {
              mayConnect: () =>
                void requireGate(store, kaggleAsk("egress", username)),
            }),
            username,
            mayPush: (generationId) =>
              requireCounted(
                store,
                [kaggleAsk("egress", username), kaggleAsk("spend", username)],
                generationId,
              ),
            ...ledgerOptions(ledger),
            ...ctx.kaggle.tests,
          }),
          store,
          resourcePolicyHash: RESOURCE_POLICY_HASH,
          ledger,
          permit: ({ generationId, recipeId }) =>
            void consumeGates(
              store,
              [
                // At most the whole script; what a run really sends is MPR-203's to count.
                { ask: kaggleAsk("egress", username), units: SCRIPT_BYTES },
                {
                  ask: kaggleAsk("spend", username),
                  units: kaggleTimeout(recipeId),
                },
              ],
              generationId,
            ),
        }),
        recipes: kaggleRecipes(ctx.kaggle.tests),
      };
      kaggleGenerations.set(ctx.store, held);
    }
    return held;
  }
  const { available, reason } = comfyGeneration();
  if (!available || !ctx.comfyUrl)
    throw new CommandError("CAPABILITY_UNAVAILABLE", reason ?? NO_ENGINE);
  let held = generations.get(ctx.store);
  if (!held) {
    held = {
      service: createGenerationService({
        adapter: createComfyEngine({ baseUrl: ctx.comfyUrl }),
        store: ctx.store,
        resourcePolicyHash: RESOURCE_POLICY_HASH,
        // A ComfyUI on this computer: no approval is asked for it.
        permit: noRemoteUse,
      }),
      recipes: comfyRecipes(),
    };
    generations.set(ctx.store, held);
  }
  return held;
}

// The same models, and why there are none, read without an engine or the Kaggle CLI (MPR-103).
function offerOf(ctx: CommandContext): Offer {
  const bare = (recipes: readonly GenerationRecipe[]): Offer => ({
    reason: null,
    recipes: recipes.map((r) => ({ ...r, makes: null })),
  });
  if (ctx.generation) return bare(ctx.generation.recipes);
  if (ctx.kaggle) {
    const made = new Map(offeredKaggleRecipes().map((r) => [r.id, r]));
    return {
      reason: null,
      recipes: kaggleRecipes().map((r) => ({
        ...r,
        makes: made.get(r.id) ?? null,
      })),
    };
  }
  const { available, reason } = comfyGeneration();
  return available && ctx.comfyUrl
    ? bare(comfyRecipes())
    : { reason: reason ?? NO_ENGINE, recipes: [] };
}

const NO_REPLAY =
  "This operation cannot replay a request ID. Send it without one.";
const RETRY_WITH_KEY =
  "This operation cannot replay a request ID. Send it without one: at the same project revision, the same idempotencyKey returns the same export.";

// YU-021: the clip a transition into this one comes from.
function outgoingClip(project: CanonicalProject, clipId: string) {
  const clip = project.clips.find((c) => c.id === clipId);
  if (!clip) throw new CommandError("NOT_FOUND", "Clip not found.");
  const before = previousClip(project.clips, clip);
  if (!before)
    throw new CommandError(
      "VALIDATION",
      "A transition needs its clip to start where the previous clip on its track ends.",
    );
  return before.id;
}

// YU-032: a story and the head it is read with, from one revision.
async function readStory(
  store: ProjectStore,
  a: { projectId: string; documentId: string },
) {
  const head = await store.load(a.projectId);
  const { ref, bytes } = store.getDocument(a.projectId, a.documentId);
  if (ref.kind !== "story")
    throw new CommandError("VALIDATION", "This document is not a story.");
  if ((await store.load(a.projectId)).revision !== head.revision)
    throw new CommandError(
      "REVISION_CONFLICT",
      "The project changed while it was read; try again.",
    );
  return {
    story: parseStory(JSON.parse(bytes.toString("utf8"))),
    ref,
    canonical: fromEditView(head),
  };
}

// What a take's record is made from (MPR-101).
const RecordRequestSchema = z
  .object({
    takeId: Id,
    from: z.union([
      z.object({ generationId: Id }).strict(),
      z.object({ jobId: Id }).strict(),
      z.object({ declared: DeclaredSchema }).strict(),
    ]),
  })
  .strict();

// A run's row, wherever this service keeps it: the job table outlives the service and its
// engine settings, and a run on this machine is kept in memory.
const generationRow = (ctx: CommandContext, id: string) =>
  ctx.generation?.service.row(id) ??
  ctx.queue.generationLedger().read(id) ??
  generations.get(ctx.store)?.service.row(id) ??
  null;

// What this build knows of a run's recipe; one it does not know is a local engine's.
const generationFacts = (row: GenerationRecord): RecipeFacts =>
  kaggleRecipeFacts(row.recipe) ?? {
    route: "comfyui",
    model: null,
    fps: null,
    steps: null,
  };

type WrittenRecord = {
  takeId: string;
  recordHash: string;
  record: TakeRecord;
};

// What a retry of a save replays: the story that the request committed, under its own
// version, and the records it named. Nothing is built again, since what a record is built
// from may be gone or changed by now. The commit still checks the whole request.
// What a proposal would do, or null where its operations no longer apply (MPR-303).
function describable(canonical: CanonicalProject, proposal: EditProposal) {
  try {
    return describeBatch(canonical, proposal.operations);
  } catch {
    return null;
  }
}
function committedStory(
  store: ProjectStore,
  receipt: RequestReceipt | undefined,
  a: {
    projectId: string;
    documentId: string;
    records?: z.infer<typeof RecordRequestSchema>[];
  },
) {
  const ref =
    receipt && store.committedDocument(receipt, a.projectId, a.documentId);
  if (ref === undefined) return null;
  if (ref?.kind !== "story")
    throw new CommandError(
      "IDEMPOTENCY_MISMATCH",
      "Request ID was already used for a different request.",
    );
  const bytes = store.documentBytes(ref);
  const story = parseStory(JSON.parse(bytes.toString("utf8")));
  const hashOf = new Map(
    story.scenes.flatMap((sc) =>
      sc.shots.flatMap((shot) =>
        shot.takes.map((t) => [t.id, t.recordHash] as const),
      ),
    ),
  );
  return {
    story,
    bytes,
    schemaVersion: ref.schemaVersion,
    attachments: [] as TakeRecord[],
    records: (a.records ?? []).flatMap(({ takeId }) => {
      const recordHash = hashOf.get(takeId);
      return recordHash === undefined ? [] : [{ takeId, recordHash }];
    }),
    written: [] as WrittenRecord[],
  };
}

// The story with the records it asks for named on their takes, each built from what the
// service holds.
async function withRecords(
  ctx: CommandContext,
  a: {
    projectId: string;
    story: StoredStory;
    records?: z.infer<typeof RecordRequestSchema>[];
  },
): Promise<{ story: StoryDocument; written: WrittenRecord[] }> {
  const story = upgradeStory(a.story);
  if (!a.records?.length) return { story, written: [] };
  const takes = new Map(
    story.scenes.flatMap((sc) =>
      sc.shots.flatMap((shot) => shot.takes.map((t) => [t.id, t] as const)),
    ),
  );
  const assets = (await ctx.store.load(a.projectId)).assets;
  const written = a.records.map(({ takeId, from }) => {
    const take = takes.get(takeId);
    if (!take)
      throw new CommandError(
        "VALIDATION",
        "A record is for a take of this story.",
      );
    let record: TakeRecord;
    if ("generationId" in from) {
      const row = generationRow(ctx, from.generationId);
      if (!row || row.projectId !== a.projectId)
        throw new CommandError("NOT_FOUND", "Generation not found.");
      if (!row.imported)
        throw new CommandError(
          "VALIDATION",
          "This generation is not imported.",
        );
      if (row.imported.assetId !== take.assetId)
        throw new CommandError(
          "VALIDATION",
          "This generation did not make the take's media.",
        );
      const made = generatedRecord(ctx.store, row, generationFacts(row));
      // Nothing here could say it, and a record is kept as it is written: the take can be saved
      // without one.
      if (made.notice !== null)
        throw new CommandError(
          "RECOVERY_REQUIRED",
          `${made.notice} Nothing was saved; the take can be saved without a record.`,
        );
      record = made.record;
    } else {
      const asset = assets.find((x) => x.id === take.assetId);
      if (!asset)
        throw new CommandError(
          "VALIDATION",
          "The take's media is not in this project.",
        );
      if ("jobId" in from) {
        const render = ctx.queue.blenderRender(a.projectId, from.jobId);
        if (render.assetId !== asset.id)
          throw new CommandError(
            "VALIDATION",
            "This render did not make the take's media.",
          );
        record = buildRenderRecord(render, asset.hash);
      } else
        record = buildDeclaredRecord(
          from.declared,
          asset.hash,
          take.lineage?.inputs ?? [],
        );
    }
    return { takeId, recordHash: recordHashOf(record), record };
  });
  if (new Set(written.map((w) => w.takeId)).size !== written.length)
    throw new CommandError("VALIDATION", "A take has one record.");
  const hashOf = new Map(written.map((w) => [w.takeId, w.recordHash]));
  return {
    story: {
      ...story,
      scenes: story.scenes.map((sc) => ({
        ...sc,
        shots: sc.shots.map((shot) => ({
          ...shot,
          takes: shot.takes.map((t) => {
            const recordHash = hashOf.get(t.id);
            if (recordHash === undefined) return t;
            if (t.recordHash !== undefined && t.recordHash !== recordHash)
              throw new CommandError(
                "VALIDATION",
                "A take keeps its generation record.",
              );
            return { ...t, recordHash };
          }),
        })),
      })),
    },
    written,
  };
}

async function builtStory(
  ctx: CommandContext,
  a: Parameters<typeof withRecords>[1],
) {
  const { story, written } = await withRecords(ctx, a);
  return {
    story,
    written,
    bytes: Buffer.from(JSON.stringify(story), "utf8"),
    schemaVersion: DOCUMENT_SCHEMA_VERSIONS.story,
    attachments: written.map((w) => w.record),
    records: written.map(({ takeId, recordHash }) => ({ takeId, recordHash })),
  };
}

// Inside the commit: a take with a record keeps it and its media, and a record new to a
// take is one this save wrote for it. Here and not in verifyStory, which other commands
// run over stories that are not being saved.
function assertRecordsKept(
  story: StoryDocument,
  savedAs: number,
  before: unknown,
  written: readonly WrittenRecord[],
) {
  const stored = before === null ? null : StoredStorySchema.parse(before);
  if (stored?.formatVersion === 2 && savedAs === 1)
    throw new CommandError(
      "VALIDATION",
      "This story was saved in a newer format; read it again before saving.",
    );
  const takesOf = (s: StoryDocument) =>
    s.scenes.flatMap((sc) => sc.shots.flatMap((shot) => shot.takes));
  const was = new Map(
    stored ? takesOf(upgradeStory(stored)).map((t) => [t.id, t]) : [],
  );
  const wrote = new Map(written.map((w) => [w.takeId, w.recordHash]));
  for (const take of takesOf(story)) {
    const old = was.get(take.id);
    if (
      old?.recordHash !== undefined &&
      (take.recordHash !== old.recordHash || take.assetId !== old.assetId)
    )
      throw new CommandError(
        "VALIDATION",
        "A take keeps its generation record.",
      );
    if (
      take.recordHash !== undefined &&
      old?.recordHash === undefined &&
      wrote.get(take.id) !== take.recordHash
    )
      throw new CommandError(
        "VALIDATION",
        "A take's generation record is written by the service.",
      );
  }
}

const home = (ctx: CommandContext) =>
  ctx.recoveryHome ?? defaultRecoveryHome(ctx.store.root);

const revisionFingerprint = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();

// Every parameter is a strict, bounded schema. No command accepts executable
// text, filtergraphs, shell arguments or host filesystem paths.
export const commands = {
  "yamakan.project.create": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Create an empty project (30 fps, or a qualified frame rate: 24000/1001).",
    input: z
      .object({
        name: z.string().min(1).max(120),
        // YU-019: the project frame rate; absent means 30 fps.
        frameRate: z
          .object({
            num: z.number().int().positive(),
            den: z.number().int().positive(),
          })
          .strict()
          .refine(isSupportedRate, "Unsupported project frame rate.")
          .optional(),
      })
      .strict(),
    run: ({ store, receipt }, a) => store.create(a.name, receipt, a.frameRate),
  }),
  "yamakan.project.open": define({
    scope: "project:read",
    mutation: false,
    summary: "Read the current head of a project.",
    input: z.object({ projectId: Id }).strict(),
    run: ({ store }, a) => store.load(a.projectId),
  }),
  "yamakan.project.list": define({
    scope: "project:read",
    mutation: false,
    summary: "List projects in the workspace.",
    input: z.object({}).strict(),
    run: ({ store }) => store.list(),
  }),
  "yamakan.project.export": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Export the current revision as canonical project JSON (no host paths or credentials).",
    input: z.object({ projectId: Id }).strict(),
    run: ({ store }, a) => store.exportProject(a.projectId),
  }),
  "yamakan.project.otioLosses": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report, before any conversion, what an OTIO export of the current revision would not carry, and the media it refers to by content hash.",
    input: z.object({ projectId: Id }).strict(),
    run: async ({ store }, a) =>
      otioLossReport(parseCanonical(await store.exportProject(a.projectId))),
  }),
  "yamakan.project.exportOtio": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Export the current revision as OTIO JSON at the flick rate, with the same loss report. It holds no media and no host paths.",
    input: z.object({ projectId: Id }).strict(),
    run: async ({ store }, a) => {
      const project = parseCanonical(await store.exportProject(a.projectId));
      return { timeline: toOtio(project), report: otioLossReport(project) };
    },
  }),
  "yamakan.project.proposeOtio": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read OTIO JSON into a proposal against this project's media, changing nothing. Media matches by Yamakan asset id or content hash; addresses in the file are never opened, and what the file holds that the proposal leaves out is counted.",
    input: z
      .object({ projectId: Id, text: z.string().max(OTIO_LIMITS.maxBytes) })
      .strict(),
    run: async ({ store }, a) => {
      const { assets } = await store.exportProject(a.projectId);
      return fromOtio(
        a.text,
        assets.map((x) => ({ id: x.id, hash: x.hash })),
      );
    },
  }),
  "yamakan.document.list": define({
    scope: "project:read",
    mutation: false,
    summary:
      "List the creative document references (id, kind, schema version, content hash) of the current revision.",
    input: z.object({ projectId: Id }).strict(),
    run: ({ store }, a) => store.listDocuments(a.projectId),
  }),
  "yamakan.document.capability": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report whether this service accepts creative document writes (AG-DOCS), and whether an operator turned them off.",
    input: z.object({}).strict(),
    run: () => ({
      available: creativeDocumentsEnabled(),
      turnedOff: CREATIVE_DOCUMENTS_ENABLED && !creativeDocumentsEnabled(),
      // The version of each kind this service writes, and those it reads.
      kinds: Object.fromEntries(
        DocumentKind.options.map((kind) => [
          kind,
          {
            written: DOCUMENT_SCHEMA_VERSIONS[kind],
            read: [...DOCUMENT_READ_VERSIONS[kind]],
          },
        ]),
      ) as Record<DocumentKind, { written: number; read: number[] }>,
    }),
  }),
  "yamakan.document.commit": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Commit a creative document as a new revision from a sealed staged upload (POST /api/v1/projects/{id}/documents/stage), or revert it to a version this project held. Compare-and-swap on expectedRevision and expectedContentHash (null for a new document).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        kind: DocumentKind,
        schemaVersion: z.number().int().min(1).max(1000),
        expectedContentHash: Sha256Hex.nullable(),
        source: z.union([
          z.object({ stagedUploadId: Id, contentHash: Sha256Hex }).strict(),
          z.object({ contentHash: Sha256Hex }).strict(),
        ]),
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      if (a.kind === "takeRecord")
        throw new CommandError(
          "VALIDATION",
          "A take record is saved with its take.",
        );
      if (a.kind === "takeReplacement")
        throw new CommandError(
          "VALIDATION",
          "A take replacement is noted as it is applied.",
        );
      // Stories and packs are checked against the project and the consent
      // ledger on every commit, so they are written only by their commands.
      if (a.kind === "story" || a.kind === "referencePack")
        throw new CommandError(
          "VALIDATION",
          "Stories and reference packs are saved with yamakan.story.save and yamakan.pack.save.",
        );
      // Proposals are filed, applied and discarded with their own commands (MPR-303).
      if (a.kind === "editProposal")
        throw new CommandError(
          "VALIDATION",
          "Proposals are filed with yamakan.proposal.create.",
        );
      // Caption tracks too: their commands check burn-in glyphs (YU-024).
      if (a.kind === "captions")
        throw new CommandError(
          "VALIDATION",
          "Caption tracks are saved with the yamakan.captions commands.",
        );
      // Prompt presets are checked against the library, one document per project.
      if (a.kind === "promptPresets")
        throw new CommandError(
          "VALIDATION",
          "Prompt presets are saved with yamakan.prompt.savePresets.",
        );
      // LUTs come only from a parsed .cube file (YU-023).
      if (a.kind === "lut")
        throw new CommandError(
          "VALIDATION",
          "LUTs are imported with yamakan.lut.import.",
        );
      const project = await store.commitDocument(
        { ...a, principalId: principal.id },
        receipt,
      );
      // What this revision references, determined by the request itself
      // (also on a replay after later commits).
      return {
        project,
        document: {
          id: a.documentId,
          kind: a.kind,
          schemaVersion: a.schemaVersion,
          contentHash: a.source.contentHash,
        },
      };
    },
  }),
  "yamakan.document.get": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read one creative document of the current revision with its verified content.",
    input: z.object({ projectId: Id, documentId: Id }).strict(),
    run: ({ store }, a) => {
      const { ref, bytes } = store.getDocument(a.projectId, a.documentId);
      return { ...ref, content: JSON.parse(bytes.toString("utf8")) };
    },
  }),
  "yamakan.story.save": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Save a story document (scenes, shots and takes with stable ids and timings in ticks; shots pin reference pack versions) as a new revision, always in the newest story format. Compare-and-swap on expectedRevision and expectedContentHash (null for a new story). With records, the service also writes the record of how each named take was made (from an imported generation, a finished Blender render, or declared from a receipt) and the take names it by hash.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        expectedContentHash: Sha256Hex.nullable(),
        story: StoredStorySchema,
        records: z
          .array(RecordRequestSchema)
          .max(TAKE_RECORD_LIMITS.recordsPerSave)
          .optional(),
      })
      .strict(),
    run: async (ctx, a) => {
      const { store, principal, receipt } = ctx;
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      const { story, written, bytes, schemaVersion, attachments, records } =
        committedStory(store, receipt, a) ?? (await builtStory(ctx, a));
      const project = await store.commitDocument(
        {
          projectId: a.projectId,
          expectedRevision: a.expectedRevision,
          documentId: a.documentId,
          kind: "story",
          schemaVersion,
          expectedContentHash: a.expectedContentHash,
          source: { bytes },
          principalId: principal.id,
          attachments,
          verify: (c) => {
            assertRecordsKept(
              story,
              a.story.formatVersion,
              // Another kind of document is refused as that, by the commit.
              c.documents.some(
                (d) => d.id === a.documentId && d.kind === "story",
              )
                ? JSON.parse(
                    store
                      .getDocument(a.projectId, a.documentId)
                      .bytes.toString("utf8"),
                  )
                : null,
              written,
            );
            verifyStory(story, c, a.documentId);
            // Takes' continuity references stay traceable (no consent
            // needed to keep history).
            verifyStoryContinuity(story, c);
          },
        },
        receipt,
      );
      return {
        project,
        // Of this result's revision: a replay's may not be the head.
        document: store
          .listDocumentsAt(a.projectId, project.revision)
          .find((d) => d.id === a.documentId),
        records,
      };
    },
  }),
  "yamakan.pack.save": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Save a reference pack (role-tagged project stills or footage pinned by SHA-256; a character entry links a usable likeness-generate consent, from the browser session only) as a new revision. Compare-and-swap on expectedRevision and expectedContentHash (null for a new pack).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        expectedContentHash: Sha256Hex.nullable(),
        pack: ReferencePackSchema,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      if (linksConsent(a.pack) && principal.id !== "browser-ui")
        throw new CommandError(
          "SCOPE_DENIED",
          "Linking a likeness consent requires the browser session.",
        );
      // It stands in for consent, on nothing but a person's word.
      if (marksFictional(a.pack) && principal.id !== "browser-ui")
        throw new CommandError(
          "SCOPE_DENIED",
          "Saying a character is made up requires the browser session.",
        );
      const project = await store.commitDocument(
        {
          projectId: a.projectId,
          expectedRevision: a.expectedRevision,
          documentId: a.documentId,
          kind: "referencePack",
          schemaVersion: 1,
          expectedContentHash: a.expectedContentHash,
          source: { bytes: Buffer.from(JSON.stringify(a.pack), "utf8") },
          principalId: principal.id,
          verify: (c) => {
            verifyReferencePack(a.pack, c);
            assertMayMarkFictional(c.db, a.pack);
            assertMayKeepWithoutConsent(c.db, a.pack);
          },
        },
        receipt,
      );
      return {
        project,
        // Of this result's revision: a replay's may not be the head.
        document: store
          .listDocumentsAt(a.projectId, project.revision)
          .find((d) => d.id === a.documentId),
      };
    },
  }),
  "yamakan.story.assemble": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Place a story's shots on a video track in order (the selected take, or a title card of the shot's name without one), from startTicks or after the track's last clip; each story scene and shot becomes the timeline scene and shot of the same id. Refuses a take, reference or consent that is no longer usable.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        trackId: Id,
        startTicks: Ticks.optional(),
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      // The story is read, checked and turned into operations inside the
      // commit, so a retry with the same request id replays its result.
      let story: StoryDocument | null = null;
      return store.applyOperations(
        a.projectId,
        a.expectedRevision,
        (canonical) => {
          if (a.startTicks !== undefined)
            assertOnFrames(a.startTicks, canonical.output.fps, "The start");
          const start =
            a.startTicks ??
            Math.max(
              0,
              ...canonical.clips
                .filter((c) => c.trackId === a.trackId)
                .map((c) => c.startTicks + c.durationTicks),
            );
          return assembleOperations(
            story!,
            canonical,
            a.trackId,
            start,
            randomUUID,
          );
        },
        principal.id,
        receipt,
        (c) => {
          const { ref, bytes } = store.getDocument(a.projectId, a.documentId);
          if (ref.kind !== "story")
            throw new CommandError(
              "VALIDATION",
              "This document is not a story.",
            );
          story = parseStory(JSON.parse(bytes.toString("utf8")));
          verifyStory(story, c, a.documentId);
          // Each selected take is attached: its references' consents must
          // be usable now (YU-051).
          verifySelectedContinuity(story, c);
        },
      );
    },
  }),
  "yamakan.asset.relinkPropose": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Propose replacing one project medium (missing, damaged or to be swapped) by another already imported: the clips that change, whether the new one fits every use (kind, source length, sound) and how the two differ, bound to this revision and both media versions and named by its hash. Changes nothing; apply it with yamakan.asset.relinkApply.",
    input: z.object({ projectId: Id, fromAssetId: Id, toAssetId: Id }).strict(),
    run: async ({ store }, a) =>
      proposeRelink(
        fromEditView(await store.load(a.projectId)),
        a.projectId,
        a.fromAssetId,
        a.toAssetId,
      ),
  }),
  "yamakan.asset.relinkApply": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Apply a relink proposal as one undoable revision that re-points its clips and records the replacement's provenance. Refused unless the head and both media versions are exactly those it was made from and the new medium is ready with its probe recorded. The old medium stays in the project.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        proposal: RelinkProposalSchema,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      const p = a.proposal;
      if (p.projectId !== a.projectId || p.revision !== a.expectedRevision)
        throw new CommandError(
          "REVISION_CONFLICT",
          "The proposal was made for another revision; propose it again.",
        );
      const head = await store.load(a.projectId);
      if (head.revision === a.expectedRevision) {
        const asset = head.assets.find((x) => x.id === p.to.assetId);
        if (!asset)
          throw new CommandError(
            "VALIDATION",
            "The replacement is not in this project.",
          );
        await store.readyObjectFile(a.projectId, asset);
      }
      return store.applyOperations(
        a.projectId,
        a.expectedRevision,
        (canonical) => {
          const again = proposeRelink(
            canonical,
            a.projectId,
            p.from.assetId,
            p.to.assetId,
          );
          if (canonicalJson(again) !== canonicalJson(p))
            throw new CommandError(
              "REVISION_CONFLICT",
              "The proposal no longer matches the project; propose it again.",
            );
          return relinkOperations(again);
        },
        principal.id,
        receipt,
        (c) => {
          const asset = c.project.assets.find((x) => x.id === p.to.assetId);
          if (!asset)
            throw new CommandError(
              "VALIDATION",
              "The replacement is not in this project.",
            );
          assertTakeMedia(c.db, a.projectId, asset);
          // Provenance, in the commit's own transaction: the revision this
          // commit makes is the one after the expected head.
          c.db
            .prepare(
              "INSERT INTO asset_replacements(project_id, revision, from_asset_id, from_hash, to_asset_id, to_hash, clips, principal_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              a.projectId,
              a.expectedRevision + 1,
              p.from.assetId,
              p.from.hash,
              p.to.assetId,
              p.to.hash,
              p.clipIds.length,
              principal.id,
              c.nowMs,
            );
        },
      );
    },
  }),
  "yamakan.asset.replacements": define({
    scope: "project:read",
    mutation: false,
    summary:
      "The project's approved source replacements (relinks): each revision, the two media versions it swapped, how many clips, and who approved it.",
    input: z.object({ projectId: Id }).strict(),
    run: ({ store }, a) => store.assetReplacements(a.projectId),
  }),
  "yamakan.take.list": define({
    scope: "project:read",
    mutation: false,
    summary:
      "List a story's shots with their alternative takes (media versions and lineage) and, for each assembled shot, the clips that show it, each with its place in the take, and which take all of them show; clips of a take's media in no shot are listed too. Changes nothing.",
    input: z.object({ projectId: Id, documentId: Id }).strict(),
    run: async ({ store }, a) => {
      const { story, ref, canonical } = await readStory(store, a);
      return listTakes(story, ref, canonical);
    },
  }),
  "yamakan.shot.history": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read what was tried for one story shot and what it cost: the takes it holds and how each was made, every generation or render attempted for it (failed, stopped and dismissed ones too), the take replacements applied to it, and totals, a page of attempts at a time. What no row says is null or a named gap. No words are taken from a run's or a record's prompt, but a shot's name, a take's label and an engine's own message are given as they are. Changes nothing.",
    input: z
      .object({
        projectId: Id,
        documentId: Id,
        shotId: Id,
        limit: z
          .number()
          .int()
          .min(1)
          .max(SHOT_HISTORY_LIMITS.attempts)
          .optional(),
        before: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER)
          .optional(),
      })
      .strict(),
    run: async ({ store }, a) => {
      const { story, ref, canonical } = await readStory(store, a);
      return store.read((db) =>
        shotHistory(
          db,
          {
            projectId: a.projectId,
            story,
            ref,
            canonical,
            readRecord: (recordHash) =>
              store.takeRecord(a.projectId, a.documentId, recordHash),
          },
          a.shotId,
          { limit: a.limit, before: a.before },
        ),
      );
    },
  }),
  "yamakan.take.record": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read the record of how one take of a story was made: its route, recipe, model, request, inputs, output and times, checked against its hash.",
    input: z
      .object({ projectId: Id, documentId: Id, shotId: Id, takeId: Id })
      .strict(),
    run: async ({ store }, a) => {
      const { story } = await readStory(store, a);
      const take = shotWithTake(story, a.shotId, a.takeId).scenes[0]!.shots[0]!
        .takes[0]!;
      if (take.recordHash === undefined)
        throw new CommandError(
          "NOT_FOUND",
          "The take has no generation record.",
        );
      return {
        recordHash: take.recordHash,
        record: store.takeRecord(a.projectId, a.documentId, take.recordHash),
      };
    },
  }),
  "yamakan.take.revisionDraft": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read the request that made one take of a story shot as a draft to change and start again, and whether what it needs is still offered here: each part is ok, changed, unavailable or unknown, with a sentence. A take made elsewhere gives what its receipt says; a render and a take without a record give none, and why. A repeat of the same request may look different. Changes nothing and starts nothing.",
    input: z
      .object({ projectId: Id, documentId: Id, shotId: Id, takeId: Id })
      .strict(),
    run: (ctx, a) =>
      revisionDraft(ctx.store, a, offerOf(ctx), (id) => generationRow(ctx, id)),
  }),
  "yamakan.take.compare": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Compare up to 8 takes of one story shot side by side (media version, size, whether each covers the shot's clips, and a small preview: a footage thumbnail index or the still) without changing anything.",
    input: z
      .object({
        projectId: Id,
        documentId: Id,
        shotId: Id,
        takeIds: z.array(Id).min(1).max(TAKE_LIMITS.compare),
      })
      .strict(),
    run: async ({ store }, a) => {
      const { story, ref, canonical } = await readStory(store, a);
      return compareTakes(story, ref, canonical, a.shotId, a.takeIds);
    },
  }),
  "yamakan.take.proposeReplace": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Propose making an assembled story shot's clips show another of its takes: the exact mapping of each of the shot's clips, bound to this revision, story version and media versions, and named by its hash. Changes nothing; apply it with yamakan.take.apply.",
    input: z
      .object({
        projectId: Id,
        documentId: Id,
        shotId: Id,
        takeId: Id,
      })
      .strict(),
    run: async ({ store }, a) => {
      const { story, ref, canonical } = await readStory(store, a);
      return proposeReplace(
        story,
        ref,
        canonical,
        a.projectId,
        a.shotId,
        a.takeId,
      );
    },
  }),
  "yamakan.take.apply": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Apply a take replacement proposal as one undoable revision. Refused unless the head, the story version, the media versions and the proposal's hash are exactly those it was made from, the take's media is ready with its probe recorded, and the shot's reference consents are still usable. The original take stays in the story and its media in the project.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        proposal: TakeProposalInputSchema,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (a.proposal.formatVersion === 1)
        throw new CommandError(
          "REVISION_CONFLICT",
          "This proposal was made by an older page; propose it again.",
        );
      const p = a.proposal;
      if (p.projectId !== a.projectId || p.revision !== a.expectedRevision)
        throw new CommandError(
          "REVISION_CONFLICT",
          "The proposal was made for another revision; propose it again.",
        );
      // The take's media is on disk at its size before the commit; inside
      // it, its ready object and probe are checked under the write lock.
      // At another head the commit replays a retry or refuses a conflict,
      // so the media is not looked at.
      const head = await store.load(a.projectId);
      for (const m of head.revision === a.expectedRevision ? p.mappings : []) {
        const asset = head.assets.find((x) => x.id === m.to.assetId);
        if (!asset)
          throw new CommandError(
            "VALIDATION",
            "The take's media is not in this project.",
          );
        await store.readyObjectFile(a.projectId, asset);
      }
      let story: StoryDocument | null = null;
      let ref: DocumentRef | null = null;
      let from: string | null = null;
      return store.applyOperations(
        a.projectId,
        a.expectedRevision,
        (canonical) => {
          const again = proposeReplace(
            story!,
            ref!,
            canonical,
            a.projectId,
            p.shotId,
            p.takeId,
          );
          // The whole proposal, not only its hash: what was reviewed is
          // exactly what is applied.
          if (canonicalJson(again) !== canonicalJson(p))
            throw new CommandError(
              "REVISION_CONFLICT",
              "The proposal no longer matches the project; propose it again.",
            );
          from = shownTake(story!, canonical, p.shotId);
          return replaceOperations(again);
        },
        principal.id,
        receipt,
        (c) => {
          const read = store.getDocument(a.projectId, p.documentId);
          if (read.ref.kind !== "story")
            throw new CommandError(
              "VALIDATION",
              "This document is not a story.",
            );
          if (read.ref.contentHash !== p.storyContentHash)
            throw new CommandError(
              "REVISION_CONFLICT",
              "The story changed since the proposal; propose it again.",
            );
          ref = read.ref;
          story = parseStory(JSON.parse(read.bytes.toString("utf8")));
          // The chosen take and the shot's reference pins, consents included.
          const one = shotWithTake(story, p.shotId, p.takeId);
          verifyStory(one, c, p.documentId);
          // And the references the take was made with, consents usable now
          // (YU-051): a check at attempt time is not an approval here.
          const continuity =
            one.scenes[0]!.shots[0]!.takes[0]!.lineage?.continuity;
          if (continuity?.length) resolveContinuity(c, continuity, "attach");
          for (const m of p.mappings) {
            const asset = c.project.assets.find((x) => x.id === m.to.assetId);
            if (!asset)
              throw new CommandError(
                "VALIDATION",
                "The take's media is not in this project.",
              );
            assertTakeMedia(c.db, a.projectId, asset);
          }
        },
        (revision) => ({
          format: "yamakan.take-replacement",
          formatVersion: 1,
          documentId: p.documentId,
          shotId: p.shotId,
          fromTakeId: from,
          toTakeId: p.takeId,
          clips: p.mappings.length,
          revision,
          principalId: principal.id,
        }),
      );
    },
  }),
  "yamakan.continuity.check": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Check continuity references (one entry of one reference pack version this project holds, and an optional identity encoding by id and payload hash) for a stage (YU-051): record checks they are traceable; attempt and attach also check every consent they rely on is usable now. Advisory: it changes nothing and approves nothing; take.apply and story.assemble check again. Metadata validity is reported apart from the continuity score, which stays unmeasured.",
    input: z
      .object({
        projectId: Id,
        stage: z.enum(CONTINUITY_STAGES),
        references: z
          .array(ContinuityRefSchema)
          .min(1)
          .max(STORY_LIMITS.inputsPerTake),
      })
      .strict(),
    run: async ({ store }, a) => {
      const project = await store.load(a.projectId);
      return store.read((db) =>
        resolveContinuity(
          {
            db,
            project,
            held: (documentId, hash, kind) =>
              store.holdsDocument(a.projectId, documentId, hash, kind),
            nowMs: Date.now(),
          },
          a.references,
          a.stage,
        ),
      );
    },
  }),
  "yamakan.lut.import": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Import a 3D .cube LUT (YU-023: LUT_3D_SIZE 2 to 33, the 0 to 1 domain, entries between 0 and 1; no other keywords, includes or file references) as an immutable LUT document of a new revision. A clip uses it through a lut effect (yamakan.clip.setEffects). Compare-and-swap on expectedRevision and expectedContentHash (null for a new LUT).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        expectedContentHash: Sha256Hex.nullable(),
        name: z.string().trim().min(1).max(120),
        text: z.string().max(LUT_LIMITS.sourceBytes),
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      let lut: LutDocument;
      try {
        lut = parseCube(a.text, a.name);
      } catch (e) {
        if (e instanceof LutError)
          throw new CommandError("VALIDATION", e.message);
        throw e;
      }
      const project = await store.commitDocument(
        {
          projectId: a.projectId,
          expectedRevision: a.expectedRevision,
          documentId: a.documentId,
          kind: "lut",
          schemaVersion: 1,
          expectedContentHash: a.expectedContentHash,
          source: { bytes: Buffer.from(JSON.stringify(lut), "utf8") },
          principalId: principal.id,
        },
        receipt,
      );
      return {
        project,
        // Of this result's revision: a replay's may not be the head.
        document: store
          .listDocumentsAt(a.projectId, project.revision)
          .find((d) => d.id === a.documentId),
      };
    },
  }),
  "yamakan.captions.import": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Import an SRT or WebVTT file's text as a caption track (a new creative document, or a new version of one), kept verbatim beside its timed cues. Malformed timing, overlapping cues, styling/region blocks and markup are refused with their line.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        expectedContentHash: Sha256Hex.nullable(),
        name: z.string().trim().min(1).max(120),
        language: CaptionDocumentSchema.shape.language,
        format: CaptionFormat,
        text: z.string().max(CAPTION_LIMITS.sourceBytes),
        burnIn: z.boolean().default(false),
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      const sha256 = sha256Hex(Buffer.from(a.text, "utf8"));
      const doc: CaptionDocument = CaptionDocumentSchema.parse({
        format: "yamakan.captions",
        formatVersion: 1,
        name: a.name,
        language: a.language,
        burnIn: a.burnIn,
        source: { format: a.format, sha256, text: a.text },
        // Cue ids follow from the file, so a retried import replays.
        cues: parseCaptions(a.text, a.format, (n) => importedCueId(sha256, n)),
      });
      return commitCaptions(store, principal.id, receipt, a, doc);
    },
  }),
  "yamakan.captions.save": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Save a caption track's edited cues, name, language or burn-in setting as a new version; the imported file it came from is kept. Compare-and-swap on expectedRevision and expectedContentHash.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        expectedContentHash: Sha256Hex,
        name: z.string().trim().min(1).max(120).optional(),
        language: CaptionDocumentSchema.shape.language.optional(),
        burnIn: z.boolean().optional(),
        cues: CaptionDocumentSchema.shape.cues.optional(),
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      const doc = await editedCaptions(store, receipt, a, (current) =>
        CaptionDocumentSchema.parse({
          ...current,
          ...(a.name !== undefined ? { name: a.name } : {}),
          ...(a.language !== undefined ? { language: a.language } : {}),
          ...(a.burnIn !== undefined ? { burnIn: a.burnIn } : {}),
          ...(a.cues !== undefined ? { cues: a.cues } : {}),
        }),
      );
      return commitCaptions(store, principal.id, receipt, a, doc);
    },
  }),
  "yamakan.captions.split": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Split one cue of a caption track at an instant inside it (each part may get its own text) as a new version.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        expectedContentHash: Sha256Hex,
        cueId: Id,
        atTicks: Ticks,
        newCueId: Id,
        texts: z
          .object({
            before: z.string().max(CAPTION_LIMITS.cueText),
            after: z.string().max(CAPTION_LIMITS.cueText),
          })
          .strict()
          .optional(),
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      const doc = await editedCaptions(store, receipt, a, (current) =>
        splitCue(current, a.cueId, a.atTicks, a.newCueId, a.texts),
      );
      return commitCaptions(store, principal.id, receipt, a, doc);
    },
  }),
  "yamakan.captions.export": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Export a caption track of the current revision as SRT or WebVTT text (markup-free; times to the millisecond).",
    input: z
      .object({ projectId: Id, documentId: Id, format: CaptionFormat })
      .strict(),
    run: ({ store }, a) => ({
      format: a.format,
      text: exportCaptions(
        readCaptions(store, a.projectId, a.documentId),
        a.format,
      ),
    }),
  }),
  "yamakan.project.history": define({
    scope: "project:read",
    mutation: false,
    summary: "List the newest retained revisions and verify them.",
    input: z
      .object({
        projectId: Id,
        limit: z.number().int().min(1).max(500).optional(),
        // Page older revisions: list only revisions below this one.
        beforeRevision: z.number().int().min(1).max(10001).optional(),
      })
      .strict(),
    run: ({ store }, a) =>
      store.history(a.projectId, a.limit, a.beforeRevision),
  }),
  "yamakan.project.restore": define({
    scope: "project:recover",
    mutation: true,
    summary: "Restore an older revision as a new head revision.",
    input: z
      .object({
        projectId: Id,
        revision: z.number().int().min(0).max(10000),
        expectedHeadFingerprint: revisionFingerprint,
      })
      .strict(),
    run: ({ store, receipt }, a) =>
      store.restore(
        a.projectId,
        a.revision,
        a.expectedHeadFingerprint,
        receipt,
      ),
  }),
  "yamakan.clip.setSound": define({
    scope: "project:write",
    mutation: true,
    summary: "Toggle or adjust embedded sound on a video clip.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        enabled: z.boolean().optional(),
        gainDb: z.number().min(-60).max(12).optional(),
        fadeInTicks: Ticks.optional(),
        fadeOutTicks: Ticks.optional(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "clip.setSound",
            clipId: a.clipId,
            enabled: a.enabled,
            gainDb: a.gainDb,
            fadeInTicks: a.fadeInTicks,
            fadeOutTicks: a.fadeOutTicks,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.clip.setSpeed": define({
    scope: "project:write",
    mutation: true,
    summary: "Set a clip's constant retime rate (rational).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        speed: z
          .object({
            num: z.number().int().positive().max(1_000_000),
            den: z.number().int().positive().max(1_000_000),
          })
          .strict(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [{ type: "clip.setSpeed", clipId: a.clipId, speed: a.speed }],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.clip.setEffects": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Set a footage or still clip's effect stack (YU-020: one versioned transform with crop, scale and offset, in bounded integer thousandths), or remove it with null. Undoable like any edit.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        effects: ClipEffectsSchema.nullable(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [{ type: "clip.setEffects", clipId: a.clipId, effects: a.effects }],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.transition.set": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Dissolve from the previous clip on a video track into this one (YU-021, centredDissolve/v1): an even number of frames centred on the cut, using source handles on both sides, with an equal-power sound crossfade or a sound cut. Clip times are unchanged. Undoable like any edit.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        durationFrames: z
          .number()
          .int()
          .min(TRANSITION_LIMITS.minFrames)
          .max(TRANSITION_LIMITS.maxFrames),
        audio: TransitionAudio.default("equalPower"),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        (canonical) => [
          {
            type: "clip.setTransition",
            clipId: a.clipId,
            transition: {
              kind: "dissolve",
              fromClipId: outgoingClip(canonical, a.clipId),
              durationTicks: framesToTicks(
                a.durationFrames,
                canonical.output.fps,
              ),
              audio: a.audio,
            },
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.transition.remove": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Make the cut into this clip a plain cut again (removes its transition). Undoable like any edit.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [{ type: "clip.setTransition", clipId: a.clipId, transition: null }],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.clip.setAnimation": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Replace or clear a clip's animation channel map (gated by ANIMATION_ENABLED).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        animation: ClipAnimationSchema.nullable(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "clip.setAnimation",
            clipId: a.clipId,
            animation: a.animation,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.clip.upsertAnimationKeyframe": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Insert or update one scalar keyframe on a clip animation path (gated by ANIMATION_ENABLED).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        channel: AnimationPathSchema,
        timeTicks: Ticks,
        value: z.number().finite(),
        easing: z.enum(["step", "linear", "bezier"]).optional(),
        keyId: z.string().min(1).max(80).optional(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "clip.upsertAnimationKeyframe",
            clipId: a.clipId,
            channel: a.channel,
            timeTicks: a.timeTicks,
            value: a.value,
            easing: a.easing,
            keyId: a.keyId,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.clip.unlinkSound": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Unlink a video clip's embedded sound onto an audio track (format v4).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        audioTrackId: Id,
        audioClipId: Id,
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "clip.unlinkSound",
            clipId: a.clipId,
            audioTrackId: a.audioTrackId,
            audioClipId: a.audioClipId,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.clip.relinkSound": define({
    scope: "project:write",
    mutation: true,
    summary: "Relink an unlinked audio clip back into the video clip's sound.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        audioClipId: Id,
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "clip.relinkSound",
            clipId: a.clipId,
            audioClipId: a.audioClipId,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.timeline.rippleDelete": define({
    scope: "project:write",
    mutation: true,
    summary: "Delete a clip and close the gap (ripple).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [{ type: "timeline.rippleDelete", clipId: a.clipId }],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.timeline.rippleTrim": define({
    scope: "project:write",
    mutation: true,
    summary: "Trim a clip and close the gap (ripple).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        startTicks: Ticks.optional(),
        endTicks: Ticks.optional(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "timeline.rippleTrim",
            clipId: a.clipId,
            startTicks: a.startTicks,
            endTicks: a.endTicks,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.timeline.insert": define({
    scope: "project:write",
    mutation: true,
    summary: "Insert a clip, shifting later clips on the track.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        clipId: Id,
        trackId: Id,
        assetId: Id.nullable(),
        title: z.string().max(500).nullable(),
        startTicks: Ticks,
        durationTicks: Ticks.min(1),
        sourceStartTicks: Ticks,
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "timeline.insert",
            clipId: a.clipId,
            trackId: a.trackId,
            assetId: a.assetId,
            title: a.title,
            startTicks: a.startTicks,
            durationTicks: a.durationTicks,
            sourceStartTicks: a.sourceStartTicks,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.timeline.groupMove": define({
    scope: "project:write",
    mutation: true,
    summary: "Move a multi-clip selection with optional edge snapping.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        anchorClipId: Id,
        clipIds: z.array(Id).min(1).max(64),
        anchorStartTicks: Ticks,
        targetTrackId: Id,
        snapTicks: Ticks.max(705_600_000).optional(),
        playheadTicks: Ticks.optional(),
        newTrackIds: z.array(Id).min(1).max(16).optional(),
        anchorInsertIndex: z.number().int().min(0).max(32).optional(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        [
          {
            type: "timeline.groupMove",
            anchorClipId: a.anchorClipId,
            clipIds: a.clipIds,
            anchorStartTicks: a.anchorStartTicks,
            targetTrackId: a.targetTrackId,
            snapTicks: a.snapTicks,
            playheadTicks: a.playheadTicks,
            newTrackIds: a.newTrackIds,
            anchorInsertIndex: a.anchorInsertIndex,
          },
        ],
        principal.id,
        receipt,
      ),
  }),
  "yamakan.project.applyBatch": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Apply up to 64 typed timeline operations atomically as one revision.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        // A relink is applied only through yamakan.asset.relinkApply, which
        // checks the new medium and records its provenance (YU-025).
        operations: BatchSchema.refine(
          (ops) => !ops.some((o) => o.type === "asset.relink"),
          "Relink media with yamakan.asset.relinkApply.",
        ),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.applyOperations(
        a.projectId,
        a.expectedRevision,
        a.operations,
        principal.id,
        receipt,
      ),
  }),
  // MPR-303: edits an agent prepares and a person applies. None is human-only, and none adds a
  // review step to yamakan.project.applyBatch.
  "yamakan.proposal.create": define({
    scope: "project:write",
    mutation: true,
    summary:
      "File timeline operations (up to 640) as a proposal: checked against the head as a batch would be, changing nothing on the timeline until a person, or a principal that person authorised, applies it. It binds to the timeline it was filed for and expires.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        proposalId: Id,
        note: z.string().max(EDIT_PROPOSAL_LIMITS.noteChars).optional(),
        expiresInHours: z
          .number()
          .int()
          .min(EDIT_PROPOSAL_LIMITS.expiresInHours.min)
          .max(EDIT_PROPOSAL_LIMITS.expiresInHours.max)
          .optional(),
        operations: ProposalOperationsSchema,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      const { project, proposal } = await store.fileProposal(
        {
          projectId: a.projectId,
          expectedRevision: a.expectedRevision,
          proposalId: a.proposalId,
          author: principal.id,
          note: a.note ?? "",
          expiresInHours:
            a.expiresInHours ?? EDIT_PROPOSAL_LIMITS.expiresInHours.default,
          operations: a.operations,
        },
        receipt,
      );
      return {
        revision: project.revision,
        proposalId: a.proposalId,
        proposalHash: proposal.proposalHash,
        operationsHash: proposal.operationsHash,
        expiresAtMs: proposal.expiresAtMs,
      };
    },
  }),
  // MPR-303: what changed in a project since a cursor, so a page or an agent follows changes made
  // elsewhere (a proposal filed, applied or discarded, an edit) without reading the whole project.
  "yamakan.project.changes": define({
    scope: "project:read",
    mutation: false,
    summary:
      "A project's committed changes after a cursor (revision and operation of each, oldest first) and its head revision now. Without afterEventId it returns only the cursor to start from. Poll with the returned cursor.",
    input: z
      .object({
        projectId: Id,
        afterEventId: z.number().int().nonnegative().optional(),
      })
      .strict(),
    run: ({ store }, a) =>
      store.projectChanges(a.projectId, a.afterEventId ?? null),
  }),
  "yamakan.proposal.list": define({
    scope: "project:read",
    mutation: false,
    summary:
      "The project's pending proposals: author, note, when filed and when they expire, how many operations, and whether each is still current (the timeline it was filed for) or expired.",
    input: z.object({ projectId: Id }).strict(),
    run: async ({ store }, a) => {
      const head = timelineHash(fromEditView(await store.load(a.projectId)));
      const now = Date.now();
      return {
        proposals: store
          .listDocuments(a.projectId)
          .filter((d) => d.kind === "editProposal")
          .map((d) => {
            // One that cannot be read is listed as such, so a person can discard it.
            let p: EditProposal;
            try {
              p = store.proposal(a.projectId, d.id);
            } catch {
              return { proposalId: d.id, unreadable: true as const };
            }
            return {
              proposalId: d.id,
              proposalHash: p.proposalHash,
              author: p.author,
              // The name a person gave the agent's token, beside its id; null for a person.
              authorLabel: store.agentLabel(p.author),
              note: p.note,
              createdAtMs: p.createdAtMs,
              expiresAtMs: p.expiresAtMs,
              operationCount: p.operations.length,
              current: p.baseTimelineHash === head,
              expired: now >= p.expiresAtMs,
            };
          }),
      };
    },
  }),
  // On the timeline it was filed for it can still be refused, if an asset it names has gone.
  "yamakan.proposal.read": define({
    scope: "project:read",
    mutation: false,
    summary:
      "One pending proposal: its stored body, whether it is current and expired, and a description of what it would do in ids and numbers only.",
    input: z.object({ projectId: Id, proposalId: Id }).strict(),
    run: async ({ store }, a) => {
      const canonical = fromEditView(await store.load(a.projectId));
      const proposal: EditProposal = store.proposal(a.projectId, a.proposalId);
      const current = proposal.baseTimelineHash === timelineHash(canonical);
      return {
        proposal,
        authorLabel: store.agentLabel(proposal.author),
        current,
        expired: Date.now() >= proposal.expiresAtMs,
        // Of the timeline it was filed for: on another one it may not apply at all.
        description: current ? describable(canonical, proposal) : null,
      };
    },
  }),
  "yamakan.proposal.apply": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Apply a pending proposal as one revision and one undo step: only the stored proposal of this hash, before it expires, to the timeline it was filed for. An agent cannot apply its own.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        proposalId: Id,
        proposalHash: Sha256Hex,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      return store.applyProposal({ ...a, applier: principal.id }, receipt);
    },
  }),
  "yamakan.proposal.discard": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Discard a pending proposal; the timeline is unchanged. An agent may discard only a proposal it filed.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        proposalId: Id,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      return store.discardProposal(
        { ...a, principalId: principal.id },
        receipt,
      );
    },
  }),
  "yamakan.project.undo": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Undo the last applied batch as a new revision (only from the head it produced).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.undo(a.projectId, a.expectedRevision, principal.id, receipt),
  }),
  "yamakan.project.redo": define({
    scope: "project:write",
    mutation: true,
    summary: "Redo the last undone batch as a new revision.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
      })
      .strict(),
    run: ({ store, receipt, principal }, a) =>
      store.redo(a.projectId, a.expectedRevision, principal.id, receipt),
  }),
  "yamakan.project.save": define({
    scope: "project:write",
    mutation: true,
    summary: "Commit a complete project snapshot at an expected revision.",
    input: z
      .object({
        project: ProjectSchema,
        expectedRevision: z.number().int().nonnegative(),
      })
      .strict(),
    run: ({ store, receipt }, a) =>
      store.save(a.project, a.expectedRevision, receipt),
  }),
  "yamakan.workspace.backup": define({
    scope: "project:recover",
    mutation: true,
    summary:
      "Back up the workspace (database with creative documents, verified media and legacy scene and Director files) into the service's recovery folder while work continues.",
    input: z.object({}).strict(),
    run: (ctx, _a) =>
      ctx.receipt
        ? backupWorkspaceIdempotent(ctx.store, home(ctx), ctx.receipt)
        : backupWorkspace(ctx.store, home(ctx)),
  }),
  "yamakan.workspace.backups": define({
    scope: "project:read",
    mutation: false,
    summary: "List workspace backups, newest first.",
    input: z.object({}).strict(),
    run: (ctx) => listBackups(home(ctx)),
  }),
  "yamakan.workspace.restore": define({
    scope: "project:recover",
    mutation: true,
    summary:
      "Restore a backup into a new workspace folder (the current workspace is not changed).",
    input: z.object({ backupId: BackupId }).strict(),
    run: (ctx, a) =>
      ctx.receipt
        ? restoreFromHomeIdempotent(
            ctx.store,
            home(ctx),
            a.backupId,
            ctx.receipt,
            { reservedBytes: ctx.store.reservedBytes },
          )
        : restoreFromHome(home(ctx), a.backupId, {
            reservedBytes: ctx.store.reservedBytes,
          }),
  }),
  "yamakan.workspace.collectGarbage": define({
    scope: "project:recover",
    mutation: true,
    destructive: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Remove crash leftovers older than an hour (unregistered media objects, temporary and staging files).",
    input: z.object({}).strict(),
    run: ({ store }) => store.collectGarbage(),
  }),
  "yamakan.asset.repair": define({
    scope: "project:recover",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Re-probe a quarantined asset object and release it when verification passes.",
    input: z
      .object({
        projectId: Id,
        assetId: Id,
      })
      .strict(),
    run: ({ store }, a) => store.repairAsset(a.projectId, a.assetId),
  }),
  "yamakan.preview.parity": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report what the interactive preview shows only approximately for the current revision (the reference preview shows the export).",
    input: z.object({ projectId: Id }).strict(),
    run: async ({ store }, a) => previewParity(await store.load(a.projectId)),
  }),
  "yamakan.cinema.compileControls": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Lower a shot's cinematic intent (camera, lens, light, motion; end-frame, depth and pose guides of the project's media) to one server recipe's declared controls and contract input roles (YU-050). Each field is reported applied, metadata (previs only, never claimed applied) or unsupported; an unsupported guide refuses unless accepted as dropped. Nothing becomes prompt text. Returns the intent and lowered-controls hashes.",
    input: z
      .object({
        projectId: Id,
        recipeId: z.string().min(1).max(80),
        intent: ShotIntentSchema,
        acceptDropped: z
          .array(z.enum(GUIDE_PATHS as [string, ...string[]]))
          .max(GUIDE_PATHS.length)
          .default([]),
      })
      .strict(),
    run: async ({ store, cinemaRecipes }, a) => {
      // Guides are this project's media, named as the contract names them.
      const assets = (await store.load(a.projectId)).assets;
      const media: Record<string, "image/png" | "image/jpeg" | "video/mp4"> = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        mp4: "video/mp4",
      };
      return compileControls(
        a.intent,
        // The recipes this build pins for a local engine (none yet, so every id is not found):
        // the version-1 bridge's stand-in recipes were retired with it on 2026-11-30.
        serverRecipeCapability(
          cinemaRecipes ?? PINNED_COMFY_RECIPES,
          comfyRecipeHash,
          a.recipeId,
        ),
        (assetId) => {
          const asset = assets.find((x) => x.id === assetId);
          const mediaType = asset && media[asset.extension];
          return asset && mediaType
            ? { assetVersionId: asset.id, sha256: asset.hash, mediaType }
            : null;
        },
        a.acceptDropped,
      );
    },
  }),
  "yamakan.analysis.sceneCuts": define({
    scope: "render:execute",
    mutation: false,
    summary:
      "Find the scene cuts of one of the project's video assets (the Media Engine's scene detection, FFmpeg scdet: deterministic, threshold 1-100, default 10): the source frames where a new scene starts, with its score. Reads the stored original in a bounded worker and writes nothing.",
    input: z
      .object({
        projectId: Id,
        assetId: Id,
        threshold: z
          .number()
          .int()
          .min(SCENE_CUT_LIMITS.minThreshold)
          .max(SCENE_CUT_LIMITS.maxThreshold)
          .default(SCENE_CUT_LIMITS.defaultThreshold),
      })
      .strict(),
    run: ({ store }, a) =>
      detectSceneCuts(store, a.projectId, a.assetId, a.threshold),
  }),
  "yamakan.proxy.status": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report a video asset's edit-proxy state (absent, queued, building, ready, failed or unsupported).",
    input: z.object({ projectId: Id, assetId: Id }).strict(),
    run: ({ store }, a) => proxyStatus(store, a.projectId, a.assetId),
  }),
  "yamakan.proxy.build": define({
    scope: "render:execute",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Start making a video asset's edit proxy for smooth preview (the original is unchanged and still exported).",
    input: z.object({ projectId: Id, assetId: Id }).strict(),
    run: ({ store }, a) => buildProxy(store, a.projectId, a.assetId),
  }),
  "yamakan.proxy.cancel": define({
    scope: "render:execute",
    mutation: true,
    destructive: true,
    refusesRequestId: NO_REPLAY,
    summary: "Stop a video asset's proxy build; a ready proxy stays.",
    input: z.object({ projectId: Id, assetId: Id }).strict(),
    run: ({ store }, a) => cancelProxy(store, a.projectId, a.assetId),
  }),
  "yamakan.cinema.renderCapability": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Whether the pinned Blender runtime is installed for Yamakan's Blender worker, and if not, why (Windows only: the worker runs contained by yamakan-procd).",
    input: z.object({}).strict(),
    run: async () => {
      const runtime = await blenderRuntime();
      return runtime.available
        ? { available: true, version: BLENDER_PIN.version }
        : {
            available: false,
            version: BLENDER_PIN.version,
            reason: runtime.reason,
            message: runtime.message,
          };
    },
  }),
  "yamakan.director.renderShot": define({
    scope: "render:execute",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "In a cinema-blender Director run: plan a story shot as a Cinema scene from its direction (shot size, an aerial view included, movement, lens, light; a choice the render could not make would be listed as not followed) and queue its Blender render. Returns the job, the planned scene and what was followed; the video joins the project when the job succeeds.",
    input: RenderShotInputSchema,
    run: async ({ store, queue }, a) => {
      const runtime = await blenderRuntime();
      if (!runtime.available)
        throw new CommandError("CAPABILITY_UNAVAILABLE", runtime.message);
      return renderStoryShot(store, queue, a);
    },
  }),
  "yamakan.cinema.render": define({
    scope: "render:execute",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Queue a Blender render (Cycles on the CPU, in a contained worker) of one of the project's saved Cinema scenes, optionally from above (view: aerial, about 70 degrees up), or over tracked footage (plate: a finished camera track and its scale; the camera then follows the solve and the objects are composited over the video): the one named by documentId (a Director shot's own), or else the one the Cinema page opens. Its boxes and lens, optional camera moves (orbit, dolly, pan, a handheld sway) and an optional light (morning, golden, night, studio), at the size, frame rate, length and samples given. The made video joins the project as a new asset when the job succeeds; follow it with yamakan.job.status.",
    input: z
      .object({
        projectId: Id,
        // A Cinema scene of the project to render (a Director shot's own); without it, the
        // scene the Cinema page opens.
        documentId: Id.optional(),
        settings: BlenderRenderSettingsSchema,
        name: z.string().min(1).max(120).optional(),
        // Render over tracked footage (match-move): a finished camera track of this project,
        // and how many metres one unit of its solve is. The scene's objects are then placed in
        // the first tracked camera's frame (right, up, toward the viewer; metres).
        plate: z
          .object({
            trackJobId: Id,
            metresPerUnit: z.number().finite().positive().max(1000),
          })
          .strict()
          .optional(),
      })
      .strict(),
    run: async ({ store, queue }, a) => {
      const runtime = await blenderRuntime();
      if (!runtime.available)
        throw new CommandError("CAPABILITY_UNAVAILABLE", runtime.message);
      const scenes = store
        .listDocuments(a.projectId)
        .filter((d) => d.kind === "cinemaScene");
      // The one named, or the project's own saved scene: the one its Cinema page opens
      // (lowest id).
      const ref = a.documentId
        ? scenes.find((d) => d.id === a.documentId)
        : scenes.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))[0];
      if (!ref)
        throw new CommandError(
          a.documentId ? "NOT_FOUND" : "VALIDATION",
          a.documentId
            ? "This project has no Cinema scene with that id."
            : "This project has no saved Cinema scene to render. Save one on the Cinema page first.",
        );
      const { bytes } = store.getDocument(a.projectId, ref.id);
      const scene = parseScene3D(JSON.parse(bytes.toString("utf8")));
      if (!a.plate)
        return queue.submitBlenderRender(
          a.projectId,
          blenderSceneFromCinema(scene, a.settings),
          a.name ?? "3D render",
        );
      // Over footage the camera is the solve's: a view would be ignored, so it is refused first.
      if (a.settings.view)
        throw new CommandError(
          "VALIDATION",
          "Over tracked footage the camera is the solve's; it takes no view.",
        );
      const { track, assetId, assetHash } = await queue.trackFootage(
        a.projectId,
        a.plate.trackJobId,
      );
      // The render's picture has the footage's shape (within 0.5 %; the footage is stretched to
      // the render's size), its frame rate (frames are matched one for one), and is no longer.
      if (
        Math.abs(
          a.settings.width / a.settings.height - track.width / track.height,
        ) >
        0.005 * (track.width / track.height)
      )
        throw new CommandError(
          "VALIDATION",
          `A render over this footage has its shape (${track.width} x ${track.height}).`,
        );
      if (Math.abs(a.settings.fps - track.fps) > 0.01)
        throw new CommandError(
          "VALIDATION",
          `This footage runs at ${track.fps} frames a second; render it at that rate.`,
        );
      if (a.settings.frames > track.frames)
        throw new CommandError(
          "VALIDATION",
          `This footage has ${track.frames} frames; the render asks for more.`,
        );
      return queue.submitBlenderRender(
        a.projectId,
        blenderSceneFromCinema(
          scene,
          a.settings,
          plateFromTrack(track, a.settings.frames, a.plate.metresPerUnit),
        ),
        a.name ?? "3D render over footage",
        assetId,
        assetHash,
      );
    },
  }),
  "yamakan.cinema.track": define({
    scope: "render:execute",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Queue a camera track (in the contained Blender worker) of one of the project's videos: Blender finds features, follows them through the clip and solves how the camera moved, given the lens it was shot with. The footage needs fine, non-repeating detail and some camera movement; a solve that fails or is not accurate enough is refused with its reason. Follow it with yamakan.job.status, then read the solved camera with yamakan.track.read.",
    input: z
      .object({
        projectId: Id,
        assetId: Id,
        lens: TrackLensSchema,
      })
      .strict(),
    run: async ({ queue }, a) => {
      const runtime = await blenderRuntime();
      if (!runtime.available)
        throw new CommandError("CAPABILITY_UNAVAILABLE", runtime.message);
      return queue.submitBlenderTrack(a.projectId, a.assetId, a.lens);
    },
  }),
  "yamakan.track.read": define({
    scope: "job:read",
    mutation: false,
    summary:
      "Read the solved camera of a finished camera track of the project: per-frame camera matrices (Blender's reconstruction: the first solved camera is the identity, in an arbitrary scale), the lens, the features kept and the solve's average error in pixels.",
    input: z.object({ projectId: Id, jobId: Id }).strict(),
    run: ({ queue }, a) => queue.trackResult(a.projectId, a.jobId),
  }),
  "yamakan.export.video": define({
    scope: "render:execute",
    mutation: true,
    refusesRequestId: RETRY_WITH_KEY,
    summary: "Queue an MP4 export of the current project revision.",
    input: z
      .object({
        projectId: Id,
        idempotencyKey: z.string().min(1).max(80),
        /** W18: two-pass loudnorm on the mixed audio bus. */
        normalizeLoudness: z.boolean().optional(),
      })
      .strict(),
    run: ({ queue }, a) =>
      queue.submit(a.projectId, a.idempotencyKey, {
        normalizeLoudness: a.normalizeLoudness === true,
      }),
  }),
  "yamakan.export.batch": define({
    scope: "render:execute",
    mutation: true,
    refusesRequestId: RETRY_WITH_KEY,
    summary:
      "Queue MP4 exports of the current revision at up to 4 output sizes (aspect variants such as 1280x720, 608x1080 and 1080x1080, each with the same contain fit), admitted together or not at all. The batch completes only when every output does; its status lists each output's job, error and verified size.",
    input: z
      .object({
        projectId: Id,
        idempotencyKey: z.string().min(1).max(60),
        variants: z.array(ExportVariant).min(1).max(BATCH_LIMITS.variants),
        normalizeLoudness: z.boolean().optional(),
      })
      .strict(),
    run: ({ queue }, a) =>
      queue.submitBatch(a.projectId, a.idempotencyKey, a.variants, {
        normalizeLoudness: a.normalizeLoudness === true,
      }),
  }),
  "yamakan.export.batchStatus": define({
    scope: "job:read",
    mutation: false,
    summary:
      "A batch's outputs: each variant's job state, error, artifact, plan hash and verified size; the batch state is COMPLETED only when every output is.",
    input: z
      .object({ projectId: Id, batchId: z.string().regex(/^[a-f0-9]{32}$/) })
      .strict(),
    run: ({ queue }, a) => queue.batchStatus(a.projectId, a.batchId),
  }),
  "yamakan.export.batchCancel": define({
    scope: "render:execute",
    mutation: true,
    destructive: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Cancel a batch's unfinished outputs; finished exports and the project are untouched.",
    input: z
      .object({ projectId: Id, batchId: z.string().regex(/^[a-f0-9]{32}$/) })
      .strict(),
    run: ({ queue }, a) => queue.cancelBatch(a.projectId, a.batchId),
  }),
  "yamakan.job.status": define({
    scope: "job:read",
    mutation: false,
    summary: "Read a render job.",
    input: z.object({ jobId: Id }).strict(),
    run: ({ queue }, a) => queue.status(a.jobId),
  }),
  // MPR-502: wait on one job in a bounded call instead of polling its status.
  "yamakan.job.wait": define({
    scope: "job:read",
    mutation: false,
    summary:
      "Wait for a render job to change, then read it (the yamakan.job.status answer). Returns at once for a finished job, or one that already differs from knownDetail and knownProgress; otherwise when its state changes, its progress rises by 0.01 past knownProgress, or waitMs (at most 25000) passes. Without knownDetail it returns only when the job finishes or the time passes.",
    input: z
      .object({
        jobId: Id,
        waitMs: z.number().int().min(0).max(JOB_WAIT.maxMs).optional(),
        knownDetail: z
          .enum([
            "queued",
            "preparing",
            "running",
            "validating",
            "succeeded",
            "cancelRequested",
            "cancelled",
            "failed",
            "reconciliationRequired",
          ])
          .optional(),
        knownProgress: z.number().min(0).max(1).optional(),
      })
      .strict(),
    run: ({ queue, principal, signal }, a) =>
      queue.wait(
        a.jobId,
        {
          waitMs: a.waitMs,
          knownDetail: a.knownDetail,
          knownProgress: a.knownProgress,
        },
        principal.id,
        signal,
      ),
  }),
  // MPR-701: an export's provenance, read only. A manifest is a receipt of what this workspace
  // recorded, not a signature: it never proves who made the file.
  "yamakan.export.manifest": define({
    scope: "project:read",
    mutation: false,
    summary:
      "A completed export's provenance manifest (yamakan.export-manifest v1) and the SHA-256 of its file: the frozen revision, its clips and media with their origin, records, models and consents, the edits and proposals that led to it, and the tools that ran. It holds no prompt, seed, name, path or token.",
    input: z.object({ jobId: Id }).strict(),
    run: ({ store }, a) => readExportManifest(store, a.jobId),
  }),
  "yamakan.export.provenanceReport": define({
    scope: "project:read",
    mutation: false,
    summary:
      "A completed export's provenance as a plain report in English or Arabic, read from its manifest. Prompt text is refused until a founder decision allows it (FD-2).",
    input: z
      .object({
        jobId: Id,
        prompts: z.enum(["hash", "text"]).optional(),
        language: z.enum(["en", "ar"]).optional(),
      })
      .strict(),
    run: ({ store }, a) => exportProvenanceReport(store, a),
  }),
  "yamakan.export.verify": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Check a completed export against this workspace: the video and manifest hashes, the frozen revision's snapshot, the manifest's media, clips, consents and edits rebuilt from the workspace, and every media file re-hashed. Each check is stated; a pass says the files and records agree, not who made the video.",
    input: z.object({ jobId: Id }).strict(),
    run: ({ store, queue }, a) =>
      verifyExport(store, queue.generationLedger(), a.jobId),
  }),
  "yamakan.job.cancel": define({
    scope: "job:control",
    mutation: true,
    destructive: true,
    refusesRequestId: NO_REPLAY,
    summary: "Request cancellation of a render job.",
    input: z.object({ jobId: Id }).strict(),
    run: ({ queue }, a) => queue.cancel(a.jobId),
  }),
  "yamakan.job.list": define({
    scope: "job:read",
    mutation: false,
    summary: "List render jobs of this service session.",
    input: z.object({}).strict(),
    run: ({ queue }) => queue.list(),
  }),
  "yamakan.job.retry": define({
    scope: "job:control",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Re-queue a job that needs reconciliation after too many interruptions.",
    input: z.object({ jobId: Id }).strict(),
    run: ({ queue }, a) => queue.retry(a.jobId),
  }),
  "yamakan.job.discard": define({
    scope: "job:control",
    mutation: true,
    destructive: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Cancel a job that needs reconciliation without changing project revisions.",
    input: z.object({ jobId: Id }).strict(),
    run: ({ queue }, a) => queue.discard(a.jobId),
  }),
  "yamakan.scene.capability": define({
    scope: "project:read",
    mutation: false,
    summary: "Report Cinema availability and unsupported generative surfaces.",
    input: z.object({}).strict(),
    run: () => cinemaCapability(),
  }),
  "yamakan.scene.save": define({
    scope: "project:write",
    mutation: true,
    destructive: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Validate, content-hash, and (when Cinema is enabled) persist a scene3d document.",
    input: z
      .object({
        scene: Scene3DSchema,
      })
      .strict(),
    run: async ({ store }, a) => {
      const saved = saveScene3D(a.scene);
      if (saved.cinemaEnabled) {
        await persistCinemaScene(store, saved.scene);
      }
      return saved;
    },
  }),
  "yamakan.scene.open": define({
    scope: "project:read",
    mutation: false,
    summary: "Load a persisted Cinema scene3d by id.",
    input: z.object({ sceneId: Id }).strict(),
    run: ({ store }, a) => loadCinemaScene(store, a.sceneId),
  }),
  "yamakan.scene.list": define({
    scope: "project:read",
    mutation: false,
    summary: "List persisted Cinema scene ids and content hashes.",
    input: z.object({}).strict(),
    run: ({ store }) => listCinemaScenes(store).then((scenes) => ({ scenes })),
  }),
  "yamakan.scene.inventory": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Inventory legacy workspace Cinema scene files read-only (name, SHA-256, validity, migrations); nothing is assigned to a project.",
    input: z.object({}).strict(),
    run: ({ store }) => inventoryCinemaSidecars(store),
  }),
  "yamakan.scene.migrate": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Migrate one legacy Cinema scene file into the named project as its cinemaScene document (compare-and-swap on expectedRevision; sourceSha256 from yamakan.scene.inventory). The original file is kept. Not for agents.",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        sceneId: Id,
        sourceSha256: Sha256Hex,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      // A legacy scene belongs to the first project it is migrated into, so
      // only the person (browser session or local CLI/SDK) assigns one.
      if (principal.id.startsWith("agent:"))
        throw new CommandError(
          "SCOPE_DENIED",
          "Agents cannot assign legacy scenes to projects.",
        );
      return migrateCinemaSidecar(
        store,
        { ...a, principalId: principal.id },
        receipt,
      );
    },
  }),
  "yamakan.studio.capability": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report Studio canvas availability (STUDIO_ENABLED / Q8–Q10 gate).",
    input: z.object({}).strict(),
    run: () => studioCapability(),
  }),
  "yamakan.studio.open": define({
    scope: "project:write",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Create an empty Studio document (durable project attach behind STUDIO_ENABLED).",
    input: z
      .object({
        name: z.string().min(1).max(120).optional(),
        width: z.number().int().positive().max(16384).optional(),
        height: z.number().int().positive().max(16384).optional(),
      })
      .strict(),
    run: (_ctx, a) => {
      const document = createEmptyStudioDocument({
        id: crypto.randomUUID(),
        name: a.name ?? "Untitled studio",
        width: a.width,
        height: a.height,
      });
      return saveStudioDocument(document);
    },
  }),
  "yamakan.studio.commit": define({
    scope: "project:write",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Validate and content-hash a Studio document revision (attach behind STUDIO_ENABLED).",
    input: z
      .object({
        document: StudioDocumentSchema,
      })
      .strict(),
    run: (_ctx, a) => saveStudioDocument(a.document),
  }),
  "yamakan.studio.export": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Return Studio document JSON and content hash for host-controlled export naming.",
    input: z
      .object({
        document: StudioDocumentSchema,
      })
      .strict(),
    run: (_ctx, a) => {
      const saved = saveStudioDocument(a.document);
      return {
        contentHash: saved.contentHash,
        format: saved.document.format,
        canvasSchemaVersion: saved.document.canvasSchemaVersion,
        studioEnabled: saved.studioEnabled,
      };
    },
  }),
  "yamakan.consent.grant": define({
    scope: "consent:grant",
    mutation: true,
    humanOnly: true,
    summary:
      "Grant likeness consent (version, purpose, expiry). Browser session only.",
    input: z
      .object({
        characterId: z.string().min(1).max(80),
        purpose: ConsentPurposeSchema,
        version: z.string().min(1).max(40),
        ttlMs: z.number().int().positive(),
        // Consent to send only, and required there: the person's consent to generate.
        coversConsentId: Id.optional(),
      })
      .strict(),
    run: ({ store, principal, receipt }, a) =>
      grantConsent(
        store,
        {
          characterId: a.characterId,
          purpose: a.purpose,
          version: a.version,
          ttlMs: a.ttlMs,
          principalId: principal.id,
          coversConsentId: a.coversConsentId,
        },
        receipt,
      ),
  }),
  // Who has consented to what. A person's names and their consents are for the person at
  // the browser, as granting them is.
  "yamakan.consent.list": define({
    scope: "consent:grant",
    mutation: false,
    humanOnly: true,
    summary:
      "List the workspace's likeness consents, with whether each is current, what a consent to send covers, and every medium ever linked to it. Browser session only.",
    input: z.object({}).strict(),
    run: async ({ store }) => {
      const consents = await listConsents(store);
      // Every version, as the send check counts them, not only the packs as they stand.
      const linked = await store.read((db) => everLinkedByConsent(db));
      return consents.map((c) => ({
        ...c,
        linkedAssetHashes: [...(linked.get(c.id) ?? [])].sort(),
      }));
    },
  }),
  "yamakan.consent.revalidate": define({
    scope: "consent:grant",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    humanOnly: true,
    summary:
      "Revalidate a likeness consent granted before a restore or import, so it can be used again. Browser session only.",
    input: z.object({ consentId: Id }).strict(),
    run: ({ store, principal }, a) =>
      revalidateConsent(store, a.consentId, principal.id),
  }),
  "yamakan.consent.revoke": define({
    scope: "consent:revoke",
    mutation: true,
    destructive: true,
    humanOnly: true,
    summary:
      "Revoke likeness consent and invalidate derived encodings. Browser session only.",
    input: z.object({ consentId: Id }).strict(),
    run: ({ store, principal, receipt }, a) =>
      revokeConsentRecord(
        store,
        a.consentId,
        Date.now(),
        principal.id,
        receipt,
      ),
  }),
  // A person's approvals of what leaves this computer and what uses a remote allowance
  // (MPR-204), for the person at the browser as consents are.
  "yamakan.gates.approve": define({
    scope: "consent:grant",
    mutation: true,
    humanOnly: true,
    summary:
      "Record a person's approval for a route to contact its host, or to use its allowance: for one account and purpose, until it expires or its limit is used up, and under the network settings as they are. Browser session only.",
    input: z
      .object({
        kind: GateKind,
        route: GateRoute,
        host: z
          .string()
          .min(1)
          .max(253)
          .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
        account: z.string().min(1).max(80),
        purpose: GatePurpose,
        ttlMs: z
          .number()
          .int()
          .min(GATE_LIMITS.ttlMsLeast)
          .max(GATE_LIMITS.ttlMsMost),
        limit: z
          .object({
            runs: z.number().int().min(1).max(GATE_LIMITS.runs),
            units: z.number().int().min(0).max(GATE_LIMITS.units),
          })
          .strict(),
        // What the person was shown of the network settings; other ones are refused.
        network: z
          .object({
            proxyConfigured: z.boolean(),
            certificateOverride: z.boolean(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    run: async (ctx, a) => {
      if (a.kind === "download")
        throw new CommandError(
          "CAPABILITY_UNAVAILABLE",
          "This build downloads nothing.",
        );
      if (!ctx.kaggle)
        throw new CommandError(
          "CAPABILITY_UNAVAILABLE",
          "This service was not set up to use that route.",
        );
      if (
        a.host !== GATE_ROUTES[a.route].host ||
        a.account !== ctx.kaggle.username
      )
        throw new CommandError(
          "VALIDATION",
          "An approval names the route's own host and the account it is set up with.",
        );
      const network = kaggleNetwork(process.env);
      if (a.network && canonicalJson(a.network) !== canonicalJson(network))
        throw new CommandError(
          "REVISION_CONFLICT",
          "The network settings are not those that were shown; look again.",
        );
      return approveGate(
        ctx.store,
        {
          ask: {
            kind: a.kind,
            route: a.route,
            host: a.host,
            account: a.account,
            purpose: a.purpose,
            network,
          },
          ttlMs: a.ttlMs,
          limit: a.limit,
          principalId: ctx.principal.id,
        },
        ctx.receipt,
      );
    },
  }),
  "yamakan.gates.list": define({
    scope: "consent:grant",
    mutation: false,
    humanOnly: true,
    summary:
      "List the newest approvals for contacting a route's host and using its allowance, each with how it stands and what is left of it, and what the route set up here would ask for. Browser session only.",
    input: z.object({}).strict(),
    run: ({ store, kaggle }) => ({
      ...listGateApprovals(store, kaggleNetwork(process.env)),
      route: kaggle
        ? {
            route: "kaggle" as const,
            host: GATE_ROUTES.kaggle.host,
            account: kaggle.username,
            network: kaggleNetwork(process.env),
            // The most that one run is counted as.
            run: {
              bytes: SCRIPT_BYTES,
              seconds: Math.max(
                0,
                ...offeredKaggleRecipes().map((r) => r.timeoutSeconds),
              ),
            },
            gates: (["egress", "spend"] as const).map((kind) =>
              gateState(store, kaggleAsk(kind, kaggle.username)),
            ),
          }
        : null,
    }),
  }),
  "yamakan.gates.revoke": define({
    scope: "consent:revoke",
    mutation: true,
    destructive: true,
    humanOnly: true,
    summary:
      "Revoke an approval, once and for good: it allows nothing more. Browser session only.",
    input: z.object({ approvalId: Id }).strict(),
    run: async ({ store, principal, receipt }, a) =>
      revokeGate(
        store,
        {
          approvalId: a.approvalId,
          principalId: principal.id,
          network: kaggleNetwork(process.env),
        },
        receipt,
      ),
  }),
  "yamakan.identity.encode": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Record an identity encoding only when matching unexpired consent exists.",
    input: z
      .object({
        characterId: z.string().min(1).max(80),
        // Consent to send is about where an image goes, not an encoding of anyone.
        purpose: ConsentPurposeSchema.exclude(["likeness-send"]),
        consentId: Id,
        provider: z.string().min(1).max(64),
        method: z.string().min(1).max(64),
        payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    run: ({ store, receipt }, a) =>
      recordEncoding(
        store,
        {
          characterId: a.characterId,
          purpose: a.purpose,
          consentId: a.consentId,
          provider: a.provider,
          method: a.method,
          payloadHash: a.payloadHash,
        },
        receipt,
      ),
  }),
  "yamakan.director.capability": define({
    scope: "project:read",
    mutation: false,
    summary: "Report Director availability and unsupported model stages.",
    input: z.object({}).strict(),
    run: () => directorCapability(),
  }),
  "yamakan.audio.transcribe": define({
    scope: "render:execute",
    mutation: false,
    summary:
      "Transcribe one project asset's sound (YU-070): checks the language (whisper.cpp's list) and the source (sound, at most an hour), then refuses with the plain reason while no recognizer is qualified here: no whisper.cpp runner or weights ship in this build. Never downloads or installs anything.",
    input: z
      .object({
        projectId: Id,
        assetId: Id,
        language: z.string().min(2).max(16),
      })
      .strict(),
    run: async (ctx, a) => {
      assertLanguage(a.language);
      const { asset, frameRate } = await ctx.store.assetFile(
        a.projectId,
        a.assetId,
      );
      assertTranscribable(asset, frameRate);
      const transcribe = (
        await discoverEngineCapabilities({
          modelRoot: ctx.modelRoot ?? null,
          verifyHashes: false,
        })
      ).find((d) => d.operation === "transcribe")!;
      // Even a pinned model would not run: the recognizer worker is not
      // implemented yet, so nothing is claimed to be recognized.
      throw new CommandError(
        "CAPABILITY_UNAVAILABLE",
        transcribe.capability.available
          ? "Transcription is not available in this build."
          : transcribe.message,
      );
    },
  }),
  "yamakan.engines.local": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report, read only, whether the ComfyUI this service was configured with answers, what it is, and whether it was started safely. It starts, installs and runs nothing. A healthy connection does not mean generation works; generationAvailable says that apart.",
    input: z.object({}).strict(),
    run: async (ctx) => {
      const generation = comfyGeneration();
      const answer = {
        generationAvailable: generation.available,
        generationReason: generation.reason,
      };
      return ctx.comfyUrl
        ? {
            configured: true as const,
            ...(await probeComfy(ctx.comfyUrl)),
            ...answer,
          }
        : { configured: false as const, ...answer };
    },
  }),
  // A person's generation. It runs only where this service was told to use their
  // Kaggle CLI: otherwise each refuses with the reason. An agent cannot start one.
  "yamakan.generation.start": define({
    scope: "project:write",
    mutation: true,
    humanOnly: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Start a generation with a qualified recipe, at the person's request, from a browser session only.",
    input: z
      .object({
        projectId: Id,
        recipeId: z.string().min(1).max(80),
        prompt: z.string().min(1).max(ENGINE_V2_LIMITS.promptChars).optional(),
        seed: z
          .number()
          .int()
          .nonnegative()
          .max(2 ** 32 - 1)
          .optional(),
        width: z.number().int().min(16).max(ENGINE_V2_LIMITS.dimension),
        height: z.number().int().min(16).max(ENGINE_V2_LIMITS.dimension),
        durationFrames: z.number().int().positive().max(14_400),
        firstFrameAssetId: Id.optional(),
        // With a still: the person's word that it shows no real person whose consent to
        // send it is not recorded.
        noUnconsentedPerson: z.literal(true).optional(),
        // The story shot its video is made for: bringing it in adds it to that shot's takes.
        target: z.object({ documentId: Id, shotId: Id }).strict().optional(),
        // The take of that shot it revises, and why, in the person's words (OA-5). What changed
        // is the service's to say.
        derivedFromTakeId: Id.optional(),
        revisionNote: z
          .string()
          .trim()
          .min(1)
          .max(TAKE_RECORD_LIMITS.revisionNote)
          .optional(),
      })
      .strict(),
    run: async (
      ctx,
      { recipeId, derivedFromTakeId, revisionNote, ...request },
    ) => {
      const generation = generationOf(ctx);
      const recipe = generation.recipes.find((r) => r.id === recipeId);
      if (!recipe)
        throw new CommandError("NOT_FOUND", "That recipe is not available.");
      const { target } = request;
      if (derivedFromTakeId !== undefined && !target)
        throw new CommandError(
          "VALIDATION",
          "A revision names the shot it is for.",
        );
      if (revisionNote !== undefined && derivedFromTakeId === undefined)
        throw new CommandError(
          "VALIDATION",
          "A revision note is of a run that revises a take.",
        );
      if (target)
        await assertGenerationTarget(ctx.store, { ...request, target });
      const derivedFrom =
        target && derivedFromTakeId !== undefined
          ? generationBase(
              ctx.store,
              request.projectId,
              target,
              derivedFromTakeId,
              revisionNote,
            )
          : undefined;
      return generation.service.start({
        ...request,
        recipe,
        ...(derivedFrom ? { derivedFrom } : {}),
      });
    },
  }),
  // What Yamakan carries and is offered under (MPR-209): read from the files in the tree.
  "yamakan.about.notices": define({
    scope: "project:read",
    mutation: false,
    summary:
      "List the third-party notices and licences Yamakan carries, with the source offer for its AGPL-3.0 modules; or, given one document's id from that list, return its text. Reads only the files listed when the service started.",
    input: z
      .object({ document: z.string().min(1).max(200).optional() })
      .strict(),
    run: async (ctx, a) => {
      const index = ctx.notices ?? (await checkoutNotices());
      if (a.document === undefined) {
        const { texts: _texts, ...listed } = index;
        return listed;
      }
      const found = readNotice(index, a.document);
      if (!found)
        throw new CommandError("NOT_FOUND", "There is no such notice.");
      return found;
    },
  }),
  // What a person can start here, if anything, and where it would run.
  "yamakan.generation.options": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report the models a person can start from here and where they run. Empty unless this service was told to use the person's Kaggle CLI.",
    input: z.object({}).strict(),
    run: (ctx) => {
      const { kaggle } = ctx;
      // Chosen by the report. Discovery decides the local route alone, so it is not asked here.
      return projectGenerationOptions(
        capabilityReport(ctx, []),
        kaggle
          ? {
              recipes: offeredKaggleRecipes(),
              modelOf: (r) => ({
                recipeId: r.id,
                name: r.name,
                operation: r.operation ?? ("textToVideo" as const),
                model: r.model,
                revision: r.revision,
                licence: r.licence,
                // What of it is not known (MPR-208).
                licenceOpen: kaggleLicence(r).open,
                // What a person reads of it before a run (MPR-209).
                licenceTerms: licenceTerms(
                  catalogOfferFor(r.id)!.entry.licence,
                ),
                width: r.width,
                height: r.height,
                frames: r.frames,
                fps: r.fps,
                steps: r.steps,
                expectedSeconds: r.expectedSeconds,
                timeoutSeconds: r.timeoutSeconds,
                notebook: notebookUrl(kaggle.username, r),
              }),
            }
          : null,
      );
    },
  }),
  "yamakan.generation.list": define({
    scope: "project:read",
    mutation: false,
    summary:
      "List a project's generations that a person has not finished with, newest first, including one started before the service restarted. Their prompts are part of the project's own record.",
    input: z.object({ projectId: Id }).strict(),
    run: (ctx, a) =>
      generationOf(ctx)
        .service.list(a.projectId)
        .map((g) => ({
          generationId: g.generationId,
          recipeId: g.recipe.id,
          prompt: g.prompt,
          seed: g.seed,
          startedAt: g.startedAt,
          state: g.state,
          uncertain: g.phase === "sending",
          stopped: g.cancelled,
          held: g.held === true,
          diagnostic: g.diagnostic,
          imported: g.imported,
          // For one that ended: when, and for one without a usable video, which kind of end, what
          // it may have used and what trying again takes.
          ...outcomeOf(g),
          // The shot it is made for, and whether its video became a take of it.
          target: g.target ?? null,
          take: g.take ?? null,
          // The project's media it was made from, as pinned before anything left.
          inputs: g.inputs,
        })),
  }),
  "yamakan.generation.dismiss": define({
    scope: "project:write",
    mutation: true,
    destructive: true,
    humanOnly: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Stop showing a generation a person has finished with. It says nothing to the engine, and what it made stays.",
    input: z.object({ generationId: Id }).strict(),
    run: (ctx, a) => {
      generationOf(ctx).service.dismiss(a.generationId);
      return { dismissed: true };
    },
  }),
  "yamakan.generation.status": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report a generation's state and, where the engine gives it, its progress.",
    input: z.object({ generationId: Id }).strict(),
    run: async (ctx, a) => {
      const { service } = generationOf(ctx);
      const status = await service.status(a.generationId);
      const row = service.row(a.generationId);
      return {
        ...status,
        target: row?.target ?? null,
        take: row?.take ?? null,
      };
    },
  }),
  "yamakan.generation.cancel": define({
    scope: "project:write",
    mutation: true,
    destructive: true,
    humanOnly: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Stop following a generation, and ask the engine to stop it where it can, from a browser session only.",
    input: z.object({ generationId: Id }).strict(),
    run: (ctx, a) => generationOf(ctx).service.cancel(a.generationId),
  }),
  "yamakan.generation.import": define({
    scope: "project:write",
    mutation: true,
    humanOnly: true,
    refusesRequestId: NO_REPLAY,
    summary:
      "Bring a finished generation's checked video into the project as an asset, with its lineage, from a browser session only. It reaches the timeline only when the person places it. One made for a story shot is also added to that shot's takes, as a new version of the story, which ends the project's undo history; when it cannot be, the answer says why, and bringing it in again tries again.",
    input: z.object({ generationId: Id }).strict(),
    run: async (ctx, a) => {
      const { service } = generationOf(ctx);
      const imported = await service.importResult(a.generationId);
      const row = service.row(a.generationId);
      if (!row?.target) return { ...imported, take: null };
      if (row.take?.appended) return { ...imported, take: row.take };
      const take = await appendGeneratedTake(
        ctx.store,
        { ...row, target: row.target },
        generationFacts(row),
        ctx.principal.id,
      );
      service.keepTake(a.generationId, take);
      return { ...imported, take };
    },
  }),
  "yamakan.prompt.search": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Search the local prompt library (offline): Yamakan-written prompt templates in English and Arabic, with named fields, by words in either language, category or kind. Lists the categories and the credit for YouMind's category list too.",
    input: PromptSearchSchema,
    run: (_ctx, a) => ({
      categories: PROMPT_CATEGORIES,
      credit: YOUMIND_TAXONOMY_SOURCE.credit,
      templates: searchPrompts(a),
    }),
  }),
  "yamakan.prompt.fill": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Fill a prompt library template's fields in English or Arabic and return the prompt text, ready for yamakan.generation.start. An empty or missing value takes the field's default.",
    input: PromptFillSchema,
    run: (_ctx, a) => {
      if (!promptTemplate(a.templateId))
        throw new CommandError(
          "NOT_FOUND",
          `There is no prompt template ${a.templateId}.`,
        );
      try {
        return fillPrompt(a);
      } catch (e) {
        throw new CommandError(
          "VALIDATION",
          e instanceof Error ? e.message : String(e),
        );
      }
    },
  }),
  "yamakan.prompt.savePresets": define({
    scope: "project:write",
    mutation: true,
    summary:
      "Save the project's prompt presets (prompts kept with the project, each from a library template or written freely; at most 50) as a new revision. One presets document per project; read it with yamakan.document.list and yamakan.document.get. Compare-and-swap on expectedRevision and expectedContentHash (null for the project's first).",
    input: z
      .object({
        projectId: Id,
        expectedRevision: z.number().int().nonnegative(),
        documentId: Id,
        expectedContentHash: Sha256Hex.nullable(),
        presets: PromptPresetsDocumentSchema,
      })
      .strict(),
    run: async ({ store, principal, receipt }, a) => {
      if (!creativeDocumentsEnabled())
        throw new CommandError("CAPABILITY_UNAVAILABLE", DOCUMENTS_OFF);
      // One presets document per project, checked under the write lock (after a replay is
      // answered from its receipt).
      const onlyOne = (documents: readonly { id: string; kind: string }[]) => {
        const other = documents.find(
          (d) => d.kind === "promptPresets" && d.id !== a.documentId,
        );
        if (other)
          throw new CommandError(
            "VALIDATION",
            `This project keeps its prompt presets in document ${other.id}; save to that one.`,
          );
      };
      const project = await store.commitDocument(
        {
          projectId: a.projectId,
          expectedRevision: a.expectedRevision,
          documentId: a.documentId,
          kind: "promptPresets",
          schemaVersion: 1,
          expectedContentHash: a.expectedContentHash,
          source: { bytes: Buffer.from(JSON.stringify(a.presets), "utf8") },
          principalId: principal.id,
          verify: (c) => onlyOne(c.documents),
        },
        receipt,
      );
      return {
        project,
        // Of this result's revision: a replay's may not be the head.
        document: store
          .listDocumentsAt(a.projectId, project.revision)
          .find((d) => d.id === a.documentId),
      };
    },
  }),
  "yamakan.engines.capabilities": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Report which generative operations could run here and, if not, the plain reason; and, as `report`, what each route can do with each model for each operation: supported, unsupported or unverified, with its source, date, limits and reasons (never downloads or installs).",
    input: z.object({}).strict(),
    run: async (ctx) => discoveredCapabilities(ctx),
  }),
  "yamakan.director.start": define({
    scope: "project:write",
    mutation: true,
    summary: "Start a Director run for a named pipeline manifest.",
    input: z
      .object({
        projectId: Id,
        pipelineName: z.string().min(1).max(80),
      })
      .strict(),
    run: ({ store, principal, receipt }, a) =>
      startDirectorRun(
        store,
        {
          projectId: a.projectId,
          pipelineName: a.pipelineName,
          principalId: principal.id,
        },
        receipt,
      ),
  }),
  "yamakan.director.importLegacy": define({
    scope: "consent:grant",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    humanOnly: true,
    summary:
      "Import the workspace's pre-database Director files (runs by existing project id, consents, encodings) once; originals are kept, approvals must be given again and consents revalidated. Browser session only.",
    input: z.object({}).strict(),
    run: ({ store }) => importLegacyDirector(store),
  }),
  "yamakan.director.advance": define({
    scope: "project:write",
    mutation: true,
    summary: "Write a stage receipt (gates on prerequisites and approvals).",
    input: z
      .object({
        runId: Id,
        stage: z.string().min(1).max(80),
        status: z.enum([
          "pending",
          "in_progress",
          "awaiting_human",
          "completed",
          "failed",
        ]),
        outputHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullable(),
        // Compare-and-swap on the run's version (from start, next or open).
        expectedVersion: z.number().int().positive().optional(),
      })
      .strict(),
    run: async (ctx, a) => {
      const { store, principal, receipt } = ctx;
      // A record stage of a production run (MPR-301) is bound only to the record this command
      // computes now: the route plan, or the manifest of an export of the current cut.
      const run = await loadRun(store, a.runId);
      let kind: string | undefined;
      try {
        kind = builtinManifest(run.pipelineName).stages.find(
          (st) => st.name === a.stage,
        )?.output_kind;
      } catch {
        kind = undefined;
      }
      let recordHash: string | undefined;
      let recordCut: string | undefined;
      if (kind === "routePlan") {
        const out = await routePlanOutput(ctx, run.projectId);
        recordHash = out.ready ? out.outputHash : undefined;
      } else if (kind === "exportManifest" && a.outputHash) {
        const out = await exportManifestOutput(
          ctx,
          run.projectId,
          a.outputHash,
        );
        recordHash = out.ready ? out.outputHash : undefined;
        // The cut it was made from, checked against the head again inside the transaction.
        recordCut = out.ready ? out.cut : undefined;
      }
      return advanceStage(
        store,
        {
          runId: a.runId,
          stage: a.stage,
          status: a.status,
          outputHash: a.outputHash,
          recordHash,
          recordCut,
          expectedVersion: a.expectedVersion,
          principalId: principal.id,
        },
        receipt,
      );
    },
  }),
  // MPR-301: the hash a stage's output has now, for a page or an agent to pass to advance or
  // approve; or why it is not ready. Reads only.
  "yamakan.director.stageOutput": define({
    scope: "project:read",
    mutation: false,
    summary:
      "A Director run stage's output as the project holds it now: its kind, whether it is ready, the hash to pass to yamakan.director.advance or approve, and otherwise the problems (by code) that keep it from being ready. Nothing is started.",
    input: z.object({ runId: Id, stage: z.string().min(1).max(80) }).strict(),
    run: async (ctx, a) => {
      const run = await loadRun(ctx.store, a.runId);
      const manifest = builtinManifest(run.pipelineName);
      const stage = manifest.stages.find((st) => st.name === a.stage);
      if (!stage)
        throw new CommandError(
          "VALIDATION",
          `Unknown stage ${a.stage} in pipeline ${manifest.name}.`,
        );
      const kind = stage.output_kind ?? null;
      const out: StageOutput =
        kind === null
          ? { ready: false, problems: [] }
          : isSectionKind(kind)
            ? sectionOutput(
                kind,
                ctx.store.read((db) =>
                  sectionContext(db, ctx.store, run.projectId),
                ),
              )
            : kind === "routePlan"
              ? await routePlanOutput(ctx, run.projectId)
              : await exportManifestOutput(ctx, run.projectId, null);
      return {
        format: "yamakan.stage-output" as const,
        formatVersion: 1 as const,
        runId: run.id,
        stage: a.stage,
        outputKind: kind,
        ready: out.ready,
        outputHash: out.ready ? out.outputHash : null,
        problems: out.ready ? [] : out.problems,
      };
    },
  }),
  "yamakan.director.approve": define({
    scope: "director:approve",
    mutation: true,
    humanOnly: true,
    summary:
      "Human approval bound to a stage output hash and expiry. Browser session only.",
    input: z
      .object({
        runId: Id,
        stage: z.string().min(1).max(80),
        outputHash: z.string().regex(/^[a-f0-9]{64}$/),
        ttlMs: z
          .number()
          .int()
          .positive()
          .max(30 * 24 * 60 * 60 * 1000),
        // The run version the human reviewed: a run that moved since is a
        // conflict, never approved blind.
        expectedVersion: z.number().int().positive(),
      })
      .strict(),
    run: ({ store, principal, receipt }, a) =>
      approveStage(
        store,
        {
          runId: a.runId,
          stage: a.stage,
          outputHash: a.outputHash,
          ttlMs: a.ttlMs,
          expectedVersion: a.expectedVersion,
          principalId: principal.id,
        },
        receipt,
      ),
  }),
  "yamakan.progress.read": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read one project's committed progress as a bounded, versioned view with a cursor; jobs appear with job:read.",
    input: z
      .object({
        projectId: Id,
        // The cursor of an earlier read: an unchanged view says only that.
        after: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict(),
    run: ({ store, principal }, a) =>
      readProgress(
        store,
        {
          principalId: principal.id,
          jobsVisible: principal.scopes.has("job:read"),
        },
        a,
      ),
  }),
  "yamakan.handoff.read": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read a bounded handoff: revision, story and reference hashes, latest attempt and next action. It grants nothing.",
    input: z.object({ projectId: Id }).strict(),
    run: ({ store }, a) => readHandoff(store, a.projectId),
  }),
  "yamakan.handoff.check": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Check whether a handoff still describes its project, and what moved. It grants nothing.",
    input: z.object({ handoff: HandoffSchema }).strict(),
    run: ({ store }, a) => checkHandoff(store, a.handoff),
  }),
  "yamakan.director.next": define({
    scope: "project:read",
    mutation: false,
    summary: "Return the next Director stage, blocked reasons, or done.",
    input: z.object({ runId: Id }).strict(),
    run: ({ store }, a) => directorNext(store, a.runId),
  }),
  // MPR-502: committed project revisions after a cursor, page by page.
  "yamakan.events.read": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read committed project revisions after a cursor, in order: up to limit (at most 200) events, scanning at most 5000. Pass next back as after to continue; more is false only at the end. epoch is the workspace's: a different one (after a restore) sets reset and starts from the beginning.",
    input: z
      .object({
        after: z.number().int().min(0).optional(),
        epoch: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(EVENT_LIMITS.page).optional(),
        projectId: Id.optional(),
      })
      .strict(),
    run: ({ store }, a) => {
      const epoch = store.workspaceEpoch();
      const reset = a.epoch !== undefined && a.epoch !== epoch;
      const page = store.eventsPage({
        after: reset ? 0 : a.after,
        projectId: a.projectId,
        limit: a.limit,
      });
      return {
        format: "yamakan.events" as const,
        formatVersion: 1 as const,
        epoch,
        reset,
        events: page.events.map((e) => ({
          eventId: e.eventId,
          kind: "revision" as const,
          projectId: e.projectId,
          revision: e.revision,
          operation: e.operation,
        })),
        next: page.next,
        more: page.more,
      };
    },
  }),
  "yamakan.director.contract": define({
    scope: "project:read",
    mutation: false,
    summary:
      "A pipeline's stage contract: its stages in order, what each needs and makes, where a person approves, which commands serve each stage, the limits as this build holds them, and the rules that always apply. Reads no project.",
    input: z.object({ pipelineName: z.string().min(1).max(80) }).strict(),
    run: (_ctx, a): StageContract =>
      stageContract(a.pipelineName, (operation: string): boolean =>
        Object.hasOwn(commands as object, operation),
      ),
  }),
  // Where each stage of a run stands, recomputed from the project now: a stage whose section
  // changed since it was completed or approved reads as failed, its approval gone.
  "yamakan.director.run": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read a Director run: each stage's status, whether a person approved it and when that approval expires, and its output hash, as the project is now.",
    input: z.object({ runId: Id }).strict(),
    run: async ({ store }, a) => {
      const run = await loadRun(store, a.runId);
      return {
        id: run.id,
        projectId: run.projectId,
        pipelineName: run.pipelineName,
        version: run.version,
        stages: run.receipts.map((r) => ({
          stage: r.stage,
          status: r.status,
          humanApproved: r.humanApproved,
          approvalExpiresAtMs: r.approvalExpiresAtMs,
          outputHash: r.outputHash,
        })),
      };
    },
  }),
  "yamakan.flow.snapshot": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Read-only Flow projection of a Director run (or builtin manifest): each stage's status, what it needs and produces, its output as the project holds it now and whether its approval stands, expired or no longer matches the project. With projectId and pipelineName, the newest run of that pipeline in that project. Issues no commands.",
    input: z
      .object({
        pipelineName: z.string().min(1).max(80).optional(),
        runId: Id.optional(),
        projectId: Id.optional(),
      })
      .strict(),
    run: async ({ store }, a) => {
      if (!FLOW_ENABLED)
        throw new CommandError(
          "CAPABILITY_UNAVAILABLE",
          "Flow view is disabled.",
        );
      if (a.projectId && !a.runId && !a.pipelineName)
        throw new CommandError(
          "VALIDATION",
          "A project's plan is read for a named pipeline: give pipelineName with projectId.",
        );
      const nowMs = Date.now();
      const runId =
        a.runId ??
        (a.projectId && a.pipelineName
          ? await latestRunId(store, a.projectId, a.pipelineName)
          : null);
      // The run, the approvals it dropped, the head its section stages read and each section's
      // output, in one read; nothing is hashed twice.
      const view = runId
        ? await loadRunView(store, runId, { sections: true })
        : null;
      if (view && a.pipelineName && a.pipelineName !== view.run.pipelineName)
        throw new CommandError(
          "VALIDATION",
          "The run belongs to another pipeline.",
        );
      if (view && a.projectId && a.projectId !== view.run.projectId)
        throw new CommandError(
          "VALIDATION",
          "The run belongs to another project.",
        );
      const manifest = builtinManifest(
        view?.run.pipelineName ?? a.pipelineName ?? "framework-smoke",
      );
      const reading: FlowReading = {
        nowMs,
        next: null,
        projectId: a.projectId ?? null,
      };
      if (view) {
        reading.next = nextStage(manifest, view.run, nowMs);
        reading.approvals = view.approvals;
        const story =
          view.sections?.stories.length === 1
            ? view.sections.stories[0].story
            : null;
        reading.outputs = {};
        for (const st of manifest.stages) {
          const kind = st.output_kind;
          if (!kind || !isSectionKind(kind)) continue;
          const out = view.outputs.get(kind);
          if (!out) continue;
          // The shot list's envelope, counted from the story it was read from.
          const shots =
            kind === "shotList" && out.ready && story
              ? story.scenes.flatMap((sc) => sc.shots)
              : null;
          reading.outputs[st.name] = {
            ready: out.ready,
            outputHash: out.ready ? out.outputHash : null,
            problems: out.ready ? [] : out.problems,
            summary: shots
              ? {
                  shots: shots.length,
                  totalDurationTicks: shots.reduce(
                    (n, shot) => n + shot.durationTicks,
                    0,
                  ),
                }
              : null,
          };
        }
      }
      return flowSnapshot(manifest, view?.run ?? null, reading);
    },
  }),
  "yamakan.quality.capability": define({
    scope: "project:read",
    mutation: false,
    summary: "Report Quality Lab availability (QUALITY_LAB_ENABLED gate).",
    input: z.object({}).strict(),
    run: () => qualityLabCapability(),
  }),
  "yamakan.quality.compare": define({
    scope: "project:read",
    mutation: false,
    summary:
      "Summarize a blinded Quality Lab comparison (reproducible content hash).",
    input: z
      .object({
        comparison: QualityComparisonSchema,
      })
      .strict(),
    run: (_ctx, a) => summarizeBlindedComparison(a.comparison),
  }),
  "yamakan.router.explain": define({
    scope: "project:read",
    mutation: false,
    summary:
      "For one operation (and optionally an output size, input roles and controls), the routes this service could use, in a fixed order (local first, then measured time, then route and recipe), and a reason for each it leaves out; from the capability report, starting nothing. Paid and hosted providers stay off; region and budget are accepted and not applied.",
    input: RouterExplainRequestSchema,
    run: async (ctx, a) =>
      explainRoutes(a, (await discoveredCapabilities(ctx)).report),
  }),
  "yamakan.lineage.evaluate": define({
    scope: "project:read",
    mutation: false,
    summary: "Evaluate review lineage independence (concepts only).",
    input: z
      .object({
        author: z
          .object({
            model_family: z.string().min(1).max(64),
            provider_identity: z.string().min(1).max(128).nullable(),
            context_digest: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
        reviewer: z
          .object({
            model_family: z.string().min(1).max(64),
            provider_identity: z.string().min(1).max(128).nullable(),
            context_digest: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      })
      .strict(),
    run: (_ctx, a) =>
      evaluateReviewIndependenceV1(
        a.author as ReviewLineageV1,
        a.reviewer as ReviewLineageV1,
      ),
  }),
  "yamakan.agent.create": define({
    scope: "agent:create",
    mutation: true,
    refusesRequestId: NO_REPLAY,
    humanOnly: true,
    summary:
      "Create a scoped agent token (shown once). Requires the browser session.",
    input: z
      .object({
        label: z.string().min(1).max(80).optional(),
        scopes: z.array(z.enum(Scopes)).min(1).max(Scopes.length),
        // Chosen by the person; without it the token works until revoked, as before.
        expiresInDays: z.number().int().min(1).max(366).optional(),
        // Direct by default; a propose-only token files proposals and changes nothing itself.
        mode: z.enum(["direct", "proposeOnly"]).optional(),
      })
      .strict(),
    run: ({ store }, a) => {
      const scopes = new Set(a.scopes) as ReadonlySet<Scope>;
      assertAgentScopeCeiling(scopes);
      return store.createAgentToken(
        scopes,
        a.label,
        a.expiresInDays,
        undefined,
        a.mode,
      );
    },
  }),
  "yamakan.agent.list": define({
    scope: "agent:revoke",
    mutation: false,
    humanOnly: true,
    summary:
      "List this workspace's agent tokens (id, label, scopes, created, ends, revoked, active), never the tokens themselves. Requires the browser session.",
    input: z.object({}).strict(),
    run: ({ store }) => store.listAgentTokens(),
  }),
  "yamakan.agent.revoke": define({
    scope: "agent:revoke",
    mutation: true,
    destructive: true,
    refusesRequestId: NO_REPLAY,
    humanOnly: true,
    summary: "Revoke an agent token. Requires the browser session.",
    input: z
      .object({ agentId: z.string().regex(/^agent:[0-9a-f-]{36}$/) })
      .strict(),
    run: ({ store }, a) => store.revokeAgentToken(a.agentId),
  }),
};

export type Operation = keyof typeof commands;
export type OperationInput<O extends Operation> = z.input<
  (typeof commands)[O]["input"]
>;
export type OperationResult<O extends Operation> = Awaited<
  ReturnType<(typeof commands)[O]["run"]>
>;

// Pre-Yamakan clients used the darzain.* names; they remain accepted aliases.
const LEGACY_PREFIX = "darzain.";
/**
 * Names a command had before it took a Yamakan name of its own (2026-11-30): a call by one is the
 * command it names, so a client or agent that still uses it keeps working. Deprecated: no
 * first-party code calls them, the catalog lists them beside their command, and each is removed
 * no earlier than the first public release after a release that says so in its notes.
 */
export const DEPRECATED_ALIASES: Readonly<Record<string, Operation>> =
  Object.freeze({
    "yamakan.engines.comfyui": "yamakan.engines.local",
    "yamakan.blender.capability": "yamakan.cinema.renderCapability",
    "yamakan.blender.render": "yamakan.cinema.render",
    "yamakan.blender.track": "yamakan.cinema.track",
  });
const aliasesOf = (name: string) =>
  Object.keys(DEPRECATED_ALIASES).filter(
    (alias) => DEPRECATED_ALIASES[alias] === name,
  );
export function resolveOperation(name: unknown): Operation {
  if (typeof name !== "string" || name.length > 80)
    throw new CommandError("VALIDATION", "Unknown operation.");
  const prefixed = name.startsWith(LEGACY_PREFIX)
    ? `yamakan.${name.slice(LEGACY_PREFIX.length)}`
    : name;
  const canonical = Object.hasOwn(DEPRECATED_ALIASES, prefixed)
    ? DEPRECATED_ALIASES[prefixed]!
    : prefixed;
  if (!Object.hasOwn(commands, canonical))
    throw new CommandError("VALIDATION", "Unknown operation.");
  return canonical as Operation;
}

// Who may call a command: the one rule of the gate (authorize) and of what is shown (catalogFor).
export const mayCall = (
  principal: Principal,
  definition: { scope: Scope; humanOnly?: boolean },
) =>
  (!definition.humanOnly || principal.id === "browser-ui") &&
  principal.scopes.has(definition.scope);

// What a propose-only agent may still change: its proposals, filed and discarded (MPR-303).
const PROPOSE_ONLY_MUTATIONS: ReadonlySet<string> = new Set([
  "yamakan.proposal.create",
  "yamakan.proposal.discard",
]);
export const PROPOSE_ONLY_REFUSAL = "This agent may only propose changes.";
// Whether a propose-only agent is refused a command: every mutation but its proposals, and every
// command of the render:execute scope (some start or stop work without being marked mutations).
// A mode this build does not know (a forged or damaged principal): it may do nothing.
export const INVALID_MODE_REFUSAL =
  "This agent token's mode is not one this version knows, so it may do nothing; revoke it and make another.";
export const modeInvalid = (principal: Principal) =>
  principal.mode !== undefined &&
  principal.mode !== "direct" &&
  principal.mode !== "proposeOnly";
export const proposeOnlyRefuses = (
  principal: Principal,
  name: string,
  definition: { mutation: boolean; scope: Scope },
) =>
  modeInvalid(principal) ||
  (principal.mode === "proposeOnly" &&
    ((definition.mutation && !PROPOSE_ONLY_MUTATIONS.has(name)) ||
      definition.scope === "render:execute"));

export function authorize(principal: Principal, operation: Operation) {
  const command = commands[operation] as Definition<z.ZodType, unknown>;
  // A propose-only agent changes nothing itself, and starts or stops no work: every mutation but
  // its proposals, and every command of the render:execute scope (some start or stop work without
  // being marked mutations). Write routes that are not commands authorize against a mutation.
  if (modeInvalid(principal))
    throw new CommandError("SCOPE_DENIED", INVALID_MODE_REFUSAL);
  if (proposeOnlyRefuses(principal, operation, command))
    throw new CommandError("SCOPE_DENIED", PROPOSE_ONLY_REFUSAL);
  if (mayCall(principal, command)) return;
  if (command.humanOnly && principal.id !== "browser-ui")
    throw new CommandError(
      "SCOPE_DENIED",
      "This command requires the browser session.",
    );
  throw new CommandError(
    "SCOPE_DENIED",
    `Principal ${principal.id} lacks scope ${command.scope}.`,
  );
}

export async function execute(
  ctx: CommandContext,
  name: unknown,
  parameters: unknown,
) {
  const operation = resolveOperation(name);
  authorize(ctx.principal, operation);
  const command = commands[operation] as Definition<z.ZodType, unknown>;
  const input = command.input.parse(parameters ?? {});
  if (command.refusesRequestId && ctx.requestId)
    throw new CommandError("VALIDATION", command.refusesRequestId);
  // A mutation with a request ID is replayable: the same ID and input return
  // the original result; the same ID with different input is rejected.
  const receipt =
    command.mutation && ctx.requestId
      ? {
          principalId: ctx.principal.id,
          requestId: ctx.requestId,
          digest: sha256Hex(
            canonicalJson({
              apiVersion: API_VERSION,
              format: SNAPSHOT_FORMAT,
              operation,
              input,
            }),
          ),
        }
      : undefined;
  return {
    operation,
    result: await actingPrincipal.run(ctx.principal.id, () =>
      command.run({ ...ctx, receipt }, input),
    ),
  };
}

// What a request id does: a mutation's is replayed from its receipt or refused; a read keeps none.
const requestIdOf = (c: { mutation: boolean; refusesRequestId?: string }) =>
  !c.mutation ? "none" : c.refusesRequestId ? "refused" : "replayed";

export function catalog() {
  return (
    Object.entries(commands) as [Operation, Definition<z.ZodType, unknown>][]
  ).map(([name, c]) => ({
    name,
    scope: c.scope,
    mutation: c.mutation,
    humanOnly: c.humanOnly === true,
    destructive: c.destructive === true,
    requestId: requestIdOf(c),
    summary: c.summary,
    legacyAlias: name.replace(/^yamakan\./, LEGACY_PREFIX),
    // Its earlier names, still accepted, deprecated.
    deprecatedAliases: aliasesOf(name),
    inputSchema: z.toJSONSchema(c.input),
  }));
}

/** What a principal may call, and the name of each command it may not, with why. */
export function catalogFor(principal: Principal) {
  const tools: ReturnType<typeof catalog> = [];
  const withheld: {
    name: Operation;
    reason: "scope" | "browser-only" | "propose-only" | "invalid-mode";
    deprecatedAliases: string[];
  }[] = [];
  for (const c of catalog())
    if (mayCall(principal, c) && !proposeOnlyRefuses(principal, c.name, c))
      tools.push(c);
    else
      withheld.push({
        name: c.name,
        // Its earlier names, refused as it is.
        deprecatedAliases: c.deprecatedAliases,
        // As authorize says it: who must call comes before what they hold.
        reason: modeInvalid(principal)
          ? "invalid-mode"
          : c.humanOnly && principal.id !== "browser-ui"
            ? "browser-only"
            : mayCall(principal, c)
              ? "propose-only"
              : "scope",
      });
  return { tools, withheld };
}

// A caption track of the current revision (YU-024).
function readCaptions(
  store: ProjectStore,
  projectId: string,
  documentId: string,
): CaptionDocument {
  const { ref, bytes } = store.getDocument(projectId, documentId);
  if (ref.kind !== "captions")
    throw new CommandError(
      "VALIDATION",
      "This document is not a caption track.",
    );
  // A stored track that no longer reads is damage, not a client error.
  return storedCaptions(ref.contentHash, () => bytes);
}

// An edited track. A retry of a committed request starts from the track it
// first edited, not the head, so it rebuilds the same content and replays. If
// that fails, this is not that request, and the caller's hash may name any
// track, so the refusal says only that.
async function editedCaptions(
  store: ProjectStore,
  receipt: RequestReceipt | undefined,
  a: { projectId: string; documentId: string; expectedContentHash: string },
  edit: (current: CaptionDocument) => CaptionDocument,
): Promise<CaptionDocument> {
  if (!receipt || !store.hasCommittedRequest(receipt, a.projectId))
    return edit(readCaptions(store, a.projectId, a.documentId));
  try {
    const doc = edit(
      storedCaptions(a.expectedContentHash, () =>
        store.documentBytes({
          id: a.documentId,
          kind: "captions",
          schemaVersion: DOCUMENT_SCHEMA_VERSIONS.captions,
          contentHash: a.expectedContentHash,
        }),
      ),
    );
    await assertBurnInGlyphs(doc);
    return doc;
  } catch (e) {
    if (!(e instanceof CommandError || e instanceof z.ZodError)) throw e;
    // The service cannot answer right now; that says nothing about the request.
    if (
      e instanceof CommandError &&
      (e.code === "BUSY" || e.code === "CAPABILITY_UNAVAILABLE")
    )
      throw e;
    throw new CommandError(
      "IDEMPOTENCY_MISMATCH",
      "Request ID was already used for a different request.",
    );
  }
}

// Commits a caption track as a new revision (compare-and-swap on the
// revision and the track's content hash).
async function commitCaptions(
  store: ProjectStore,
  principalId: string,
  receipt: RequestReceipt | undefined,
  a: {
    projectId: string;
    expectedRevision: number;
    documentId: string;
    expectedContentHash: string | null;
  },
  doc: CaptionDocument,
) {
  // A burned-in track must be drawable with the pinned font (named cue).
  await assertBurnInGlyphs(doc);
  const project = await store.commitDocument(
    {
      projectId: a.projectId,
      expectedRevision: a.expectedRevision,
      documentId: a.documentId,
      kind: "captions",
      schemaVersion: 1,
      expectedContentHash: a.expectedContentHash,
      source: { bytes: Buffer.from(JSON.stringify(doc), "utf8") },
      principalId,
    },
    receipt,
  );
  return {
    project,
    // Of this result's revision: a replay's may not be the head.
    document: store
      .listDocumentsAt(a.projectId, project.revision)
      .find((d) => d.id === a.documentId),
  };
}
