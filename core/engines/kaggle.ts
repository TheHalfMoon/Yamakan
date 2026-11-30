// Video on the person's own free Kaggle GPU, through the Kaggle CLI they already set
// up. A person starts each run; only its prompt and seed leave this machine, and a first
// frame where a qualified recipe takes one, for their private notebook, inside the run's
// brief, where it stays in the notebook's history. Yamakan never reads their token, and no
// weights come here. A push replaces what "latest" means on Kaggle, so a result
// counts only if its receipt names this run.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CommandError } from "../command/errors.ts";
import { RESOURCE_POLICY } from "../command/policy.ts";
import {
  ENGINE_CONTRACT_V2,
  ENGINE_V2_LIMITS,
  EngineRequestV2Schema,
  Operation,
  constraintsHash,
  diagnostic,
  engineReport,
  refusal,
  type Artifact,
  type CapabilityV2,
  type Constraints,
  type AssetRef,
  type EngineAdapterV2,
  type EngineReport,
  type FailureClass,
  type EngineContextV2,
  type EngineRequestV2,
  type ExecutionStatus,
} from "./contract-v2.ts";
import { refusedSubmit } from "./failures.ts";
import type { GenerationLedger, GenerationRecipe } from "./generation.ts";
import type { GateNetwork } from "../gates.ts";
import type { RecipeFacts } from "../take-record.ts";
import { catalogOfferFor } from "./catalog.ts";
import { cleanImage, imageWithin } from "./clean-image.ts";
import { recipeLicence } from "./licence.ts";

export type KaggleRecipe = {
  id: string;
  name: string;
  model: string;
  revision: string;
  // What the catalog has for it.
  licence: string;
  // Offered from the page only once its own run from the page has been tested.
  offered: boolean;
  // Text to video unless it says otherwise.
  operation?: "imageToVideo";
  // Fixed by its script, and what has really been run.
  width: number;
  height: number;
  frames: number;
  fps: number;
  steps: number;
  // Kaggle stops a run after this long, whatever Yamakan does.
  timeoutSeconds: number;
  // Loading and generating, from a real run.
  expectedSeconds: number;
  folder: string;
  slug: string;
  output: string;
};

const licenceName = (recipeId: string) =>
  licenceOf(recipeId)?.weights.name ?? "";
const licenceOf = (recipeId: string) =>
  catalogOfferFor(recipeId)?.entry.licence ?? null;

export const KAGGLE_RECIPES: readonly KaggleRecipe[] = Object.freeze([
  {
    id: "kaggle-wan22-ti2v-5b",
    name: "Wan2.2-TI2V-5B",
    model: "Wan-AI/Wan2.2-TI2V-5B-Diffusers",
    revision: "b8fff7315c768468a5333511427288870b2e9635",
    licence: licenceName("kaggle-wan22-ti2v-5b"),
    // Withdrawn on 2026-11-29: its licence's output use is read as a limit (MPR-208).
    offered: false,
    width: 704,
    height: 480,
    frames: 81,
    fps: 24,
    steps: 30,
    timeoutSeconds: 3600,
    expectedSeconds: 1132,
    folder: "wan22-ti2v-5b",
    slug: "yamakan-run-wan22-ti2v-5b",
    output: "wan-video.mp4",
  },
  {
    // Its own script and notebook, so that nothing here touches the text script's bytes.
    // Its time is the text run's, since the page has one entry for this model. Its real runs
    // took about 1,150 seconds: see docs/evidence/ultimate/first-ai-video.md.
    // Offered since its own runs from Yamakan passed, from a real photograph too, on
    // 2026-11-08, for pictures that show no real person whose consent to send is not recorded.
    id: "kaggle-wan22-ti2v-5b-first-frame",
    name: "Wan2.2-TI2V-5B, from a first frame",
    model: "Wan-AI/Wan2.2-TI2V-5B-Diffusers",
    revision: "b8fff7315c768468a5333511427288870b2e9635",
    licence: licenceName("kaggle-wan22-ti2v-5b-first-frame"),
    // Withdrawn on 2026-11-29: its licence's output use is read as a limit (MPR-208).
    offered: false,
    operation: "imageToVideo",
    width: 704,
    height: 480,
    frames: 81,
    fps: 24,
    steps: 30,
    timeoutSeconds: 3600,
    expectedSeconds: 1132,
    folder: "wan22-ti2v-5b-first-frame",
    slug: "yamakan-run-wan22-ti2v-5b-first-frame",
    output: "wan-first-frame-video.mp4",
  },
  {
    // Offered since its own run from Yamakan passed on 2026-11-07: see
    // docs/evidence/ultimate/first-ai-video.md.
    id: "kaggle-cogvideox-2b",
    name: "CogVideoX-2b",
    model: "zai-org/CogVideoX-2b",
    revision: "1137dacfc2c9c012bed6a0793f4ecf2ca8e7ba01",
    licence: licenceName("kaggle-cogvideox-2b"),
    offered: true,
    width: 720,
    height: 480,
    frames: 49,
    fps: 8,
    steps: 50,
    timeoutSeconds: 3600,
    expectedSeconds: 1125,
    folder: "cogvideox-2b",
    slug: "yamakan-run-cogvideox-2b",
    output: "first-video.mp4",
  },
]);

const SCRIPTS = fileURLToPath(
  new URL("../../scripts/kaggle/", import.meta.url),
);
const scriptOf = (r: KaggleRecipe) => path.join(SCRIPTS, r.folder, "run.py");
// The one line of a script that a run's prompt and seed replace.
const BRIEF_LINE = "BRIEF = {}  # yamakan:brief";
const FOLDER_PREFIX = "yamakan-kaggle-work-";
const RECEIPT_BYTES = 1024 * 1024;
// A few seconds of video are a few megabytes: one larger than this is not read or brought in.
export const VIDEO_BYTES = 512 * 1024 * 1024;
// The most of a person's picture this will read. What goes is made anew from it, to fit below.
export const FIRST_FRAME_BYTES = 4 * 1024 * 1024;
// The largest script real Kaggle was seen to take on 2026-11-07. It refused 1,062,500 bytes, with
// a bare 400. Kept to what was seen: nothing says the limit is any higher.
export const SCRIPT_BYTES = 1_000_000;
// The image is base64 inside a brief that is base64: each four bytes hold three, twice. The 16 is
// what padding can add. Past this, a picture cannot go in a script this long.
export const imageRoom = (scriptBytes: number) =>
  Math.floor(((SCRIPT_BYTES - scriptBytes - 16) * 9) / 16);
// A virus scanner can hold a file for a moment, and these can hold a person's picture.
const HELD_FOR_A_MOMENT = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 200,
};
const PULLED_SCRIPT = "script.py";
const TOO_MUCH_TO_SEND =
  "This run's prompt and image together are more than Kaggle accepts, so nothing was sent.";

const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

/** What is known of a recipe's licence, and whether that lets it be offered here (MPR-208). */
export const kaggleLicence = (
  { id, model, revision }: Pick<KaggleRecipe, "id" | "model" | "revision">,
  blockOf: (recipeId: string) => unknown = licenceOf,
) =>
  recipeLicence({ recipeId: id, model, revision }, blockOf(id), {
    run: "hosted",
  });

export const offeredKaggleRecipes = (
  blockOf: (recipeId: string) => unknown = licenceOf,
  // Tests only: recipes to treat as offered.
  alsoOffered: readonly string[] = [],
) =>
  KAGGLE_RECIPES.filter(
    (r) =>
      (r.offered || alsoOffered.includes(r.id)) &&
      kaggleLicence(r, blockOf).offered &&
      existsSync(scriptOf(r)),
  );

/**
 * What this build knows of a run's recipe, if it is one of these at this model version. Its
 * frame rate and steps are in its script, so they are known only of this build's own.
 */
export function kaggleRecipeFacts(
  recipe: Pick<GenerationRecipe, "id" | "hash" | "modelManifestHash">,
): RecipeFacts | null {
  const r = KAGGLE_RECIPES.find((x) => x.id === recipe.id);
  if (!r || sha256(`${r.model}@${r.revision}`) !== recipe.modelManifestHash)
    return null;
  const sameScript =
    existsSync(scriptOf(r)) &&
    sha256(readFileSync(scriptOf(r))) === recipe.hash;
  return {
    route: "kaggle",
    model: { id: r.model, revision: r.revision, licence: r.licence || null },
    fps: sameScript ? r.fps : null,
    steps: sameScript ? r.steps : null,
  };
}

/** The longest a run of this recipe may take on Kaggle, which is the most it may use of it. */
export const kaggleTimeout = (recipeId: string) => {
  const recipe = KAGGLE_RECIPES.find((r) => r.id === recipeId);
  if (!recipe)
    throw new CommandError("VALIDATION", "That recipe is not known here.");
  return recipe.timeoutSeconds;
};
/** A recipe as a run names it, offered or not: what a run of it already made is recorded by. */
export const kaggleRecipeOf = (r: KaggleRecipe): GenerationRecipe => ({
  id: r.id,
  hash: sha256(readFileSync(scriptOf(r))),
  operation: r.operation ?? ("textToVideo" as const),
  modelManifestHash: sha256(`${r.model}@${r.revision}`),
});
export function kaggleRecipes(tests?: KaggleTestOffer): GenerationRecipe[] {
  return offeredKaggleRecipes(tests?.licenceOf, tests?.alsoOffered).map(
    kaggleRecipeOf,
  );
}
/** Tests only: recipes to treat as offered, and the licence blocks to judge them by. */
export type KaggleTestOffer = {
  alsoOffered: readonly string[];
  licenceOf: (recipeId: string) => unknown;
};

// The script as this run sends it. The brief travels as base64 of JSON, so nothing
// in a prompt can become Python.
export function scriptWithBrief(
  script: string,
  brief: {
    prompt: string;
    seed: number;
    runId: string;
    firstFrame?: { data: string; mediaType: string; sha256: string };
  },
) {
  const lines = script.split("\n");
  const at = lines.findIndex((l) => l.trimEnd() === BRIEF_LINE);
  if (at < 0) throw new Error("This script takes no brief.");
  const encoded = Buffer.from(JSON.stringify(brief), "utf8").toString("base64");
  lines[at] =
    `BRIEF = __import__("json").loads(__import__("base64").b64decode("${encoded}"))`;
  return lines.join("\n");
}

export type KaggleCli = {
  (
    args: string[],
    timeoutMs: number,
    // Stops the CLI (a download growing past what a run makes).
    signal?: AbortSignal,
  ): Promise<{ stdout: string }>;
  // Throws while nothing may be contacted (MPR-204): asked before every start of the CLI, and by
  // a send before it writes anything.
  mayConnect?: () => void;
};
// What the CLI was not started for, so that it is never taken for an answer of it.
const refusedByGate = new WeakSet<object>();
const gateClosed = (e: unknown) =>
  typeof e === "object" && e !== null && refusedByGate.has(e);

// What the CLI needs to find itself and its own settings, and nothing else of this
// service's environment.
const CLI_ENVIRONMENT = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "windir",
  // A network the CLI works on in the person's terminal must work here too.
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "SSL_CERT_FILE",
];
// Of those, what sends the CLI another way, and what changes whom it believes, whatever the case
// of their letters: Windows reads them alike. The CLI also gets every KAGGLE_ name; which of them
// it reads is not known, so one that looks like either counts.
const PROXY_SETTING =
  /^(?:(?:HTTP|HTTPS|ALL)_PROXY|KAGGLE_.*(?:PROXY|ENDPOINT|HOST|URL).*)$/i;
const CERTIFICATE_SETTING =
  /^(?:REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|SSL_CERT_FILE|KAGGLE_(?:.*(?:SSL|CERT|VERIFY).*|(?:.*_)?CA(?:_.*)?))$/i;
/** Whether the CLI would be given a proxy or a certificate setting; never its value (OA-20). */
export function kaggleNetwork(from: NodeJS.ProcessEnv): GateNetwork {
  const given = Object.entries(kaggleCliEnvironment(from))
    .filter(([, value]) => value)
    .map(([name]) => name);
  return {
    proxyConfigured: given.some((name) => PROXY_SETTING.test(name)),
    certificateOverride: given.some((name) => CERTIFICATE_SETTING.test(name)),
  };
}
export function kaggleCliEnvironment(from: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = { PYTHONUTF8: "1" };
  for (const [name, value] of Object.entries(from))
    if (CLI_ENVIRONMENT.includes(name) || name.startsWith("KAGGLE_"))
      env[name] = value;
  return env;
}

// Its authentication help goes to stdout, beside whatever warning went to stderr. Its
// advice to upgrade comes first, and would take the room of what Kaggle really said.
export const cliWords = (...streams: string[]) =>
  streams
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("Warning: Looks like you're"))
    .join(" ");

// Stops the CLI and what it started. On Windows `kaggle.exe` is a launcher that runs Python as
// its own child, so ending the launcher alone would leave Python writing: the whole tree is
// ended, by the system's own taskkill, named by its full path.
function endTree(child: ReturnType<typeof execFile>) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = path.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    execFile(
      taskkill,
      ["/pid", String(child.pid), "/T", "/F"],
      { windowsHide: true },
      () => {},
    );
  } else child.kill("SIGKILL");
}

/** The one place the Kaggle CLI is started. It asks `mayConnect` first, every time. */
export function kaggleCli(
  file: string,
  { mayConnect }: { mayConnect: () => void },
): KaggleCli {
  const asked = () => {
    try {
      mayConnect();
    } catch (e) {
      if (typeof e === "object" && e !== null) refusedByGate.add(e);
      throw e;
    }
  };
  const run: KaggleCli = async (args, timeout, signal) => {
    asked();
    return new Promise((resolve, reject) => {
      let timedOut = false;
      // The time limit ends the whole tree, as a stop does: a limit that ended only the
      // launcher would leave Python running, and no later stop could reach it.
      const timer = setTimeout(() => {
        timedOut = true;
        endTree(child);
      }, timeout);
      const child = execFile(
        file,
        args,
        {
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          env: kaggleCliEnvironment(process.env),
        },
        (error, stdout, stderr) => {
          clearTimeout(timer);
          if (error)
            reject(
              new Error(
                `${timedOut || error.killed ? "Timed out. " : ""}${
                  cliWords(stderr, stdout) ||
                  `The Kaggle CLI failed (${error.code ?? "stopped"}).`
                }`,
              ),
            );
          else resolve({ stdout });
        },
      );
      signal?.addEventListener("abort", () => endTree(child), { once: true });
    });
  };
  return Object.assign(run, { mayConnect: asked });
}

const REMOTE_STATES = /KernelWorkerStatus\.([A-Z_]+)/;
// After a push is tried, only Kaggle's own refusal says it did not arrive: a status
// with its words, or a quota. Anything else may have reached Kaggle, and a second push
// would replace it: so it is uncertain, not failed. A bare number is not a refusal: a
// traceback's line numbers are in this text too.
const REFUSED_PUSH =
  /\b(?:400|401|403|404|409|413|422|429)\s+(?:Client Error|Bad Request|Unauthorized|Forbidden|Not Found|Conflict|Payload Too Large|Request Entity Too Large|Unprocessable|Too Many Requests)|\bquota\b|\bmaximum (?:batch|gpu|number|session)|Kernel push error|Permission '[^']+' was denied|Authentication required to call the Kaggle API/i;
const wasRefused = (message: string) =>
  !message.startsWith("Timed out.") && REFUSED_PUSH.test(message);
// Which kind of refusal a push had, once it is known to be one (MPR-207).
const QUOTA_REFUSAL =
  /\bquota\b|\bmaximum (?:batch|gpu|number|session)|\b429\s+(?:Client Error|Too Many Requests)/i;
const CREDENTIAL_REFUSAL =
  /\b401\s+(?:Client Error|Unauthorized)|Authentication required to call the Kaggle API/i;
const refusalClass = (message: string): FailureClass =>
  QUOTA_REFUSAL.test(message)
    ? "quotaExhausted"
    : CREDENTIAL_REFUSAL.test(message)
      ? "credentialRejected"
      : "providerRejected";
// How a run that ran out of memory names its own error, in its receipt.
const OUT_OF_MEMORY =
  /^(?:torch\.)?(?:cuda\.)?(?:OutOfMemoryError|MemoryError|_ArrayMemoryError):/;
const NO_SUCH_NOTEBOOK = /Permission 'kernels\.get' was denied/;
// What it said of the empty notebook a refused first push left, on 2026-11-07. Its list does not
// hold that one either, so that list cannot prove a notebook is absent: this is only taken for
// new when it is this question that had no answer, and it is asked whether that is private.
const EMPTY_NOTEBOOK =
  /\b404 Client Error: Not Found for url: \S*GetKernelSessionStatus\b/;
// How long an earlier run may still answer for this one, just after a push.
const PUSH_SETTLE_MS = 3 * 60 * 1000;
// The contract's time unit (flicks).
const TICKS_PER_SECOND = 705_600_000;
// The longest a start can take to reach Kaggle, from when it was recorded: two questions,
// then the push. After a restart that record is all there is of when it was sent.
const SEND_BOUND_MS = (90 + 90 + 180) * 1000;
const FOLDER_KEEP_MS = 24 * 60 * 60 * 1000;
const EXPIRY_GRACE_SECONDS = 10 * 60;
const PAST_LIMIT =
  "This run has gone past its time limit. What Kaggle shows may be another run's, so only a result naming this run is taken.";
// All the log can show: the process was killed. Memory is the likely reason, not a
// known one, and only a flag leaves the log, which can hold the prompt.
const WAS_KILLED =
  "Kaggle killed the run before it finished, most likely because it ran out of memory. The same settings have also worked, so trying again may too.";
// What a run recorded of itself before it was killed: figures only, none of its words.
const GIB = 1024 ** 3;
const gib = (bytes: number) => (bytes / GIB).toFixed(1);
// The stage as the script names them, so that nothing else of a receipt's can pass.
const STAGES = new Set([
  "installed",
  "loading",
  "generating",
  "decoding",
  "exporting",
]);
// A receipt comes from elsewhere: past this, a figure on the page is a plausible one.
const MOST_MEMORY_BYTES = 1024 * GIB;
const plausibleFree = (low: unknown, total: unknown): low is number =>
  typeof low === "number" &&
  typeof total === "number" &&
  low >= 0 &&
  low <= total &&
  total >= GIB &&
  total <= MOST_MEMORY_BYTES;
const isStage = (stage: unknown): stage is string =>
  typeof stage === "string" && STAGES.has(stage);
export function killedAt(receipt: {
  stage?: unknown;
  hostMemory?: {
    lowestAvailableBytes?: unknown;
    totalBytes?: unknown;
    stageAtLowest?: unknown;
    byStage?: Record<string, { lowestAvailableBytes?: unknown } | null>;
  };
}) {
  const said: string[] = [];
  if (isStage(receipt.stage)) said.push(`It had reached ${receipt.stage}.`);
  const {
    lowestAvailableBytes: low,
    totalBytes: total,
    stageAtLowest: where,
    byStage,
  } = receipt.hostMemory ?? {};
  if (typeof total === "number" && plausibleFree(low, total)) {
    said.push(
      `At its lowest${isStage(where) ? `, during ${where},` : ""} ${gib(low)} GiB of ${gib(total)} GiB of memory was reported available.`,
    );
    // The lowest of the whole run may be from long before the stage it died in.
    const stage = receipt.stage;
    const here =
      isStage(stage) && stage !== where
        ? byStage?.[stage]?.lowestAvailableBytes
        : undefined;
    if (plausibleFree(here, total) && here >= low)
      said.push(`During ${stage}, the lowest was ${gib(here)} GiB.`);
    said.push(
      "That was sampled, up to its last save, so a sudden drop would not show.",
    );
  }
  return said.join(" ");
}

const LOG_TAIL_BYTES = 8 * 1024 * 1024;
// A whole output line, as a real killed run's log has it: a word in a prompt is not.
const KILLED_LINE = /"data":"Killed\\n"/;
// Only its end is read, however large the log Kaggle sent.
async function tailOf(file: string, bytes: number) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}
async function logSaysKilled(folder: string) {
  const names = await readdir(folder).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.endsWith(".log"))) {
    const text = await tailOf(path.join(folder, name), LOG_TAIL_BYTES).catch(
      () => "",
    );
    if (KILLED_LINE.test(text)) return true;
  }
  return false;
}

// What a finished run left cannot be read. Failing to fetch it is not this: that
// can be tried again.
class Unreadable extends Error {}

// What a run's output may bring here, and nothing else. The Kaggle CLI joins each name Kaggle
// lists onto the folder as it is, so a name holding `..\` or a drive would land wherever it
// says: it is asked only for these, by exact name, and checks them before that join. Its log
// is named from this notebook's own name, not Kaggle's. The check after it only sees what
// landed in the folder: against a name that would escape it, the pattern is what protects.
const regexWord = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
export const outputPattern = (r: KaggleRecipe) =>
  `\\A(?:receipt\\.json|${regexWord(r.output)})\\Z`;
const outputNames = (r: KaggleRecipe) =>
  new Set(["receipt.json", r.output, `${r.slug}.log`]);
// What came down is not what the run made: the CLI saves an error page as the file it
// asked for, and exits as if all were well. Fetched again, but not on every poll.
class Garbled extends Error {}
const REFETCH_MS = 5 * 60 * 1000;
// Fetched this many times, a quarter of an hour apart in all: past that it is what the
// run left, not a bad moment, and is said to be so.
const FETCH_TRIES = 4;

type Run = {
  recipe: KaggleRecipe;
  runId: string;
  // What was asked, apart from its attempt and generation, and the generation: so the same attempt
  // asking another thing is a conflict (known only to the adapter that sent it).
  request?: string;
  lease?: number;
  startedAt: number;
  folder: string;
  ended?: ExecutionStatus["state"];
  // Said beside every answer: the run goes on whatever this says.
  warning?: string;
  endedWith?: string;
  video?: { file: string; artifact: Artifact };
  // What its receipt said of it, read before the receipt goes.
  reported?: EngineReport | null;
  endedAs?: FailureClass;
  // Sent with no answer: nothing says it is running at all.
  uncertain?: boolean;
  // Sent from another Kaggle account: its notebook is not this one's to ask about.
  foreign?: string;
  refetchAt?: number;
  fetchTries?: number;
  refetchNote?: string;
  // One question at a time: a slow one must not undo the answer to another.
  asking?: Promise<ExecutionStatus>;
};

export function notebookUrl(username: string, recipe: KaggleRecipe) {
  return `https://www.kaggle.com/code/${username}/${recipe.slug}`;
}

// Folders from earlier sessions: a run's video, or a failed push's script.
async function sweepOldFolders(
  root: string,
  now: number,
  keep: (runId: string) => boolean,
) {
  const entries = await readdir(root).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter(
        (name) =>
          name.startsWith(FOLDER_PREFIX) &&
          !keep(name.slice(FOLDER_PREFIX.length)),
      )
      .map(async (name) => {
        const folder = path.join(root, name);
        const { mtimeMs } = await stat(folder);
        if (now - mtimeMs > FOLDER_KEEP_MS)
          await rm(folder, { recursive: true, force: true });
      })
      .map((p) => p.catch(() => {})),
  );
}

// What the engine asks of the job table's record of its runs.
export const ledgerOptions = (ledger: GenerationLedger) => ({
  recorded: (ref: string) => {
    const r = ledger.read(ref);
    return r && !r.held
      ? {
          recipeId: r.recipe.id,
          startedAt: r.startedAt,
          videoSha256: r.videoSha256,
          sent: r.phase === "sent",
          // A send that was answered, even uncertainly: it may have arrived.
          answered: r.executionRef !== null,
          remote: r.remote ?? null,
          notice: r.notice ?? null,
          finished: r.imported !== null || r.dismissed,
        }
      : null;
  },
  lastSentAt: ledger.lastSentAt,
});

// A request apart from its attempt and generation, to tell the same attempt asking again from
// one asking something else.
const requestKey = (request: EngineRequestV2) => {
  const { attemptKey: _a, leaseGeneration: _l, ...rest } = request;
  return JSON.stringify(rest);
};

export function createKaggleEngine(options: {
  cli: KaggleCli;
  username: string;
  // Throws when what was counted for this run no longer stands (MPR-204): asked just before it
  // is pushed, which can be minutes after it was counted.
  mayPush?: (runId: string) => void;
  // Tests only.
  scriptFor?: (recipe: KaggleRecipe) => Promise<string>;
  download?: (
    recipe: KaggleRecipe,
    folder: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Free bytes on the disk holding the folder (tests); the disk's own by default. */
  freeBytes?: (folder: string) => Promise<number>;
  /** How often a download in progress is looked at, in milliseconds (tests). */
  watchMs?: number;
  /** How long a stopped download is given to end before its folder goes (tests). */
  stopGraceMs?: number;
  now?: () => number;
  folderRoot?: string;
  // What a run was, from the record kept before it was sent: so that one started before
  // a restart is followed again. Without it, a run is known only to this service.
  recorded?: (ref: string) => {
    recipeId: string;
    startedAt: number;
    videoSha256: string | null;
    sent: boolean;
    // Its send was answered, if uncertainly: absent, as sent says.
    answered?: boolean;
    remote: string | null;
    notice: string | null;
    // Brought in or dismissed: its video has no further use here.
    finished: boolean;
  } | null;
  // When another run of this recipe, even one given up on, was last recorded as sent:
  // Kaggle may not yet show it.
  lastSentAt?: (recipeId: string, except: string) => number | undefined;
  // Tests only: recipes to treat as offered.
  alsoOffered?: readonly string[];
  // Tests only: the largest video brought in.
  videoBytes?: number;
  // Tests only: a recipe's licence block in place of the catalog's (MPR-208).
  licenceOf?: (recipeId: string) => unknown;
}): EngineAdapterV2 {
  const { cli, username } = options;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/.test(username))
    throw new Error("That is not a Kaggle username.");
  const now = options.now ?? Date.now;
  const folderRoot = options.folderRoot ?? tmpdir();
  // After a start, and tidying only: if the store has gone by then, it can wait.
  void sweepOldFolders(folderRoot, now(), (runId) => {
    const record = options.recorded?.(runId);
    return record?.videoSha256 != null && !record.finished;
  }).catch(() => {});
  const runs = new Map<string, Run>();
  // Between asking whether a notebook is free and having pushed to it.
  const pushing = new Set<string>();
  // Runs being sent by this service now, by their own names.
  const sendingNow = new Set<string>();
  // Asked about at once just after a restart, a run is still one run.
  const adopting = new Map<string, Promise<Run>>();
  const scriptFor =
    options.scriptFor ?? ((r: KaggleRecipe) => readFile(scriptOf(r), "utf8"));
  const remote = (r: KaggleRecipe) => `${username}/${r.slug}`;
  const download =
    options.download ??
    (async (r: KaggleRecipe, folder: string, signal?: AbortSignal) => {
      await cli(
        [
          "kernels",
          "output",
          remote(r),
          "-p",
          folder,
          "--file-pattern",
          outputPattern(r),
        ],
        5 * 60 * 1000,
        signal,
      );
    });
  // While the CLI writes, what it wrote and the disk's free space are watched: a run makes one
  // video and one receipt, so an output past both limits (with room for a log) is not one, and
  // the disk keeps the reserve every import keeps. Both are limits that already exist.
  const outputLimit = (options.videoBytes ?? VIDEO_BYTES) + 2 * RECEIPT_BYTES;
  const freeBytes =
    options.freeBytes ??
    (async (folder: string) => {
      const s = await statfs(folder);
      return Number(s.bavail) * Number(s.bsize);
    });
  async function bounded(r: KaggleRecipe, folder: string) {
    const stop = new AbortController();
    let why: string | null = null;
    let retryable = false;
    const refusal = (message: string) =>
      retryable ? new Error(message) : new Unreadable(message);
    const check = async () => {
      let used = 0;
      for (const entry of await readdir(folder, {
        recursive: true,
        withFileTypes: true,
      }))
        if (entry.isFile())
          used += (
            await stat(path.join(entry.parentPath, entry.name)).catch(() => ({
              size: 0,
            }))
          ).size;
      if (used > outputLimit)
        why =
          "The run's output grew past what a run makes; it was stopped and removed.";
      else if (
        (await freeBytes(folder)) < RESOURCE_POLICY.enforced.diskReserveBytes
      )
        why =
          "The disk is nearly full; the run's output was stopped and removed.";
      if (why) {
        // Freed space lets the same output be fetched again: that is not the run's fault.
        retryable = !(used > outputLimit);
        stop.abort();
      }
    };
    const stopped = new Promise<never>((_, reject) =>
      stop.signal.addEventListener("abort", () =>
        reject(refusal(why ?? "The run's output was stopped.")),
      ),
    );
    stopped.catch(() => {});
    let checking = false;
    const timer = setInterval(() => {
      if (checking || why) return;
      checking = true;
      check()
        .catch(() => {})
        .finally(() => (checking = false));
    }, options.watchMs ?? 250);
    const fetching = download(r, folder, stop.signal);
    try {
      await Promise.race([fetching, stopped]);
      // Whatever arrived between the last look and the end is looked at too.
      await check();
      if (why) throw refusal(why);
    } catch (e) {
      // Told to stop, the CLI is given a moment to end before what it wrote is removed, so
      // nothing is still writing then; it is not waited for longer than that.
      if (why)
        await Promise.race([
          fetching.catch(() => {}),
          new Promise((done) =>
            setTimeout(done, options.stopGraceMs ?? 10_000),
          ),
        ]);
      throw e;
    } finally {
      clearInterval(timer);
    }
  }
  const remoteState = async (r: KaggleRecipe) => {
    const { stdout } = await cli(["kernels", "status", remote(r)], 90_000);
    const state = REMOTE_STATES.exec(stdout)?.[1];
    if (!state) throw new Error("Kaggle gave no state for this run.");
    return state;
  };
  const status = (run: Run): ExecutionStatus => {
    const said = {
      executionRef: run.runId,
      ...(run.endedWith ? { diagnostic: diagnostic(run.endedWith) } : {}),
    };
    const state = run.ended ?? "unknown";
    return state === "failed" || state === "cancelled"
      ? { ...said, state, failureClass: run.endedAs ?? "unknown" }
      : { ...said, state };
  };
  const succeeded = (run: Run): ExecutionStatus => {
    run.ended = "succeeded";
    return status(run);
  };
  const end = (
    run: Run,
    state: "failed" | "cancelled",
    message: string,
    failureClass: FailureClass,
  ): ExecutionStatus => {
    run.ended = state;
    run.endedWith = message;
    run.endedAs = failureClass;
    return status(run);
  };
  const settling = (run: Run) => now() - run.startedAt < PUSH_SETTLE_MS;
  const pastLimit = (run: Run) =>
    now() - run.startedAt >
    (run.recipe.timeoutSeconds + EXPIRY_GRACE_SECONDS) * 1000;
  // A run Kaggle reports as failed. How it reports one that it ended at the time limit is not
  // verified, so past the limit that is taken to be why.
  const providerFailed = (run: Run): FailureClass =>
    pastLimit(run) ? "timeout" : "providerRejected";
  const waiting = (run: Run): ExecutionStatus => ({
    executionRef: run.runId,
    state: "queued",
  });

  // What the finished run left. Only a receipt naming this run counts.
  async function collect(run: Run) {
    const folder = path.join(run.folder, "output");
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await bounded(run.recipe, folder).catch(async (e) => {
      // A part of a download can hold the prompt. Tried again briefly: on Windows a file a
      // stopped CLI was writing can still be held for a moment.
      await rm(folder, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
      throw e;
    });
    const file = path.join(folder, "receipt.json");
    try {
      // Anything else came from somewhere this did not ask, and is not read.
      const expected = outputNames(run.recipe);
      const found = await readdir(folder, { withFileTypes: true });
      if (found.some((e) => !e.isFile() || !expected.has(e.name)))
        throw new Unreadable("The run's output held files it should not.");
      if ((await stat(file)).size > RECEIPT_BYTES)
        throw new Unreadable("That receipt is too large to be one.");
      const video = await stat(path.join(folder, run.recipe.output)).catch(
        () => null,
      );
      if (video && video.size > (options.videoBytes ?? VIDEO_BYTES))
        throw new Unreadable("That video is too large to bring in.");
      const receipt = JSON.parse(await readFile(file, "utf8"));
      if (receipt === null || typeof receipt !== "object")
        throw new Unreadable("That is not a receipt.");
      // A saved error body reads as JSON too, and names no run.
      if (typeof receipt.runId !== "string") throw new Error("No run named.");
      return { folder, receipt };
    } catch (e) {
      // Any of it can hold the prompt, or the answer of another run.
      await rm(folder, { recursive: true, force: true });
      if (e instanceof Unreadable) throw e;
      throw new Garbled("The run's receipt is missing or cannot be read.");
    }
  }

  const hashOf = async (file: string) => {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
  };

  // A kill during a send can leave its script, or a pull of an earlier run's. A send
  // still going is using them.
  const clearLeftovers = async (run: Run) => {
    if (sendingNow.has(run.runId)) return;
    await Promise.all(
      ["push", "pulled", "clean"].map((name) =>
        rm(path.join(run.folder, name), HELD_FOR_A_MOMENT),
      ),
    ).catch(() => {});
  };

  // The prompt is in the receipt and the log: once read, only the video stays.
  const keepOnly = async (run: Run, kept?: string) => {
    if (!kept) return rm(run.folder, { recursive: true, force: true });
    await clearLeftovers(run);
    const folder = path.dirname(kept);
    for (const name of await readdir(folder))
      if (path.join(folder, name) !== kept)
        await rm(path.join(folder, name), { recursive: true, force: true });
  };

  async function finish(run: Run): Promise<ExecutionStatus> {
    const { folder, receipt } = await collect(run);
    if (receipt.runId !== run.runId) {
      // An earlier run's answer, before this one's has replaced it. Its receipt holds
      // that run's prompt, so it does not stay.
      await rm(folder, { recursive: true, force: true });
      if (settling(run)) return waiting(run);
      await keepOnly(run);
      return end(
        run,
        "failed",
        "Kaggle's latest run is not this one.",
        "lostJob",
      );
    }
    const failed = async (message: string) => {
      await keepOnly(run);
      return end(run, "failed", message, "invalidArtifact");
    };
    if (receipt.stage !== "done" || receipt.verified !== true)
      return failed(
        typeof receipt.error === "string"
          ? receipt.error
          : "The run ended without a video that passed its own checks.",
      );
    if (receipt.frames !== run.recipe.frames)
      return failed("The run made a different length from the one asked for.");
    const file = path.join(folder, run.recipe.output);
    const size = await stat(file).then(
      (found) => found.size,
      () => 0,
    );
    // Empty or missing is what a bad download leaves, as well as a bad run.
    if (size < 1) {
      await rm(folder, { recursive: true, force: true });
      throw new Garbled("The run's video did not come down.");
    }
    if (size > ENGINE_V2_LIMITS.artifactBytes)
      return failed("The video is not a size this can take.");
    const hash = await hashOf(file);
    if (hash !== receipt.sha256) {
      await rm(folder, { recursive: true, force: true });
      throw new Garbled("The video is not the one its receipt names.");
    }
    await keepOnly(run, file);
    run.reported = engineReport({
      ...receipt,
      version: receipt.revision,
    });
    run.video = {
      file,
      artifact: {
        handle: run.recipe.output.toLowerCase(),
        mediaType: "video/mp4",
        byteLength: size,
        sha256: hash,
      },
    };
    return succeeded(run);
  }

  const ask = async (run: Run): Promise<ExecutionStatus> => {
    // Anything Kaggle says now is of an earlier run, and acting on it could end this one
    // or take the files it is being sent from. A question begun here ends with the send.
    if (sendingNow.has(run.runId)) return waiting(run);
    if (run.foreign)
      return {
        executionRef: run.runId,
        state: "unknown",
        diagnostic: diagnostic(
          `This run was sent from another Kaggle account, as ${run.foreign}. It is not asked about from this one.`,
        ),
      };
    if (run.refetchAt !== undefined && now() < run.refetchAt)
      return {
        executionRef: run.runId,
        state: "unknown",
        diagnostic: diagnostic(run.refetchNote ?? ""),
      };
    try {
      const state = await remoteState(run.recipe);
      if (state === "QUEUED" || state === "NEW_SCRIPT" || state === "RUNNING")
        // The clock alone ends nothing. Whether time in a queue counts toward the limit
        // is not known, and what comes next says whose run this was.
        return {
          ...(state === "RUNNING"
            ? { executionRef: run.runId, state: "running" as const }
            : waiting(run)),
          ...(pastLimit(run) ? { diagnostic: diagnostic(PAST_LIMIT) } : {}),
        };
      if (state === "COMPLETE") {
        try {
          return await finish(run);
        } catch (e) {
          if (!(e instanceof Unreadable) || settling(run)) throw e;
          await keepOnly(run);
          return end(
            run,
            "failed",
            "The run ended without a readable result.",
            "invalidArtifact",
          );
        }
      }
      if (state === "ERROR") {
        const left = await collect(run).catch((e: unknown) => {
          if (gateClosed(e)) throw e;
          return null;
        });
        const ours = left?.receipt.runId === run.runId;
        // Just after a push, this may still be what an earlier run came to.
        if (!ours && settling(run)) {
          if (left) await rm(left.folder, { recursive: true, force: true });
          return waiting(run);
        }
        // Read before the folder goes. A kill leaves no error of its own in a receipt.
        const killed = ours && (await logSaysKilled(left.folder));
        await keepOnly(run);
        if (left && !ours)
          return end(
            run,
            "failed",
            "Kaggle's latest run is not this one.",
            "lostJob",
          );
        const error =
          ours && typeof left.receipt.error === "string"
            ? left.receipt.error
            : null;
        return end(
          run,
          "failed",
          error ??
            (killed
              ? [WAS_KILLED, killedAt(left.receipt)].filter(Boolean).join(" ")
              : "The run failed on Kaggle."),
          error !== null && OUT_OF_MEMORY.test(error)
            ? "resourceExhausted"
            : providerFailed(run),
        );
      }
      if (state === "CANCEL_REQUESTED" || state === "CANCEL_ACKNOWLEDGED") {
        // Likewise: someone stopping an earlier run on Kaggle is not this one.
        if (settling(run)) return waiting(run);
        if (run.uncertain)
          return {
            executionRef: run.runId,
            state: "unknown",
            diagnostic: diagnostic(
              "Kaggle's latest run on this notebook was stopped there. It may or may not have been this one.",
            ),
          };
        await keepOnly(run);
        return end(
          run,
          "cancelled",
          "Kaggle's latest run on this notebook was stopped there.",
          "cancelled",
        );
      }
      return {
        executionRef: run.runId,
        state: "unknown",
        diagnostic: diagnostic(`Kaggle says ${state}.`),
      };
    } catch (e) {
      // Being unable to ask is not the run failing, however late: it is asked again,
      // and a person can stop following it. A finished video may be waiting.
      if (e instanceof Garbled) {
        run.fetchTries = (run.fetchTries ?? 0) + 1;
        if (run.fetchTries >= FETCH_TRIES) {
          await keepOnly(run).catch(() => {});
          return end(
            run,
            "failed",
            `${e.message} It was fetched ${FETCH_TRIES} times, and came no differently. Any result is still on its notebook, until a later run replaces it.`,
            "invalidArtifact",
          );
        }
        run.refetchAt = now() + REFETCH_MS;
        run.refetchNote = `What came down from Kaggle could not be used: ${e.message} It will be fetched again.`;
        return {
          executionRef: run.runId,
          state: "unknown",
          diagnostic: diagnostic(run.refetchNote),
        };
      }
      return {
        executionRef: run.runId,
        state: "unknown",
        diagnostic: diagnostic(
          gateClosed(e)
            ? (e as Error).message
            : `${pastLimit(run) ? `${PAST_LIMIT} ` : ""}Could not get an answer from Kaggle: ${(e as Error).message}`,
        ),
      };
    }
  };

  const check = async (run: Run): Promise<ExecutionStatus> => {
    if (!run.ended)
      run.asking ??= ask(run).finally(() => {
        run.asking = undefined;
      });
    const answer = run.ended ? status(run) : await run.asking!;
    if (!run.warning) return answer;
    return {
      ...answer,
      diagnostic: diagnostic(
        answer.diagnostic ? `${run.warning} ${answer.diagnostic}` : run.warning,
      ),
    };
  };

  const folderOf = (runId: string) =>
    path.join(folderRoot, `${FOLDER_PREFIX}${runId}`);

  const runOf = async (ref: string) => {
    const known = runs.get(ref);
    if (known) return known;
    let pending = adopting.get(ref);
    if (!pending) {
      pending = adopt(ref).finally(() => adopting.delete(ref));
      adopting.set(ref, pending);
    }
    return pending;
  };

  const adopt = async (ref: string) => {
    const record = options.recorded?.(ref);
    const recipe = KAGGLE_RECIPES.find((r) => r.id === record?.recipeId);
    if (!record || !recipe)
      throw new CommandError("NOT_FOUND", "That run is not known here.");
    const run: Run = {
      recipe,
      runId: ref,
      // Sent no later than this: an earlier run may answer for it until then.
      startedAt: record.startedAt + SEND_BOUND_MS,
      folder: folderOf(ref),
      uncertain: !record.sent,
      ...(record.notice ? { warning: record.notice } : {}),
      ...(record.remote &&
      record.remote.toLowerCase() !== remote(recipe).toLowerCase()
        ? { foreign: record.remote }
        : {}),
    };
    await clearLeftovers(run);
    // Its video from before the restart, if it is still the one recorded.
    const file = path.join(run.folder, "output", recipe.output);
    if (record.videoSha256) {
      const size = await stat(file).then(
        (found) => found.size,
        () => 0,
      );
      const hash = size > 0 ? await hashOf(file).catch(() => "") : "";
      if (hash === record.videoSha256) {
        run.video = {
          file,
          artifact: {
            handle: recipe.output.toLowerCase(),
            mediaType: "video/mp4",
            byteLength: size,
            sha256: record.videoSha256,
          },
        };
        run.ended = "succeeded";
      }
    }
    // Being sent, it is the send's to record: if refused, it never was.
    if (!sendingNow.has(ref)) runs.set(ref, run);
    return run;
  };

  // Kaggle's own answer on a notebook's privacy, not what was asked of it. A pull
  // brings the script too, with its prompt, so nothing of it stays.
  async function privacyOf(recipe: KaggleRecipe, folder: string) {
    const pulled = path.join(folder, "pulled");
    // Fresh, so that only what is written here names the script it brings.
    await rm(pulled, HELD_FOR_A_MOMENT);
    await mkdir(pulled, { recursive: true });
    try {
      // The CLI names the script from Kaggle's own answer, joined onto this folder as it is,
      // unless a metadata file here already names it: so one does, with a name of ours.
      await writeFile(
        path.join(pulled, "kernel-metadata.json"),
        JSON.stringify({ code_file: PULLED_SCRIPT }),
        { flag: "wx" },
      );
      await cli(
        ["kernels", "pull", remote(recipe), "-p", pulled, "-m"],
        90_000,
      );
      // Nothing but what was named: another file means the CLI no longer takes the name given.
      const allowed = new Set(["kernel-metadata.json", PULLED_SCRIPT]);
      if ((await readdir(pulled)).some((name) => !allowed.has(name)))
        throw new Error(
          "Kaggle's pull wrote a file under a name not given to it.",
        );
      const metadata = JSON.parse(
        await readFile(path.join(pulled, "kernel-metadata.json"), "utf8"),
      );
      return metadata.is_private as unknown;
    } finally {
      await rm(pulled, HELD_FOR_A_MOMENT);
    }
  }
  const reportedPrivate = async (recipe: KaggleRecipe, folder: string) =>
    (await privacyOf(recipe, folder)) === true;
  const listed = async (recipe: KaggleRecipe) => {
    const { stdout } = await cli(
      [
        "kernels",
        "list",
        "--mine",
        "-s",
        recipe.slug,
        "--page-size",
        "100",
        "--csv",
      ],
      90_000,
    );
    const lines = stdout.split(/\r?\n/);
    if (!lines.some((l) => l.startsWith("ref,") || l.startsWith("Not found")))
      throw new Error("Kaggle gave no list.");
    const name = `${remote(recipe).toLowerCase()},`;
    if (lines.some((l) => l.toLowerCase().startsWith(name))) return true;
    // It is a search, in no order of use: with more pages, it could be on one of them.
    if (lines.some((l) => l.startsWith("Next Page Token")))
      throw new Error("Kaggle's list goes on past what was read.");
    return false;
  };

  const NOT_PRIVATE =
    "Kaggle does not report this notebook as private. Check it on Kaggle before running again.";

  // Whether its notebook can take this prompt: nothing goes to one that is running,
  // or that Kaggle does not report as private.
  async function assertFree(
    recipe: KaggleRecipe,
    folder: string,
    attemptKey: string,
  ) {
    const busy = () =>
      new CommandError(
        "CAPABILITY_UNAVAILABLE",
        "This model's notebook is still running. Wait for it to finish, or stop it on Kaggle.",
      );
    // Kaggle may not yet show a run just pushed.
    const justSent = () =>
      new CommandError(
        "CAPABILITY_UNAVAILABLE",
        "A run of this model was sent a few minutes ago, and Kaggle may not show it yet. Try again shortly.",
      );
    for (const run of runs.values())
      if (run.recipe === recipe && !run.ended && settling(run))
        throw justSent();
    const sent = options.lastSentAt?.(recipe.id, attemptKey);
    if (sent !== undefined && now() - sent < SEND_BOUND_MS + PUSH_SETTLE_MS)
      throw justSent();
    let state: string;
    try {
      state = await remoteState(recipe);
    } catch (e) {
      if (gateClosed(e)) throw e;
      // The CLI says this of any refusal, so it means new only when the account's own
      // list, which needs working credentials, does not hold it.
      const { message } = e as Error;
      const empty = EMPTY_NOTEBOOK.test(message);
      if (
        (empty || NO_SUCH_NOTEBOOK.test(message)) &&
        (await listed(recipe).catch((why: unknown) => {
          if (gateClosed(why)) throw why;
          return true;
        })) === false
      ) {
        // An empty one may have nothing to answer with, and that is not a no: only a no is.
        if (
          empty &&
          (await privacyOf(recipe, folder).catch((why: unknown) => {
            if (gateClosed(why)) throw why;
            return undefined;
          })) === false
        )
          throw new CommandError("CAPABILITY_UNAVAILABLE", NOT_PRIVATE);
        return;
      }
      throw refusedSubmit(
        CREDENTIAL_REFUSAL.test((e as Error).message)
          ? "credentialRejected"
          : "refusedByPolicy",
        diagnostic(
          `Could not ask Kaggle whether this notebook is free: ${(e as Error).message}`,
        ) ?? "Could not ask Kaggle whether this notebook is free.",
      );
    }
    if (
      state === "RUNNING" ||
      state === "QUEUED" ||
      state === "NEW_SCRIPT" ||
      state === "CANCEL_REQUESTED"
    )
      throw busy();
    let answer: boolean;
    try {
      answer = await reportedPrivate(recipe, folder);
    } catch (e) {
      if (gateClosed(e)) throw e;
      throw new CommandError(
        "CAPABILITY_UNAVAILABLE",
        "Could not confirm that this notebook is private, so nothing was sent.",
      );
    }
    if (!answer) throw new CommandError("CAPABILITY_UNAVAILABLE", NOT_PRIVATE);
  }

  async function readFirstFrame(
    asset: AssetRef,
    context: EngineContextV2,
    recipe: KaggleRecipe,
    folder: string,
    maxBytes: number,
  ) {
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of context.openAsset(asset)) {
      bytes += chunk.byteLength;
      if (bytes > FIRST_FRAME_BYTES)
        throw new CommandError(
          "VALIDATION",
          `A first frame can be up to ${FIRST_FRAME_BYTES / (1024 * 1024)} MB.`,
        );
      parts.push(chunk);
    }
    const image = Buffer.concat(parts);
    if (sha256(image) !== asset.sha256)
      throw new CommandError(
        "VALIDATION",
        "That image is not the version this run was started with.",
      );
    // The founder chose that a photo's metadata does not go, so what goes is made anew.
    try {
      const { data, mediaType } = await imageWithin(
        await cleanImage(image, asset.mediaType, recipe, folder),
        maxBytes,
        folder,
        TOO_MUCH_TO_SEND,
      );
      return {
        data: data.toString("base64"),
        mediaType,
        sha256: sha256(data),
      };
    } catch (e) {
      throw new CommandError("VALIDATION", (e as Error).message);
    }
  }

  // What a recipe makes, as its script fixes it and a real run of it showed (MPR-206): one size,
  // one frame rate, one length, no sound and no controls; a first frame only for a model that
  // starts from one.
  const constraintsOf = (recipe: KaggleRecipe): Constraints => {
    const ticks = Math.round((recipe.frames / recipe.fps) * TICKS_PER_SECOND);
    return {
      maxWidth: recipe.width,
      maxHeight: recipe.height,
      fps: [{ num: recipe.fps, den: 1 }],
      minDurationTicks: ticks,
      maxDurationTicks: ticks,
      audio: false,
      controls: [],
      roles: recipe.operation === "imageToVideo" ? ["firstFrame"] : [],
    };
  };
  const offeredHere = (recipe: KaggleRecipe) =>
    offeredKaggleRecipes(options.licenceOf, options.alsoOffered).includes(
      recipe,
    );
  // Per operation, what its offered recipes make between them: an outer bound when two recipes of
  // one operation are offered (a mix of one's rate and another's length is in it and made by
  // neither), since a capability is one per operation. recipeConstraints is what each recipe
  // truly makes, and what the service asks for; each recipe still makes only its
  // own (recipeConstraints), and a request of it for anything else is refused. Kaggle's own state
  // is asked only on a run.
  const capabilities = (): CapabilityV2[] =>
    Operation.options.map((operation) => {
      const own = KAGGLE_RECIPES.filter(
        (r) => (r.operation ?? "textToVideo") === operation && offeredHere(r),
      ).map(constraintsOf);
      if (!own.length)
        return {
          operation,
          available: false,
          reason: "ENGINE_DISABLED" as const,
          constraintsHash: constraintsHash(null),
        };
      const fps = own
        .flatMap((c) => c.fps)
        .filter(
          (f, i, all) =>
            all.findIndex((g) => g.num * f.den === f.num * g.den) === i,
        );
      const constraints: Constraints = {
        maxWidth: Math.max(...own.map((c) => c.maxWidth)),
        maxHeight: Math.max(...own.map((c) => c.maxHeight)),
        fps,
        minDurationTicks: Math.min(...own.map((c) => c.minDurationTicks)),
        maxDurationTicks: Math.max(...own.map((c) => c.maxDurationTicks)),
        audio: false,
        controls: [],
        roles: [...new Set(own.flatMap((c) => c.roles))],
      };
      return {
        operation,
        available: true,
        constraints,
        constraintsHash: constraintsHash(constraints),
      };
    });

  return {
    contract: ENGINE_CONTRACT_V2,
    capabilities,
    recipeConstraints: (recipeId) => {
      const recipe = KAGGLE_RECIPES.find((r) => r.id === recipeId);
      return recipe && offeredHere(recipe) ? constraintsOf(recipe) : null;
    },
    location: (recipeId) => {
      const recipe = KAGGLE_RECIPES.find((r) => r.id === recipeId);
      return recipe ? remote(recipe).toLowerCase() : null;
    },
    async submit(raw, context) {
      // What the contract allows, or nothing is looked at (MPR-206).
      const parsed = EngineRequestV2Schema.safeParse(raw);
      if (!parsed.success) return { refused: "INVALID_REQUEST" as const };
      const request = parsed.data;
      const recipe = KAGGLE_RECIPES.find((r) => r.id === request.recipeId);
      if (
        !recipe ||
        // Whatever its flag says, or a check of a recipe that is not offered yet.
        !offeredHere(recipe) ||
        request.operation !== (recipe.operation ?? "textToVideo")
      )
        return { refused: "ENGINE_DISABLED" as const };
      // A role, a control, a size, a rate or a length the recipe does not make.
      const unsupported = refusal(request, {
        operation: request.operation,
        available: true,
        constraints: constraintsOf(recipe),
        constraintsHash: constraintsHash(constraintsOf(recipe)),
      });
      if (unsupported) return { refused: unsupported };
      // The same attempt again, here or, after a restart, one its record says was sent: its own
      // run, never a second push (MPR-206). A record alone is not that: the service keeps one
      // before the first send too.
      if (
        runs.has(request.attemptKey) ||
        sendingNow.has(request.attemptKey) ||
        options.recorded?.(request.attemptKey)?.sent === true ||
        options.recorded?.(request.attemptKey)?.answered === true
      ) {
        if (sendingNow.has(request.attemptKey))
          throw new CommandError(
            "CAPABILITY_UNAVAILABLE",
            "This run is already being sent to Kaggle.",
          );
        const run = await runOf(request.attemptKey);
        if (run.request !== undefined && run.request !== requestKey(request))
          return { refused: "ATTEMPT_CONFLICT" as const };
        if (run.lease !== undefined && request.leaseGeneration < run.lease)
          return { refused: "STALE_ATTEMPT" as const };
        return {
          executionRef: run.runId,
          ...(run.uncertain
            ? {
                uncertain:
                  "No clear answer came from Kaggle when this was sent, so it may or may not have reached it. It will not be sent again automatically.",
              }
            : {}),
          ...(run.warning ? { notice: run.warning } : {}),
        };
      }
      // One first frame, or none. This model ignores a last frame without saying so.
      const [frame] = request.inputs as readonly {
        role: string;
        asset: AssetRef;
      }[];
      const wanted = recipe.operation === "imageToVideo" ? 1 : 0;
      if (
        request.inputs.length !== wanted ||
        (wanted === 1 && frame.role !== "firstFrame")
      )
        return { refused: "INPUT_UNSUPPORTED" as const };
      const out = request.output;
      if (
        out.kind !== "video" ||
        out.width !== recipe.width ||
        out.height !== recipe.height ||
        out.audio
      )
        return { refused: "OUTPUT_UNSUPPORTED" as const };
      if (!request.prompt)
        throw new CommandError("VALIDATION", "A run needs a prompt.");
      if (pushing.has(recipe.id))
        throw new CommandError(
          "CAPABILITY_UNAVAILABLE",
          "A run of this model is already being sent to Kaggle.",
        );
      // Before anything is written.
      cli.mayConnect?.();
      pushing.add(recipe.id);
      sendingNow.add(request.attemptKey);
      let folder: string | null = null;
      let sending = false;
      let sent = false;
      try {
        folder = folderOf(request.attemptKey);
        await mkdir(folder, { recursive: true, mode: 0o700 });
        // Its notebook has one latest run: another would hide this one's result.
        await assertFree(recipe, folder, request.attemptKey);
        // Recorded by the service before this: after a crash it is how the run is found.
        const runId = request.attemptKey;
        const push = path.join(folder, "push");
        await mkdir(push);
        const script = await scriptFor(recipe);
        const brief = {
          prompt: request.prompt,
          seed: request.seed ?? 42,
          runId,
        };
        const room = imageRoom(
          Buffer.byteLength(
            scriptWithBrief(script, {
              ...brief,
              firstFrame: {
                data: "",
                mediaType: "image/jpeg",
                sha256: "0".repeat(64),
              },
            }),
          ),
        );
        if (frame && room <= 0)
          throw new CommandError("VALIDATION", TOO_MUCH_TO_SEND);
        // Opening it is where consent is checked. Preparing it can take minutes, so it is opened
        // again below, and that is the answer this goes on.
        const firstFrame = frame
          ? await readFirstFrame(
              frame.asset,
              context,
              recipe,
              path.join(folder, "clean"),
              room,
            )
          : null;
        const sendable = scriptWithBrief(script, {
          ...brief,
          ...(firstFrame ? { firstFrame } : {}),
        });
        if (Buffer.byteLength(sendable) > SCRIPT_BYTES)
          throw new CommandError("VALIDATION", TOO_MUCH_TO_SEND);
        if (frame) for await (const _ of context.openAsset(frame.asset)) break;
        await writeFile(path.join(push, "run.py"), sendable);
        await writeFile(
          path.join(push, "kernel-metadata.json"),
          JSON.stringify({
            id: remote(recipe),
            title: recipe.slug,
            code_file: "run.py",
            language: "python",
            kernel_type: "script",
            is_private: true,
            enable_gpu: true,
            enable_internet: true,
            enable_tpu: false,
            dataset_sources: [],
            competition_sources: [],
            kernel_sources: [],
          }),
        );
        options.mayPush?.(request.attemptKey);
        sending = true;
        const { stdout } = await cli(
          ["kernels", "push", "-p", push, "-t", String(recipe.timeoutSeconds)],
          3 * 60 * 1000,
        );
        if (!/successfully pushed/i.test(stdout))
          throw new Error(
            cliWords(stdout).slice(0, ENGINE_V2_LIMITS.diagnosticChars),
          );
        sent = true;
        // It has gone: from here a problem is this run's, reported by this run.
        await rm(push, HELD_FOR_A_MOMENT).catch(() => {});
        const run: Run = {
          recipe,
          runId,
          startedAt: now(),
          folder,
          request: requestKey(request),
          lease: request.leaseGeneration,
        };
        runs.set(runId, run);
        // It has gone and it is running, whatever this says: so this warns, it does
        // not end what is still happening.
        await reportedPrivate(recipe, folder)
          .then((answer) => {
            if (!answer) run.warning = NOT_PRIVATE;
          })
          .catch(() => {
            run.warning =
              "Could not confirm that this notebook is private. Check it on Kaggle.";
          });
        return {
          executionRef: runId,
          ...(run.warning ? { notice: run.warning } : {}),
        };
      } catch (e) {
        // No answer is not a refusal: it may have arrived, and a second push would
        // replace it. It is followed like any other, and said to be uncertain.
        if (
          sending &&
          !sent &&
          !gateClosed(e) &&
          !wasRefused((e as Error).message)
        ) {
          if (folder)
            await rm(path.join(folder, "push"), HELD_FOR_A_MOMENT).catch(
              () => {},
            );
          runs.set(request.attemptKey, {
            recipe,
            runId: request.attemptKey,
            startedAt: now(),
            folder: folder!,
            uncertain: true,
            request: requestKey(request),
            lease: request.leaseGeneration,
          });
          return {
            executionRef: request.attemptKey,
            uncertain: [
              "No clear answer came from Kaggle, so this may or may not have reached it. It will not be sent again automatically.",
              diagnostic(`The Kaggle tool said: ${(e as Error).message}`),
            ]
              .filter(Boolean)
              .join(" "),
          };
        }
        if (folder) await rm(folder, HELD_FOR_A_MOMENT).catch(() => {});
        if (e instanceof CommandError) throw e;
        throw refusedSubmit(
          sending ? refusalClass((e as Error).message) : "refusedByPolicy",
          diagnostic(`Kaggle did not take the run: ${(e as Error).message}`) ??
            "Kaggle did not take the run.",
        );
      } finally {
        pushing.delete(recipe.id);
        sendingNow.delete(request.attemptKey);
      }
    },
    status: async (ref) => check(await runOf(ref)),
    reconcile: async (ref) => check(await runOf(ref)),
    // Kaggle's public interface offers no way to stop a run. This stops following it,
    // and says so: it goes on until it ends or reaches its time limit.
    async requestCancel(ref) {
      const run = await runOf(ref);
      return {
        // Nothing was asked of Kaggle: it has no way to be asked.
        requested: false,
        localProcessExited: true,
        remoteAcknowledged: false,
        remoteOutcome:
          run.ended || run.uncertain || run.foreign || pastLimit(run)
            ? ("unknown" as const)
            : ("continuing" as const),
        billingOutcome: "notApplicable" as const,
      };
    },
    async enumerateArtifacts(ref) {
      const { video } = await runOf(ref);
      return video ? [video.artifact] : [];
    },
    reported: (ref) => runs.get(ref)?.reported ?? null,
    async *readArtifact(ref, handle) {
      const { video } = await runOf(ref);
      if (!video || video.artifact.handle !== handle)
        throw new CommandError("NOT_FOUND", "That output is not known here.");
      for await (const chunk of createReadStream(video.file, {
        highWaterMark: ENGINE_V2_LIMITS.chunkBytes,
      }))
        yield chunk as Uint8Array;
    },
  };
}
