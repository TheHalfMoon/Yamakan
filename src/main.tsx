import "./zod-browser.ts";
// Loaded only when a person opens it, so the first page stays as small.
const AboutPanel = lazy(() => import("./about/AboutPanel.tsx"));
// The proposal review is a chunk of its own, loaded when the Edit workspace first shows it, so the
// page's first load does not carry it.
// The agent tokens panel likewise, loaded when its workspace first shows it.
const AgentAccess = lazy(() =>
  import("./agent-access.tsx").then((m) => ({ default: m.AgentAccess })),
);
const ProposalReview = lazy(() =>
  import("./director/ProposalReview.tsx").then((m) => ({
    default: m.ProposalReview,
  })),
);
// The production plan (MPR-302) likewise, loaded when a project is open.
const ProductionPlan = lazy(() =>
  import("./director/ProductionPlan.tsx").then((m) => ({
    default: m.ProductionPlan,
  })),
);
// A panel whose code cannot be loaded says so, and the rest of the page stays.
class PanelBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
import React, {
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  lazy,
  Suspense,
} from "react";
import { createRoot } from "react-dom/client";
import { ProjectSchema, framesPerSecond } from "../core/project.ts";
import { RESOURCE_POLICY } from "../core/command/policy.ts";
import type { Project } from "../core/project.ts";
import type { RenderJob } from "../core/render.ts";
import type { ProjectHistory } from "../core/store.ts";
import Timeline from "./editor/components/Timeline";
import PreviewPlayer from "./editor/components/PreviewPlayer";
import type { TimelineClip } from "./editor/types";
import {
  createHistoryState,
  pushHistoryState,
  undoHistoryState,
  redoHistoryState,
} from "./editor/utils/historyState";
import { editorView } from "./adapter";
import { preferProxies, proxiesPreferred, useEditProxies } from "./proxies.ts";
import { ReferencePreview } from "./reference.tsx";
import { CreateWorkspace } from "./create/CreateWorkspace.tsx";
import { CREATE_STORY_TITLE } from "./create/create-story.ts";
import { ShotCards } from "./story/ShotCards.tsx";
import type { ReviseIntent } from "./create/revise-draft.ts";
import { StoryBrief } from "./story/StoryBrief.tsx";
import {
  WorkspacePanel,
  WorkspaceTabs,
  classicShell,
  useWorkspace,
} from "./workspaces/ProjectShell.tsx";
import { previewParity } from "../core/render/parity.ts";
import {
  direction,
  initialLang,
  saveLang,
  translate,
  formatNumber,
  formatDate,
  formatPercent,
  formatSeconds,
} from "./i18n.ts";
import {
  keptAsideAfter,
  keptAsideHandled,
  restoreAllowed,
} from "./restore-gate.ts";
import {
  forgetKeptAside,
  isKeptAside,
  keepAside,
  pageStorage,
  readKeptAside,
} from "./kept-aside-store.ts";
import type { Lang, MessageKey } from "./i18n.ts";
import {
  IDENTITY_TRANSFORM,
  isIdentityTransform,
  TransformEffectSchema,
  type TransformEffect,
} from "../core/effects/registry.ts";
import {
  applyLocal,
  deleteClip,
  FRAME_TICKS,
  frameTicksOf,
  setClipAnimation,
  dissolveSource,
  setClipDissolve,
  setClipSound,
  setClipTransform,
  splitClip,
  updateClips as applyClipUpdates,
} from "./edit-ops.ts";
import { operationsBetween, touched } from "./edit-diff.ts";
import { ANIMATION_ENABLED } from "../core/animation/flags.ts";
import { YamakanClient, YamakanError } from "../sdk/client.ts";
import { mediaUrl, sessionHeaders, startSession } from "./session.ts";
import { asElement } from "./create/create-elements.ts";
import { asPersonPack } from "./create/create-people.ts";
import { StudioCanvas } from "./studio/StudioCanvas.tsx";
import type { StudioClient } from "./studio/host/persistence.ts";
import { CinemaViewport } from "./cinema/CinemaViewport.tsx";
import type { Render3DHost } from "./cinema/Render3D.tsx";
import type { CinemaShotHost } from "./director/CinemaShot.tsx";
import type { CinemaProjectClient } from "./cinema/cinemaProject.ts";
import { DirectorPanel } from "./director/DirectorPanel.tsx";
import type { TakeApplyOutcome, TakeProposal } from "./director/take-review.ts";
import type { ProposalApplyOutcome } from "./director/proposal-review.ts";
import { Captions } from "./captions.tsx";
import type {
  Operation,
  OperationInput,
  OperationResult,
} from "../sdk/client.ts";
import "./editor/editor.css";
import "./style.css";
// The UI is a same-origin client of the shared command registry; its session
// cookie identifies the browser-ui principal.
const client = new YamakanClient({ headers: sessionHeaders });
// A status line: a message key (re-translated when the language changes)
// or text from elsewhere (service errors), shown as given.
type Status =
  string | { key: MessageKey; vars?: Record<string, string | number> };
const msg = (key: MessageKey, vars?: Record<string, string | number>) => ({
  key,
  vars,
});
const call = <O extends Operation>(
  operation: O,
  parameters: OperationInput<O>,
) => client.call(operation, parameters);
function App() {
  // Interface language: Arabic lays the page out right to left; the
  // timeline keeps left-to-right time.
  const [lang, setLang] = useState<Lang>(initialLang);
  // The Director's part of the Story page, opened by a shot card that sends a person to its review.
  const [directorOpen, setDirectorOpen] = useState(false);
  const [reviewShot, setReviewShot] = useState<{
    projectId: string;
    documentId: string;
    shotId: string;
    asked: number;
  } | null>(null);
  const t = (key: MessageKey, vars?: Record<string, string | number>) =>
    translate(lang, key, vars);
  // Notices and the source offer (MPR-209), loaded only when opened.
  const [aboutOpen, setAboutOpen] = useState(false);
  const aboutButton = useRef<HTMLButtonElement | null>(null);
  // Applied before paint, so an Arabic page never shows left to right
  // first; the choice is stored only when the user makes it.
  useLayoutEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = direction(lang);
  }, [lang]);
  const [history, setHistory] = useState<ReturnType<
      typeof createHistoryState<Project>
    > | null>(null),
    [projects, setProjects] = useState<any[]>([]),
    [message, setMessage] = useState<Status>(msg("status.initial")),
    [busy, setBusy] = useState(false),
    // null until edited: the default name follows the interface language.
    [name, setName] = useState<string | null>(null),
    [title, setTitle] = useState(""),
    [selected, setSelected] = useState<string | null>(null),
    [playhead, setPlayhead] = useState(0),
    [playing, setPlaying] = useState(false),
    [snapping, setSnapping] = useState(true),
    [activeTrack, setActiveTrack] = useState<string | null>(null),
    [job, setJob] = useState<RenderJob | null>(null),
    [tools, setTools] = useState(false),
    [catalog, setCatalog] = useState<string | null>(null),
    [downloadedDraft, setDownloadedDraft] = useState<Project | null>(null),
    // The change kept aside after a conflict, once the person has downloaded it: a restore, which
    // replaces it, waits until then (or until the person dismisses it).
    [downloadedUnapplied, setDownloadedUnapplied] = useState<Project | null>(
      null,
    ),
    // A change a conflict kept from being applied, offered for download.
    [unapplied, setUnapplied] = useState<Project | null>(null),
    [revisionHistory, setRevisionHistory] = useState<ProjectHistory | null>(
      null,
    ),
    // The local generation engine's health, read only and on request.
    [engine, setEngine] =
      useState<OperationResult<"yamakan.engines.local"> | null>(null),
    // Workspace backups, loaded on request.
    [backups, setBackups] =
      useState<OperationResult<"yamakan.workspace.backups"> | null>(null);
  // The workspace shell (YU-030), or the prior shell behind its flag.
  const [classic] = useState(classicShell);
  const { workspace, visited, open: showWorkspace } = useWorkspace();
  // Leaving Edit pauses playback (its player stays mounted, hidden).
  const openWorkspace = (next: Parameters<typeof showWorkspace>[0]) => {
    if (next !== "edit") setPlaying(false);
    showWorkspace(next);
  };
  const [studioOpen, setStudioOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const p = history?.present;
  // A shot that a person asked Create to make a take for, and the take they came back from it to.
  const [revise, setRevise] = useState<ReviseIntent | null>(null);
  const [shownTake, setShownTake] = useState<{
    projectId: string;
    documentId: string;
    shotId: string;
    takeId: string;
    asked: number;
  } | null>(null);
  const asks = useRef(0);
  useEffect(() => {
    setRevise(null);
    setShownTake(null);
  }, [p?.id]);
  // The one way into a revision: from a shot's card, a made video, and for the editor to use too.
  const startRevise = (at: Omit<ReviseIntent, "projectId" | "asked">) => {
    if (!p) return;
    setRevise({ ...at, projectId: p.id, asked: ++asks.current });
    openWorkspace("create");
  };
  // Frames per second of the open project (30 without one; YU-019) and the
  // flicks of one of its frames.
  const fps = p ? framesPerSecond(p) : 30;
  const frameTicks = p ? frameTicksOf(p) : FRAME_TICKS;
  // The latest history, also between renders: every change goes through
  // putHistory, and commits read their draft here, so a commit chained
  // behind another never pairs a new head with a stale draft (YU-015).
  const historyNow = useRef(history);
  // Whether a change kept aside after a conflict is handled, as of the last render, for commits.
  const keptAsideHandledNow = useRef(true);
  // The kept change's own record in this browser's storage (it survives a reload), or null when
  // storage refused it; and the kept change as of the last render, for what accept() decides.
  const keptRecord = useRef<string | null>(null);
  const [keptInBrowser, setKeptInBrowser] = useState(false);
  const unappliedNow = useRef<Project | null>(null);
  // The playhead, read when a caption cue is split (YU-024).
  const playheadNow = useRef(playhead);
  playheadNow.current = playhead;
  const putHistory = (
    next: typeof history | ((h: typeof history) => typeof history),
  ) => {
    const value =
      typeof next === "function"
        ? (next as (h: typeof history) => typeof history)(historyNow.current)
        : next;
    historyNow.current = value;
    setHistory(value);
  };
  const current = {
    get current() {
      return historyNow.current?.present;
    },
  };
  // The service's head of the open project: what the editor's change is
  // made from, and what a commit compares and swaps against (YU-015).
  const head = useRef<Project | null>(null);
  // Which opening of a project the head belongs to: opening, switching or
  // restoring starts a new one (a Studio save only moves the revision).
  const headGen = useRef(0);
  // Set while an action replaces the head (see replaceHead): no autosave starts or merges then.
  const replacingHead = useRef(false);
  const refresh = async () =>
    setProjects(await call("yamakan.project.list", {}));
  // A document save (Studio, captions) changes only the project's
  // documents: a draft based on the revision it replaced moves to the new
  // revision unchanged (the service carries documents forward on its next
  // save). A draft based on anything else is left alone, so its save still
  // meets another writer's changes.
  // Panels holding unsaved document work. An undo in the service restores a
  // whole snapshot, documents included, so it waits until they are saved.
  const unsavedDocuments = useRef(new Set<() => boolean>());
  const registerUnsaved = (isUnsaved: () => boolean) => {
    unsavedDocuments.current.add(isUnsaved);
    return () => {
      unsavedDocuments.current.delete(isUnsaved);
    };
  };
  const documentWorkUnsaved = () =>
    [...unsavedDocuments.current].some((isUnsaved) => isUnsaved());
  const documentSaved = (projectId: string, from: number, revision: number) =>
    putHistory((h) => {
      if (!h || h.present.id !== projectId || h.present.revision !== from)
        return h;
      const at = (x: Project) => ({ ...x, revision });
      const present = at(h.present);
      // The head moves with it (the same object when nothing is pending,
      // so no commit follows).
      if (head.current === h.present) head.current = present;
      else if (head.current?.id === projectId && head.current.revision === from)
        head.current = at(head.current);
      return {
        past: h.past.map(at),
        present,
        future: h.future.map(at),
      };
    });
  useEffect(() => {
    refresh().catch((e) =>
      setMessage(
        // No session: the page was opened without its launch link.
        e instanceof YamakanError && e.code === "UNAUTHENTICATED"
          ? msg("session.locked")
          : e.message,
      ),
    );
  }, []);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : t("error.operation"));
    } finally {
      setBusy(false);
    }
  };
  // MPR-303: a proposed edit applied (or discarded) as applyTake applies a take, under the
  // editor's busy state, a lost answer asked again under the same request id. Either one makes a new
  // revision, which the editor takes, so its next edit is not refused as stale.
  const settleProposal = async (
    operation: "yamakan.proposal.apply" | "yamakan.proposal.discard",
    args: Record<string, string>,
  ): Promise<ProposalApplyOutcome> => {
    const open = head.current;
    if (busy || !open) return { kind: "busy" };
    setBusy(true);
    try {
      const requestId = crypto.randomUUID();
      const send = () =>
        client.call(
          operation,
          {
            projectId: open.id,
            expectedRevision: open.revision,
            ...args,
          } as never,
          requestId,
        );
      const refusedByService = (e: unknown) =>
        e instanceof YamakanError && e.requestId !== null;
      const answer = await send().catch((e) => {
        if (refusedByService(e)) throw e;
        return send();
      });
      const project = ProjectSchema.parse(answer);
      if (head.current?.id === project.id) {
        accept(project);
        await refresh().catch(() => {});
      }
      return { kind: "applied", revision: project.revision };
    } catch (e) {
      return e instanceof YamakanError && e.requestId !== null
        ? { kind: "refused", code: e.code, message: e.message }
        : { kind: "unknown" };
    } finally {
      setBusy(false);
    }
  };
  const applyProposal = (proposalId: string, proposalHash: string) =>
    settleProposal("yamakan.proposal.apply", { proposalId, proposalHash });
  const discardProposal = (proposalId: string) =>
    settleProposal("yamakan.proposal.discard", { proposalId });
  // Under the editor's busy state, so no edit or project switch runs beside it.
  const applyTake = async (
    proposal: TakeProposal,
  ): Promise<TakeApplyOutcome> => {
    if (busy) return { kind: "busy" };
    setBusy(true);
    try {
      const requestId = crypto.randomUUID();
      const send = () =>
        client.call(
          "yamakan.take.apply",
          {
            projectId: proposal.projectId,
            expectedRevision: proposal.revision,
            proposal,
          } as never,
          requestId,
        );
      // A lost response is asked again under the same request id, which the
      // service answers with the original result.
      // An answer the service did not write (no request id, an unreadable
      // body) counts as lost too: the take may have landed.
      const refusedByService = (e: unknown) =>
        e instanceof YamakanError && e.requestId !== null;
      const answer = await send().catch((e) => {
        if (refusedByService(e)) throw e;
        return send();
      });
      const project = ProjectSchema.parse(answer);
      // The editor moved on while this ran: it stays where it is.
      if (head.current?.id === project.id) {
        accept(project);
        await refresh().catch(() => {});
      }
      return { kind: "applied", revision: project.revision };
    } catch (e) {
      return e instanceof YamakanError && e.requestId !== null
        ? { kind: "refused", code: e.code, message: e.message }
        : { kind: "unknown" };
    } finally {
      setBusy(false);
    }
  };
  const edit = (fn: (p: Project) => Project) => {
    // A restore replaces the head the edit would build on: the edit is not made, and says so.
    if (replacingHead.current) {
      setMessage(msg("status.restoringEdit"));
      return;
    }
    if (busy) return;
    putHistory((h) => {
      if (!h) return h;
      try {
        return pushHistoryState(h, ProjectSchema.parse(fn(h.present)));
      } catch (e) {
        setMessage(e instanceof Error ? e.message : t("error.edit"));
        return h;
      }
    });
  };
  // A file joins the project; its new asset, or null if it made none.
  const importMedia = async (p: Project, file: File) => {
    let made: any = null;
    if (!(await save())) return null;
    const r = await fetch(`/api/v1/projects/${p.id}/assets`, {
      method: "POST",
      headers: {
        ...sessionHeaders(),
        "X-Asset-Name": encodeURIComponent(file.name),
      },
      body: file,
    });
    const v = await r.json();
    if (!r.ok) throw new Error(v.error?.message || t("import.failed"));
    if (v.job) {
      // Variable-frame-rate video: wait for its constant-rate version.
      setMessage(msg("import.converting", { name: file.name }));
      let job = v.job;
      // Stop waiting (the job continues) after twice the
      // conversion time limit, queueing included.
      const deadline =
        Date.now() + 2000 * RESOURCE_POLICY.enforced.conversionWallSeconds;
      while (job.state === "QUEUED" || job.state === "RUNNING") {
        if (Date.now() > deadline)
          throw new Error(t("import.stillConverting", { name: file.name }));
        await new Promise((resolve) => setTimeout(resolve, 500));
        job = await call("yamakan.job.status", {
          jobId: job.id,
        });
      }
      if (job.state !== "COMPLETED")
        throw new Error(job.error || t("import.incomplete"));
      const opened = await call("yamakan.project.open", {
        projectId: p.id,
      });
      accept(opened);
      made =
        opened.assets.find(
          (a: { id: string }) => `asset:${a.id}` === job.artifact,
        ) ?? null;
      setMessage(msg("import.converted", { name: file.name }));
    } else {
      accept(v.project);
      made = v.asset;
      setMessage(msg("import.done", { name: v.asset.name }));
    }
    await refresh();
    return made;
  };
  // MPR-303: follows changes made elsewhere (an agent filing a proposal, another window's edit).
  // With nothing unsaved here, the editor moves to the new head and keeps the playhead and the
  // selection; with unsaved edits it says so, and their save meets the other change as any stale
  // save does (compare-and-swap on the head). The proposal review is told to read its list again.
  unappliedNow.current = unapplied;
  keptAsideHandledNow.current = keptAsideHandled(
    unapplied,
    downloadedUnapplied,
  );
  const [changedElsewhere, setChangedElsewhere] = useState(0);
  const changesCursor = useRef<{ projectId: string; cursor: number } | null>(
    null,
  );
  // The other head last told to the person, so a moved head is said once, not on every poll.
  const toldRevision = useRef<{ projectId: string; revision: number } | null>(
    null,
  );
  // The other head last counted (the proposal list refreshed for it), said or not.
  const countedRevision = useRef<{
    projectId: string;
    revision: number;
  } | null>(null);
  const followHead = (project: Project) => {
    const opened = ProjectSchema.parse(project);
    head.current = opened;
    headGen.current++;
    setUnapplied(null);
    putHistory(createHistoryState(opened));
    setRevisionHistory(null);
    setSelected((s) => (s && opened.clips.some((c) => c.id === s) ? s : null));
  };
  useEffect(() => {
    const projectId = p?.id;
    if (!projectId) return;
    let stopped = false;
    let following = false;
    const tick = async () => {
      if (stopped || following || document.visibilityState !== "visible")
        return;
      following = true;
      try {
        const known =
          changesCursor.current?.projectId === projectId
            ? changesCursor.current.cursor
            : undefined;
        const answer = (await call("yamakan.project.changes", {
          projectId,
          ...(known === undefined ? {} : { afterEventId: known }),
        } as never)) as unknown as {
          revision: number;
          cursor: number;
        };
        if (stopped) return;
        changesCursor.current = { projectId, cursor: answer.cursor };
        const mine = head.current;
        // Revisions only grow: an answer at or below the editor's head (one asked before an action
        // of this page moved it) says nothing new.
        if (!mine || mine.id !== projectId || answer.revision <= mine.revision)
          return;
        // An action of this page is running and will move the head itself.
        if (busy || replacingHead.current) return;
        // This page's own save may be on its way (or about to be sent): the head it reaches is
        // its own, so nothing is followed or said until it has settled.
        if (committing.current || pending.current !== undefined) return;
        const told =
          toldRevision.current?.projectId === projectId &&
          toldRevision.current.revision === answer.revision;
        // Each moved head refreshes the proposal list once, whether or not it is said.
        const counted =
          countedRevision.current?.projectId === projectId &&
          countedRevision.current.revision === answer.revision;
        if (!counted) {
          countedRevision.current = { projectId, revision: answer.revision };
          setChangedElsewhere((n) => n + 1);
        }
        const unsaved = Boolean(historyNow.current?.past.length || unapplied);
        if (unsaved) {
          // With a change kept aside, its notice already says the project changed elsewhere,
          // and the message line keeps what the person was last told to do; the move is said
          // (and counted as told) once the notice is closed.
          if (!told && !unapplied) {
            toldRevision.current = { projectId, revision: answer.revision };
            setMessage(msg("sync.changedElsewhere"));
          }
          return;
        }
        toldRevision.current = { projectId, revision: answer.revision };
        const opened = await call("yamakan.project.open", { projectId });
        // Only if nothing moved here meanwhile: a commit of this page's own wins.
        if (
          !stopped &&
          head.current?.id === projectId &&
          head.current.revision === mine.revision &&
          !historyNow.current?.past.length
        ) {
          followHead(opened);
          setMessage(
            msg("sync.followed", { revision: (opened as Project).revision }),
          );
        }
      } catch {
        // A missed poll is retried on the next one.
      } finally {
        following = false;
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [p?.id, unapplied, busy]);
  const accept = (project: Project) => {
    const opened = ProjectSchema.parse(project);
    head.current = opened;
    headGen.current++;
    // A change kept aside stays while the editor stays on its project (see keptAsideAfter); one
    // this browser kept for the opened project (before a reload or a restart) comes back. Decided
    // here, once, not inside a state update.
    const staying = keptAsideAfter(unappliedNow.current, opened.id);
    const stored = staying
      ? null
      : (readKeptAside<Project>(pageStorage(), opened.id)[0] ?? null);
    if (!staying) {
      keptRecord.current = stored?.id ?? null;
      setKeptInBrowser(Boolean(stored));
    }
    unappliedNow.current = staying ?? stored?.change ?? null;
    setUnapplied(unappliedNow.current);
    putHistory(createHistoryState(opened));
    setMessage(
      stored
        ? msg("conflict.restored")
        : msg("status.opened", {
            name: project.name,
            revision: project.revision,
          }),
    );
    setSelected(null);
    setPlayhead(0);
    setPlaying(false);
    setRevisionHistory(null);
    setDownloadedDraft(null);
    setDownloadedUnapplied((kept) => keptAsideAfter(kept, opened.id));
  };
  // Commits the editor's pending change as one batch of the typed
  // operations agents and tools use, compare-and-swap on the head it was
  // made from (YU-015). A change those operations cannot express exactly
  // stays a draft, for an explicit full save. Commits run one at a time;
  // editing goes on meanwhile, and what was edited during a commit is kept
  // on top of it and committed next.
  type Outcome = "unchanged" | "committed" | "draft" | "conflict";
  const committing = useRef<Promise<Outcome> | null>(null);
  const commit = (): Promise<Outcome> => {
    if (committing.current)
      return committing.current.then(
        () => commit(),
        () => commit(),
      );
    const work = commitOnce();
    committing.current = work;
    void work
      .finally(() => {
        if (committing.current === work) committing.current = null;
      })
      .catch(() => {});
    return work;
  };
  // Edits made on `from` (since it was committed), carried onto `onto`; null
  // when they do not apply there.
  const carry = (from: Project, to: Project, onto: Project) => {
    if (from === to) return onto;
    const later = operationsBetween(from, to);
    if (!later) return null;
    try {
      return later.length ? applyLocal(onto, later) : onto;
    } catch {
      return null;
    }
  };
  const commitOnce = async (): Promise<Outcome> => {
    const base = head.current,
      draft = current.current,
      gen = headGen.current;
    if (
      replacingHead.current ||
      !base ||
      !draft ||
      base.id !== draft.id ||
      base === draft
    )
      return "unchanged";
    const operations = operationsBetween(base, draft);
    if (operations === null) {
      setMessage(msg("status.draftNeedsSave"));
      return "draft";
    }
    if (!operations.length) {
      // A change undone by the next one: nothing is pending.
      putHistory((h) =>
        h && h.present === draft ? createHistoryState(base) : h,
      );
      return "unchanged";
    }
    const send = (revision: number, requestId: string) =>
      client.call(
        "yamakan.project.applyBatch",
        { projectId: base.id, expectedRevision: revision, operations },
        requestId,
      );
    let committed: Project;
    try {
      const requestId = crypto.randomUUID();
      // A lost response is asked again under the same request id, which
      // the service answers with the original result.
      committed = ProjectSchema.parse(
        await send(base.revision, requestId).catch((e) => {
          if (e instanceof YamakanError) throw e;
          return send(base.revision, requestId);
        }),
      );
    } catch (e) {
      if (!(e instanceof YamakanError && e.code === "REVISION_CONFLICT"))
        throw e;
      // Another writer moved the project. The change is applied to the
      // current version when its operations still apply there; otherwise
      // the current version is shown and the change is kept for download.
      // Nothing is overwritten.
      const fresh = ProjectSchema.parse(
        await call("yamakan.project.open", { projectId: base.id }),
      );
      // The editor moved on (another project, a restore): leave it be.
      if (headGen.current !== gen || replacingHead.current) return "unchanged";
      // Merged only when the two changes touch different things: the
      // other writer's edit to the same clip, track or scene is never
      // replaced by this one.
      const theirs = operationsBetween(base, fresh);
      const disjoint =
        theirs !== null &&
        ![...touched(operations)].some((id) => touched(theirs).has(id));
      let merged: Project | null = null;
      let applies = disjoint;
      try {
        if (applies) applyLocal(fresh, operations);
      } catch {
        applies = false;
      }
      if (applies) {
        const mergeId = crypto.randomUUID();
        try {
          merged = ProjectSchema.parse(
            await send(fresh.revision, mergeId).catch((e) => {
              if (e instanceof YamakanError) throw e;
              return send(fresh.revision, mergeId);
            }),
          );
        } catch (e) {
          // Refused by the service: kept for download. A lost connection
          // is an error, not a conflict (the batch may have landed).
          if (!(e instanceof YamakanError)) throw e;
          merged = null;
        }
      }
      if (headGen.current !== gen) return "unchanged";
      if (!merged) {
        // A change already kept aside and not yet downloaded is not replaced: this one stays the
        // editor's draft on its old head (the service refuses it as stale, so nothing is
        // overwritten), and the person handles the first change before saving again.
        if (!keptAsideHandledNow.current) {
          setMessage(msg("conflict.stillKept"));
          return "conflict";
        }
        head.current = fresh;
        const keptChange = current.current ?? draft;
        // A downloaded change this page kept is replaced: its record goes, the new one is written
        // under its own id (another tab's records are left).
        if (keptRecord.current)
          forgetKeptAside(pageStorage(), keptChange.id, keptRecord.current);
        const record = crypto.randomUUID();
        const stored = keepAside(pageStorage(), keptChange, record, Date.now());
        keptRecord.current = stored ? record : null;
        setKeptInBrowser(stored);
        unappliedNow.current = keptChange;
        setUnapplied(keptChange);
        putHistory(createHistoryState(fresh));
        setMessage(msg("status.conflictReloaded"));
        return "conflict";
      }
      committed = merged;
      setMessage(msg("status.mergedAfterConflict"));
    }
    // The editor moved on during the commit (another project, a restore,
    // a reload): the commit stands on the service; the editor is left be.
    if (headGen.current !== gen) return "unchanged";
    head.current = committed;
    const now = current.current;
    // What was edited during the commit, on top of the committed head.
    const carried = now && now !== draft ? carry(draft, now, committed) : null;
    const kept = carried === committed ? null : carried;
    putHistory(
      kept
        ? { past: [committed], present: kept, future: [] }
        : createHistoryState(committed),
    );
    // (What was kept is committed next: the [p] effect schedules it.)
    if (!kept && now === draft)
      setMessage(msg("status.saved", { revision: committed.revision }));
    return "committed";
  };
  // A finished gesture is committed once the pointer is released and the
  // editor has been still for a moment, so a drag or a slider becomes one
  // revision, not one per movement.
  const held = useRef(false);
  const pending = useRef<number | undefined>(undefined);
  // An action that replaces the head (a restore) runs with autosave held: a pending save is
  // dropped, and one already sent is not merged onto the new head when it meets a conflict, so the
  // revision the action makes is the head the editor opens.
  const replaceHead = async <T,>(work: () => Promise<T>) => {
    window.clearTimeout(pending.current);
    pending.current = undefined;
    replacingHead.current = true;
    try {
      return await work();
    } finally {
      replacingHead.current = false;
    }
  };
  const commitSoon = () => {
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(() => {
      pending.current = undefined;
      if (held.current) return commitSoon();
      if (!head.current || current.current === head.current) return;
      commit().catch((e) =>
        setMessage(e instanceof Error ? e.message : t("error.operation")),
      );
    }, 400);
  };
  useEffect(() => {
    const down = () => {
      held.current = true;
    };
    // A release outside the window (or leaving it) also ends the gesture.
    const up = () => {
      held.current = false;
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") held.current = false;
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
      document.removeEventListener("visibilitychange", hidden);
      window.clearTimeout(pending.current);
    };
  }, []);
  useEffect(() => {
    if (p && head.current && p !== head.current) commitSoon();
  }, [p]);
  // Undefined when the save did not land (a conflict kept the change aside, or one is already
  // kept aside): every caller that goes on to take a new head (accept) stops then, or the
  // person's draft would be replaced unseen.
  const save = async () => {
    if (!current.current) return;
    window.clearTimeout(pending.current);
    pending.current = undefined;
    const outcome = await commit();
    if (outcome === "conflict") return;
    if (outcome !== "draft") {
      await refresh();
      if (head.current)
        setMessage(msg("status.saved", { revision: head.current.revision }));
      return head.current ?? undefined;
    }
    const saved = await call("yamakan.project.save", {
      project: current.current,
      expectedRevision: current.current.revision,
    });
    accept(saved);
    await refresh();
    setMessage(msg("status.saved", { revision: saved.revision }));
    return saved as Project;
  };
  const sequenceDuration = p
    ? Math.max(
        0,
        ...p.clips.map((c) => (c.startFrame + c.durationFrames) / fps),
      )
    : 0;
  useEffect(() => {
    if (!playing || !p) return;
    const start = performance.now(),
      at = playhead,
      total = sequenceDuration;
    const timer = setInterval(() => {
      const pos = at + (performance.now() - start) / 1000;
      setPlayhead(Math.min(total, pos));
      if (pos >= total) setPlaying(false);
    }, 33);
    return () => clearInterval(timer);
  }, [playing, p?.id, sequenceDuration]);
  useEffect(() => {
    if (!job || ["COMPLETED", "FAILED", "CANCELLED"].includes(job.state))
      return;
    const timer = setInterval(() => {
      call("yamakan.job.status", { jobId: job.id })
        .then(setJob)
        .catch((e) => {
          setMessage(e.message);
          clearInterval(timer);
        });
    }, 500);
    return () => clearInterval(timer);
  }, [job?.id, job?.state]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      // Its own record is read again: another tab may have closed it.
      const keptOnlyHere =
        !!unapplied &&
        downloadedUnapplied !== unapplied &&
        !(
          keptRecord.current &&
          isKeptAside(pageStorage(), unapplied.id, keptRecord.current)
        );
      if ((history && history.past.length) || keptOnlyHere) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [history, unapplied, downloadedUnapplied]);
  // Edit proxies for the preview (YU-017): the viewer's choice, per browser.
  const [proxiesOn, setProxiesOn] = useState(proxiesPreferred);
  const proxies = useEditProxies(
    p?.id ?? null,
    p ? p.assets.filter((a) => a.kind === "video").map((a) => a.id) : [],
    proxiesOn,
    (operation, parameters) =>
      client.call(operation as never, parameters as never),
  );
  // While playing, the preview keeps the files it started with: a proxy
  // that becomes ready (or the toggle) takes effect at the next pause, so
  // no clip's media element is replaced mid-play.
  const shownProxies = useRef<ReadonlySet<string>>(new Set());
  if (!playing) shownProxies.current = proxiesOn ? proxies.ready : new Set();
  const view = p ? editorView(p, shownProxies.current) : null;
  // What the canvas preview shows only approximately (YU-018), once per
  // project value (the playhead re-renders this component every frame).
  const parity = useMemo(() => (p ? previewParity(p) : null), [p]);
  const withAsset = (
    p: Project,
    assetId: string,
    trackId?: string,
    time?: number,
    whole = false,
  ): Project => {
    const a = p.assets.find((a) => a.id === assetId);
    if (!a) throw new Error(t("error.assetMissing"));
    const kind = a.kind === "audio" ? "audio" : "video";
    const track = trackId
      ? p.tracks.find((x) => x.id === trackId)
      : p.tracks.find(
          (x) => x.id === activeTrack && x.kind === kind && !x.locked,
        ) ||
        p.tracks.find((x) => x.targeted && x.kind === kind && !x.locked) ||
        p.tracks.find((x) => x.kind === kind && !x.locked);
    if (!track || track.locked || track.kind !== kind)
      throw new Error(t("error.track"));
    const start =
      time === undefined
        ? Math.max(
            0,
            ...p.clips
              .filter((c) => c.trackId === track.id)
              .map((c) => c.startFrame + c.durationFrames),
          )
        : Math.round(time * fps);
    const clip = {
      id: crypto.randomUUID(),
      trackId: track.id,
      assetId: a.id,
      startFrame: start,
      durationFrames:
        a.kind === "image"
          ? Math.round(3 * fps)
          : whole
            ? a.durationFrames
            : Math.min(a.durationFrames, Math.round(5 * fps)),
      sourceFrame: 0,
      title: null as string | null,
      ...(a.kind === "video"
        ? {
            sound: {
              enabled: a.hasAudio === true,
              gainDb: 0,
              fadeInFrames: 0,
              fadeOutFrames: 0,
            },
          }
        : {}),
    };
    return { ...p, clips: [...p.clips, clip] };
  };
  const addAsset = (assetId: string, trackId?: string, time?: number) =>
    edit((p) => withAsset(p, assetId, trackId, time));
  // A whole generated video, or the reason it cannot be placed: tried first, since
  // an edit only reports to the status line.
  const placeWhole = (p: Project, assetId: string) => {
    if (busy) return t("status.working");
    try {
      ProjectSchema.parse(withAsset(p, assetId, undefined, undefined, true));
    } catch (e) {
      // A schema's message is all its issues, as JSON: the first says enough.
      const first = (e as { issues?: { message?: string }[] }).issues?.[0];
      return (
        first?.message ?? (e instanceof Error ? e.message : t("error.edit"))
      );
    }
    edit((now) => withAsset(now, assetId, undefined, undefined, true));
    return null;
  };
  const updateClips = (updates: TimelineClip[]) =>
    edit((p) => applyClipUpdates(p, updates));
  // The editor's parts, shared by the workspace shell (YU-030) and the
  // prior two-tab shell kept behind ?shell=classic.
  const topBar = (p: Project) => (
    <>
      {unapplied && unapplied.id === p.id ? (
        <div className="notice" role="alert">
          <p>{t("conflict.unapplied")}</p>
          <p>
            {t(
              downloadedUnapplied === unapplied
                ? "conflict.downloaded"
                : keptInBrowser
                  ? "conflict.howToRecover"
                  : "conflict.howToRecoverPageOnly",
            )}
          </p>
          <button
            onClick={() => {
              const url = URL.createObjectURL(
                new Blob([JSON.stringify(unapplied, null, 2)], {
                  type: "application/json",
                }),
              );
              const link = document.createElement("a");
              link.href = url;
              link.download = `yamakan-unapplied-${unapplied.id}.json`;
              link.click();
              setDownloadedUnapplied(unapplied);
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}
          >
            {t("conflict.download")}
          </button>
          <button
            onClick={() => {
              if (keptRecord.current)
                forgetKeptAside(
                  pageStorage(),
                  unapplied.id,
                  keptRecord.current,
                );
              keptRecord.current = null;
              setKeptInBrowser(false);
              unappliedNow.current = null;
              setUnapplied(null);
            }}
          >
            {t("conflict.dismiss")}
          </button>
        </div>
      ) : null}
      <div className="toolbar">
        <div>
          <h1 dir="auto">{p.name}</h1>
          <small>
            {t("projects.revision", { revision: p.revision })}
            {history?.past.length ? ` · ${t("toolbar.unsaved")}` : ""}
          </small>
        </div>
        <div className="actions">
          <button
            disabled={busy}
            onClick={() => {
              // A change not yet committed is taken back locally;
              // committed ones by the service's history, which
              // undoes only this writer's own steps.
              if (history?.past.length) {
                window.clearTimeout(pending.current);
                pending.current = undefined;
                putHistory((h) => h && undoHistoryState(h));
                return;
              }
              if (documentWorkUnsaved()) {
                setMessage(msg("status.documentUnsaved"));
                return;
              }
              run(async () => {
                const undone = ProjectSchema.parse(
                  await call("yamakan.project.undo", {
                    projectId: p.id,
                    expectedRevision: head.current?.revision ?? p.revision,
                  }),
                );
                head.current = undone;
                putHistory(createHistoryState(undone));
                setMessage(msg("status.saved", { revision: undone.revision }));
              });
            }}
          >
            {t("action.undo")}
          </button>
          <button
            disabled={busy}
            onClick={() => {
              if (history?.future.length) {
                putHistory((h) => h && redoHistoryState(h));
                return;
              }
              if (documentWorkUnsaved()) {
                setMessage(msg("status.documentUnsaved"));
                return;
              }
              run(async () => {
                const redone = ProjectSchema.parse(
                  await call("yamakan.project.redo", {
                    projectId: p.id,
                    expectedRevision: head.current?.revision ?? p.revision,
                  }),
                );
                head.current = redone;
                putHistory(createHistoryState(redone));
                setMessage(msg("status.saved", { revision: redone.revision }));
              });
            }}
          >
            {t("action.redo")}
          </button>
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                await save();
              })
            }
          >
            {t("action.save")}
          </button>
          <button
            className="primary"
            disabled={
              busy ||
              !p.clips.length ||
              (job && ["QUEUED", "RUNNING"].includes(job.state)) ||
              false
            }
            onClick={() =>
              run(async () => {
                const saved = await save();
                if (saved)
                  setJob(
                    await call("yamakan.export.video", {
                      projectId: saved.id,
                      idempotencyKey: crypto.randomUUID(),
                    }),
                  );
              })
            }
          >
            {t("action.export")}
          </button>
        </div>
      </div>
    </>
  );
  const scenesPanel = (p: Project) => (
    <>
      <h2>{t("scene.heading")}</h2>
      <button
        disabled={busy}
        onClick={() =>
          edit((p) => ({
            ...p,
            scenes: [
              ...p.scenes,
              {
                id: crypto.randomUUID(),
                name: t("scene.default", {
                  n: p.scenes.length + 1,
                }),
                referenceAssetId:
                  p.assets.find((a) => a.kind === "image")?.id || null,
                camera: {
                  focalLengthMm: 50,
                  shotScale: "medium",
                  movement: "static",
                },
              },
            ],
          }))
        }
      >
        {t("scene.add")}
      </button>
      {p.scenes.map((s) => (
        <div className="scene" key={s.id}>
          <label>
            {t("scene.name")}
            <input
              dir="auto"
              value={s.name}
              maxLength={120}
              onChange={(e) =>
                edit((p) => ({
                  ...p,
                  scenes: p.scenes.map((x) =>
                    x.id === s.id ? { ...x, name: e.target.value } : x,
                  ),
                }))
              }
            />
          </label>
          <label>
            {t("scene.focal")}
            <input
              type="number"
              min="8"
              max="300"
              value={s.camera.focalLengthMm}
              onChange={(e) =>
                edit((p) => ({
                  ...p,
                  scenes: p.scenes.map((x) =>
                    x.id === s.id
                      ? {
                          ...x,
                          camera: {
                            ...x.camera,
                            focalLengthMm: Number(e.target.value),
                          },
                        }
                      : x,
                  ),
                }))
              }
            />
          </label>
          <label>
            {t("scene.scale")}
            <select
              value={s.camera.shotScale}
              onChange={(e) =>
                edit((p) => ({
                  ...p,
                  scenes: p.scenes.map((x) =>
                    x.id === s.id
                      ? {
                          ...x,
                          camera: {
                            ...x.camera,
                            shotScale: e.target.value as any,
                          },
                        }
                      : x,
                  ),
                }))
              }
            >
              {(["wide", "medium", "close"] as const).map((v) => (
                <option key={v} value={v}>
                  {t(`scene.scale.${v}`)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("scene.movement")}
            <select
              value={s.camera.movement}
              onChange={(e) =>
                edit((p) => ({
                  ...p,
                  scenes: p.scenes.map((x) =>
                    x.id === s.id
                      ? {
                          ...x,
                          camera: {
                            ...x.camera,
                            movement: e.target.value as any,
                          },
                        }
                      : x,
                  ),
                }))
              }
            >
              {(["static", "dolly", "pan", "orbit"] as const).map((v) => (
                <option key={v} value={v}>
                  {t(`scene.movement.${v}`)}
                </option>
              ))}
            </select>
          </label>
        </div>
      ))}
      <p className="hint">{t("hint.camera")}</p>
    </>
  );
  const jobPanel = () => (
    <>
      {job && (
        <div className="job" role="status">
          <strong>{t(`job.${job.state}`)}</strong>
          <progress max="1" value={job.progress} />
          <small>{formatPercent(lang, job.progress)}</small>
          {["QUEUED", "RUNNING"].includes(job.state) && (
            <button
              onClick={() =>
                run(async () =>
                  setJob(
                    await call("yamakan.job.cancel", {
                      jobId: job.id,
                    }),
                  ),
                )
              }
            >
              {t("job.cancel")}
            </button>
          )}
          {job.state === "COMPLETED" && (
            <a
              className="download"
              href={mediaUrl(`/api/v1/jobs/${job.id}/artifact`)}
            >
              {t("job.download")}
            </a>
          )}
          {job.error && (
            <p className="error" dir="auto">
              {job.error}
            </p>
          )}
        </div>
      )}
    </>
  );
  const studioPanel = () => (
    <>
      <h2>{t("studio.title")}</h2>
      <p>{t("studio.intro")}</p>
      <StudioCanvas
        forceMount={
          new URLSearchParams(window.location.search).get("studioQ8") === "1"
        }
        project={p ? { id: p.id, revision: p.revision } : null}
        client={client as unknown as StudioClient}
        t={(key) => t(key)}
        onSaved={documentSaved}
        registerUnsaved={registerUnsaved}
      />
    </>
  );
  // The Cinema page's Blender render: the service's commands, and the editor's own placing.
  const render3dHost = (p: Project): Render3DHost => ({
    capability: () => call("yamakan.cinema.renderCapability", {}),
    start: (settings) =>
      call("yamakan.cinema.render", { projectId: p.id, settings }),
    status: (jobId) => call("yamakan.job.status", { jobId }),
    cancel: (jobId) => call("yamakan.job.cancel", { jobId }),
    // Only when the person chooses: the editor's work is saved, the project reopened (the new
    // video is in it) and the whole video placed, as one step under the editor's busy state.
    // A save that met a conflict stops here, so its notice and unapplied change stay.
    place: (assetId) =>
      new Promise((resolve) => {
        let why: string | null = t("status.working");
        void run(async () => {
          why = t("error.operation");
          await placeRendered(p.id, assetId).then(
            (r) => (why = r),
            (e: unknown) => (why = e instanceof Error ? e.message : String(e)),
          );
        }).finally(() => resolve(why));
      }),
  });
  // Saves, reopens and places, inside the editor's busy state: null when placed, or why not.
  const placeRendered = async (
    projectId: string,
    assetId: string,
  ): Promise<string | null> => {
    if (!(await save())) return t("render3d.placeUnsaved");
    const opened = ProjectSchema.parse(
      await call("yamakan.project.open", { projectId }),
    );
    let placed: Project;
    try {
      placed = ProjectSchema.parse(
        withAsset(opened, assetId, undefined, undefined, true),
      );
    } catch (e) {
      // A schema's message is all its issues, as JSON: the first says enough.
      const first = (e as { issues?: { message?: string }[] }).issues?.[0];
      return (
        first?.message ?? (e instanceof Error ? e.message : t("error.edit"))
      );
    }
    accept(opened);
    putHistory((h) => (h ? pushHistoryState(h, placed) : h));
    await refresh();
    return null;
  };
  // The Director's Cinema shot, placed: under the editor's busy state, the editor's work saved
  // first, then the story with its new take, then the story on the timeline (assembled if none
  // of it is there yet, else the shot's clip switched to the new take), then the project
  // reopened.
  const cinemaShotHost = (p: Project): CinemaShotHost => ({
    place: (next) =>
      new Promise((resolve) => {
        let why: string | null = t("status.working");
        void run(async () => {
          why = t("error.operation");
          // A save that met a conflict stops here, so its notice and unapplied change stay;
          // past it, the project is reopened whatever happens.
          if (!(await save())) {
            why = t("render3d.placeUnsaved");
            return;
          }
          try {
            // The render added its video to the project since the editor last read it: the
            // story is saved against the project as it is now (the editor's work is saved).
            const current = (await call("yamakan.project.open", {
              projectId: p.id,
            })) as Project;
            // Which of the story's shots the timeline holds, decided before anything is written
            // and as assembly decides it (a shot is there while its id is, even with its clips
            // removed): none, and the story is assembled; this shot, and its clip shows the new
            // take; others only, or this shot without its clip, and nothing is done.
            const there = new Map(
              current.scenes.flatMap((sc) =>
                (sc.shots ?? []).map((sh) => [sh.id, sh] as const),
              ),
            );
            const mine = there.get(next.shotId);
            const storyShots = next.story.scenes.flatMap((sc) =>
              sc.shots.map((sh) => sh.id),
            );
            if (!mine && storyShots.some((id) => there.has(id))) {
              why = t("directorCinema.partlyPlaced");
              return;
            }
            if (mine && mine.clipIds.length === 0) {
              why = t("directorCinema.clipRemoved");
              return;
            }
            // A retry (the story was saved by an earlier Place) goes on only if the story still
            // selects this take; else another take would be placed in its name.
            const selected = next.story.scenes
              .flatMap((sc) => sc.shots)
              .find((sh) => sh.id === next.shotId)?.selectedTakeId;
            if (!next.saveStory && selected !== next.takeId) {
              why = t("directorCinema.takeChanged");
              return;
            }
            // Already the shot's clip after an earlier Place saved the story: nothing left here.
            const showing =
              !next.saveStory &&
              mine &&
              current.clips.some(
                (c) =>
                  mine.clipIds.includes(c.id) && c.assetId === next.assetId,
              );
            if (showing) {
              why = null;
              return;
            }
            const track = current.tracks.find((x) => x.kind === "video");
            if (!track) throw new Error(t("error.edit"));
            // Saved unless an earlier Place saved it already.
            if (next.saveStory)
              await call("yamakan.story.save", {
                projectId: p.id,
                expectedRevision: current.revision,
                documentId: next.documentId,
                expectedContentHash: next.expectedContentHash,
                story: next.story,
                records: [{ takeId: next.takeId, from: { jobId: next.jobId } }],
              } as any);
            const saved = (await call("yamakan.project.open", {
              projectId: p.id,
            })) as Project;
            if (!mine)
              await call("yamakan.story.assemble", {
                projectId: p.id,
                expectedRevision: saved.revision,
                documentId: next.documentId,
                trackId: track.id,
              });
            else {
              const proposal = (await call("yamakan.take.proposeReplace", {
                projectId: p.id,
                documentId: next.documentId,
                shotId: next.shotId,
                takeId: next.takeId,
              })) as any;
              await call("yamakan.take.apply", {
                projectId: p.id,
                expectedRevision: proposal.revision,
                proposal,
              } as any);
            }
            why = null;
          } catch (e) {
            why = e instanceof Error ? e.message : String(e);
          } finally {
            // Whatever got written, the editor and the panel go on from the project as it is.
            try {
              accept(await call("yamakan.project.open", { projectId: p.id }));
              await refresh();
            } catch (e) {
              why ??= e instanceof Error ? e.message : String(e);
            }
          }
        }).finally(() => resolve(why));
      }),
  });
  // Saving a story's words, from the Story page and from Create's offer (MPR-106).
  const storyHost = (project: Project) => ({
    client: {
      call: (
        operation: string,
        parameters: Record<string, unknown>,
        requestId?: string,
      ) => client.call(operation as never, parameters as never, requestId),
    },
    unsaved: Boolean(history?.past.length || unapplied),
    onSaved: documentSaved,
    // A save that met a conflict stops here, so its notice and unapplied change stay.
    onReload: () =>
      run(async () => {
        if (head.current?.id !== project.id || unapplied) return;
        if (!(await save()) || head.current?.id !== project.id) return;
        accept(await call("yamakan.project.open", { projectId: project.id }));
      }),
  });
  const cinemaPanel = (active = true) => (
    <>
      <h2>{t("cinema.title")}</h2>
      <p>{t("cinema.intro")}</p>
      <CinemaViewport
        active={active}
        t={t}
        project={p ? { id: p.id, revision: p.revision } : null}
        client={client as unknown as CinemaProjectClient}
        onSaved={documentSaved}
        registerUnsaved={registerUnsaved}
        render3d={p ? render3dHost(p) : undefined}
      />
    </>
  );
  // The project's production plan, as its own section: nine stages, approvals and what is next.
  const planPanel = () =>
    p ? (
      <PanelBoundary fallback={<p role="status">{t("plan.unknown")}</p>}>
        <Suspense fallback={<p role="status">{t("plan.loading")}</p>}>
          <ProductionPlan
            key={p.id}
            projectId={p.id}
            revision={p.revision}
            lang={lang}
            client={{
              call: (operation, parameters) =>
                client.call(operation as never, parameters as never),
            }}
          />
        </Suspense>
      </PanelBoundary>
    ) : null;
  const directorPanel = () => (
    <>
      <h2>{t("director.title")}</h2>
      <p>{t("director.intro")}</p>
      {/* A new panel per project: no run of another project stays up. */}
      <DirectorPanel
        key={p?.id ?? "none"}
        projectId={p?.id ?? null}
        revision={p?.revision ?? null}
        t={t}
        client={{
          call: (operation, parameters) =>
            client.call(operation as never, parameters as never),
        }}
        unsaved={Boolean(history?.past.length || unapplied)}
        assetName={(id) => p?.assets.find((x) => x.id === id)?.name ?? null}
        applyTake={applyTake}
        cinemaShot={p ? cinemaShotHost(p) : undefined}
        focusShot={reviewShot}
      />
    </>
  );
  const catalogPanel = () => (
    <>
      <PanelBoundary fallback={<p role="status">{t("agents.unread")}</p>}>
        <Suspense fallback={<p role="status">{t("agents.loading")}</p>}>
          <AgentAccess
            client={{
              call: (operation, parameters) =>
                client.call(operation as never, parameters as never),
            }}
            t={t}
            lang={lang}
          />
        </Suspense>
      </PanelBoundary>
      <pre>npm run cli -- yamakan.project.list {"{}"}</pre>
      {/* Shown here: a new tab would hold no session. */}
      <p>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () =>
              setCatalog(JSON.stringify(await client.catalog(), null, 2)),
            )
          }
        >
          {t("tools.catalog")}
        </button>
      </p>
      {catalog && (
        <pre className="catalog" dir="ltr">
          {catalog}
        </pre>
      )}
      <p>{t("tools.jobs")}</p>
    </>
  );
  const editPanel = (
    p: Project,
    view: NonNullable<ReturnType<typeof editorView>>,
    classic: boolean,
  ) => (
    <>
      <div className="production">
        <section className="preview">
          <PreviewPlayer
            timelineClips={view.clips}
            timelineTracks={view.tracks}
            mediaItems={view.media}
            playheadPosition={playhead}
            isPlaying={playing}
            onTogglePlayback={() => setPlaying((x) => !x)}
            canvasWidth={p.width}
            canvasHeight={p.height}
            aspectStyle={{ aspectRatio: `${p.width}/${p.height}` }}
            showControls
            clipStatusLabel={t("preview.clipStatus", {
              count: view.clips.length,
            })}
          />
          <div className="transport">
            <label className="proxy-toggle">
              <input
                type="checkbox"
                data-testid="proxy-toggle"
                checked={proxiesOn}
                onChange={(e) => {
                  setProxiesOn(e.target.checked);
                  preferProxies(e.target.checked);
                }}
              />{" "}
              {t("proxy.toggle")}
            </label>
            <span
              data-testid="proxy-status"
              data-proxies-ready={proxies.ready.size}
            >
              {proxiesOn
                ? t("proxy.summary", {
                    ready: proxies.ready.size,
                    total: proxies.total,
                    building: proxies.building,
                  })
                : t("proxy.off")}
            </span>
            <button
              onClick={() => setPlaying((x) => !x)}
              disabled={!p.clips.length}
            >
              {playing ? t("transport.pause") : t("transport.play")}
            </button>
            <input
              aria-label={t("transport.playhead")}
              type="range"
              min="0"
              step={1 / fps}
              max={Math.max(
                1,
                ...p.clips.map((c) => (c.startFrame + c.durationFrames) / fps),
              )}
              value={playhead}
              onChange={(e) => {
                setPlaying(false);
                setPlayhead(Number(e.target.value));
              }}
            />
            <span>
              {t("transport.seconds", {
                seconds: formatSeconds(lang, playhead),
              })}
            </span>
          </div>
          {parity ? (
            <p
              className="parity"
              data-testid="preview-parity"
              data-exact={String(parity.exact)}
              data-approximations={parity.approximations
                .map((a) => a.kind)
                .join(",")}
            >
              {parity.exact
                ? t("parity.exact")
                : t("parity.approximate", {
                    list: parity.approximations
                      .map((a) => t(`parity.${a.kind}`))
                      .join(lang === "ar" ? "، " : ", "),
                  })}
            </p>
          ) : null}
          <ReferencePreview
            projectId={p.id}
            revision={p.revision}
            frame={Math.round(playhead * fps)}
            totalFrames={Math.max(
              0,
              ...p.clips.map((c) => c.startFrame + c.durationFrames),
            )}
            unsaved={Boolean(history?.past.length)}
            playing={playing}
            onSave={() => run(async () => void (await save()))}
            t={t}
          />
        </section>
        <section className="inspector">
          {classic ? scenesPanel(p) : null}
          <h2>{t("clip.sound.heading")}</h2>
          {(() => {
            const clip = p.clips.find((c) => c.id === selected);
            const asset = clip?.assetId
              ? p.assets.find((a) => a.id === clip.assetId)
              : null;
            const track = clip
              ? p.tracks.find((tr) => tr.id === clip.trackId)
              : null;
            if (
              !clip ||
              clip.title !== null ||
              track?.kind !== "video" ||
              asset?.kind !== "video"
            )
              return <p className="hint">{t("clip.sound.notVideo")}</p>;
            if (asset.hasAudio === false)
              return <p className="hint">{t("clip.sound.noAudio")}</p>;
            const sound = clip.sound ?? {
              enabled: false,
              gainDb: 0,
              fadeInFrames: 0,
              fadeOutFrames: 0,
            };
            return (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={sound.enabled}
                    disabled={busy}
                    onChange={(e) =>
                      edit((proj) =>
                        setClipSound(proj, clip.id, {
                          enabled: e.target.checked,
                        }),
                      )
                    }
                  />{" "}
                  {t("clip.sound.enable")}
                </label>
                <label>
                  {t("clip.sound.gain")}
                  <input
                    type="number"
                    min={-60}
                    max={12}
                    step={0.5}
                    disabled={busy || !sound.enabled}
                    value={sound.gainDb ?? 0}
                    onChange={(e) =>
                      edit((proj) =>
                        setClipSound(proj, clip.id, {
                          gainDb: Number(e.target.value),
                        }),
                      )
                    }
                  />
                </label>
              </>
            );
          })()}
          <h2>{t("clip.dissolve.heading")}</h2>
          {(() => {
            const clip = p.clips.find((c) => c.id === selected);
            const track = clip
              ? p.tracks.find((tr) => tr.id === clip.trackId)
              : null;
            const from =
              clip && track?.kind === "video" ? dissolveSource(p, clip) : null;
            if (!clip || (!from && !clip.transition))
              return <p className="hint">{t("clip.dissolve.none")}</p>;
            const apply = (frames: number | null) =>
              edit((proj) => setClipDissolve(proj, clip.id, frames));
            const length = clip.transition?.durationFrames ?? 12;
            return (
              <div
                data-testid="clip-dissolve-panel"
                key={`${clip.id}${length}`}
              >
                <label>
                  {t("clip.dissolve.frames")}
                  <input
                    type="number"
                    data-testid="clip-dissolve-frames"
                    min={2}
                    step={2}
                    disabled={busy}
                    defaultValue={length}
                  />
                </label>
                <button
                  type="button"
                  data-testid="clip-dissolve-apply"
                  disabled={busy}
                  onClick={(e) => {
                    const input = e.currentTarget.parentElement?.querySelector(
                      "input",
                    ) as HTMLInputElement;
                    const frames = Number(input.value);
                    if (Number.isInteger(frames) && frames >= 2) apply(frames);
                    else setMessage(msg("clip.dissolve.length"));
                  }}
                >
                  {t("clip.dissolve.apply")}
                </button>{" "}
                {clip.transition ? (
                  <button
                    type="button"
                    data-testid="clip-dissolve-remove"
                    disabled={busy}
                    onClick={() => apply(null)}
                  >
                    {t("clip.dissolve.remove")}
                  </button>
                ) : null}
              </div>
            );
          })()}
          <h2>{t("clip.transform.heading")}</h2>
          {(() => {
            const clip = p.clips.find((c) => c.id === selected);
            const asset = clip?.assetId
              ? p.assets.find((a) => a.id === clip.assetId)
              : null;
            const track = clip
              ? p.tracks.find((tr) => tr.id === clip.trackId)
              : null;
            if (
              !clip ||
              clip.title !== null ||
              track?.kind !== "video" ||
              (asset?.kind !== "video" && asset?.kind !== "image")
            )
              return <p className="hint">{t("clip.transform.none")}</p>;
            const current =
              clip.effects?.find((e) => e.type === "transform") ??
              IDENTITY_TRANSFORM;
            // Percent in the panel, thousandths in the project; inputs
            // outside the bounds are clamped, never stored.
            const pct = (v: number) => Math.round(v) / 10;
            const set = (patch: Partial<TransformEffect>) => {
              const next = {
                ...current,
                ...patch,
                crop: { ...current.crop, ...patch.crop },
              };
              if (!TransformEffectSchema.safeParse(next).success) return;
              edit((proj) => setClipTransform(proj, clip.id, next));
            };
            const field = (
              key: MessageKey,
              value: number,
              min: number,
              max: number,
              apply: (permille: number) => Partial<TransformEffect>,
              testId: string,
            ) => (
              <label>
                {t(key)}
                {/* Typed freely; committed (clamped) on blur or Enter, so a
                    half-typed value is never stored. A new stored value
                    resets the field (its key). */}
                <input
                  key={`${testId}:${value}`}
                  type="number"
                  min={min / 10}
                  max={max / 10}
                  step={1}
                  disabled={busy}
                  defaultValue={pct(value)}
                  data-testid={testId}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  onBlur={(e) => {
                    const text = e.currentTarget.value.trim();
                    const n = Number(text);
                    if (text === "" || !Number.isFinite(n)) {
                      e.currentTarget.value = String(pct(value));
                      return;
                    }
                    const permille = Math.round(
                      Math.min(max, Math.max(min, n * 10)),
                    );
                    if (permille === value) {
                      e.currentTarget.value = String(pct(value));
                      return;
                    }
                    set(apply(permille));
                  }}
                />
              </label>
            );
            const crop = current.crop;
            return (
              <div data-testid="clip-transform-panel" key={clip.id}>
                {field(
                  "clip.transform.scale",
                  current.scale,
                  100,
                  4000,
                  (v) => ({ scale: v }),
                  "transform-scale",
                )}
                {field(
                  "clip.transform.offsetX",
                  current.offsetX,
                  -1000,
                  1000,
                  (v) => ({ offsetX: v }),
                  "transform-offset-x",
                )}
                {field(
                  "clip.transform.offsetY",
                  current.offsetY,
                  -1000,
                  1000,
                  (v) => ({ offsetY: v }),
                  "transform-offset-y",
                )}
                {field(
                  "clip.transform.cropLeft",
                  crop.left,
                  0,
                  900 - crop.right,
                  (v) => ({ crop: { ...crop, left: v } }),
                  "transform-crop-left",
                )}
                {field(
                  "clip.transform.cropTop",
                  crop.top,
                  0,
                  900 - crop.bottom,
                  (v) => ({ crop: { ...crop, top: v } }),
                  "transform-crop-top",
                )}
                {field(
                  "clip.transform.cropRight",
                  crop.right,
                  0,
                  900 - crop.left,
                  (v) => ({ crop: { ...crop, right: v } }),
                  "transform-crop-right",
                )}
                {field(
                  "clip.transform.cropBottom",
                  crop.bottom,
                  0,
                  900 - crop.top,
                  (v) => ({ crop: { ...crop, bottom: v } }),
                  "transform-crop-bottom",
                )}
                <button
                  type="button"
                  disabled={busy || isIdentityTransform(current)}
                  data-testid="transform-reset"
                  onClick={() =>
                    edit((proj) =>
                      setClipTransform(proj, clip.id, IDENTITY_TRANSFORM),
                    )
                  }
                >
                  {t("clip.transform.reset")}
                </button>
                <p className="hint">{t("clip.transform.cropHint")}</p>
              </div>
            );
          })()}
          {ANIMATION_ENABLED ? (
            <>
              <h2>{t("clip.animation.heading")}</h2>
              {(() => {
                const clip = p.clips.find((c) => c.id === selected);
                if (!clip || clip.title !== null)
                  return <p className="hint">{t("clip.animation.none")}</p>;
                const opacity = clip.animation?.opacity?.keys ?? [];
                const volume = clip.animation?.volume?.keys ?? [];
                const startOp = opacity.find((k) => k.time === 0)?.value ?? 1;
                const endOp =
                  opacity.find(
                    (k) =>
                      k.time ===
                      Math.max(0, clip.durationFrames - 1) * frameTicks,
                  )?.value ??
                  opacity[opacity.length - 1]?.value ??
                  1;
                const startVol = volume.find((k) => k.time === 0)?.value ?? 1;
                const endVol =
                  volume.find(
                    (k) =>
                      k.time ===
                      Math.max(0, clip.durationFrames - 1) * frameTicks,
                  )?.value ??
                  volume[volume.length - 1]?.value ??
                  1;
                const endTicks =
                  Math.max(0, clip.durationFrames - 1) * frameTicks;
                return (
                  <div data-testid="clip-animation-panel" key={clip.id}>
                    <p className="hint">{t("clip.animation.hint")}</p>
                    <label>
                      {t("clip.animation.startOpacity")}
                      <input
                        type="number"
                        min={0}
                        max={1}
                        step={0.05}
                        disabled={busy}
                        defaultValue={startOp}
                        id="anim-start-opacity"
                      />
                    </label>
                    <label>
                      {t("clip.animation.endOpacity")}
                      <input
                        type="number"
                        min={0}
                        max={1}
                        step={0.05}
                        disabled={busy}
                        defaultValue={endOp}
                        id="anim-end-opacity"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const startEl = document.getElementById(
                          "anim-start-opacity",
                        ) as HTMLInputElement | null;
                        const endEl = document.getElementById(
                          "anim-end-opacity",
                        ) as HTMLInputElement | null;
                        const s = Number(startEl?.value ?? 1);
                        const e = Number(endEl?.value ?? 1);
                        edit((proj) => {
                          const live = proj.clips.find((c) => c.id === clip.id);
                          return setClipAnimation(proj, clip.id, {
                            opacity: {
                              keys: [
                                {
                                  id: "opacity-start",
                                  time: 0,
                                  value: s,
                                  segmentToNext: "linear",
                                  tangentMode: "auto",
                                },
                                {
                                  id: "opacity-end",
                                  time: endTicks,
                                  value: e,
                                  segmentToNext: "linear",
                                  tangentMode: "auto",
                                },
                              ],
                            },
                            ...(live?.animation?.volume
                              ? { volume: live.animation.volume }
                              : {}),
                          });
                        });
                      }}
                    >
                      {t("clip.animation.apply")}
                    </button>
                    <label>
                      {t("clip.animation.startVolume")}
                      <input
                        type="number"
                        min={0}
                        max={4}
                        step={0.05}
                        disabled={busy}
                        defaultValue={startVol}
                        id="anim-start-volume"
                      />
                    </label>
                    <label>
                      {t("clip.animation.endVolume")}
                      <input
                        type="number"
                        min={0}
                        max={4}
                        step={0.05}
                        disabled={busy}
                        defaultValue={endVol}
                        id="anim-end-volume"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const startEl = document.getElementById(
                          "anim-start-volume",
                        ) as HTMLInputElement | null;
                        const endEl = document.getElementById(
                          "anim-end-volume",
                        ) as HTMLInputElement | null;
                        const s = Number(startEl?.value ?? 1);
                        const e = Number(endEl?.value ?? 1);
                        edit((proj) => {
                          const live = proj.clips.find((c) => c.id === clip.id);
                          return setClipAnimation(proj, clip.id, {
                            ...(live?.animation?.opacity
                              ? { opacity: live.animation.opacity }
                              : {}),
                            volume: {
                              keys: [
                                {
                                  id: "volume-start",
                                  time: 0,
                                  value: s,
                                  segmentToNext: "linear",
                                  tangentMode: "auto",
                                },
                                {
                                  id: "volume-end",
                                  time: endTicks,
                                  value: e,
                                  segmentToNext: "linear",
                                  tangentMode: "auto",
                                },
                              ],
                            },
                          });
                        });
                      }}
                    >
                      {t("clip.animation.applyVolume")}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !clip.animation}
                      onClick={() =>
                        edit((proj) => setClipAnimation(proj, clip.id, null))
                      }
                    >
                      {t("clip.animation.clear")}
                    </button>
                  </div>
                );
              })()}
            </>
          ) : null}
          <h2>{t("title.heading")}</h2>
          <label>
            {t("title.text")}
            <input
              dir="auto"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={500}
            />
          </label>
          <button
            disabled={!title || busy}
            onClick={() =>
              edit((p) => {
                const track = {
                  id: crypto.randomUUID(),
                  name: "Titles",
                  kind: "video" as const,
                  muted: false,
                  locked: false,
                };
                return {
                  ...p,
                  tracks: [...p.tracks, track],
                  clips: [
                    ...p.clips,
                    {
                      id: crypto.randomUUID(),
                      trackId: track.id,
                      assetId: null,
                      startFrame: 0,
                      durationFrames: Math.round(3 * fps),
                      sourceFrame: 0,
                      title,
                    },
                  ],
                };
              })
            }
          >
            {t("title.add")}
          </button>
          {classic ? jobPanel() : null}
        </section>
      </div>
      {/* Time runs left to right in every interface language. */}
      <section className="timeline" dir="ltr">
        <Timeline
          tracks={view.tracks}
          clips={view.clips}
          mediaItems={view.media}
          selectedClipId={selected}
          activeTrackId={activeTrack}
          playheadPosition={playhead}
          isSnappingEnabled={snapping}
          frameSeconds={(p.frameRate?.den ?? 1) / (p.frameRate?.num ?? 30)}
          trimMode="normal"
          onSelectClip={setSelected}
          onSetActiveTrack={setActiveTrack}
          onUpdateClip={(c) => updateClips([c])}
          onBatchUpdateClips={updateClips}
          onPlayheadUpdate={(time) => {
            setPlaying(false);
            setPlayhead(time);
          }}
          onSnappingToggle={() => setSnapping((x) => !x)}
          onSplitClip={(id, time) =>
            edit((p) => splitClip(p, id, time, crypto.randomUUID()))
          }
          onAddTrack={(kind) =>
            edit((p) => ({
              ...p,
              tracks: [
                ...p.tracks,
                {
                  id: crypto.randomUUID(),
                  name: kind === "video" ? "Picture" : "Audio",
                  kind,
                  muted: false,
                  locked: false,
                },
              ],
            }))
          }
          onUpdateTrack={(id, u) =>
            edit((p) => ({
              ...p,
              tracks: p.tracks.map((t) =>
                t.id === id
                  ? {
                      ...t,
                      name: u.name ?? t.name,
                      muted: u.isMuted ?? t.muted,
                      locked: u.isLocked ?? t.locked,
                      solo: u.isSolo ?? t.solo ?? false,
                      targeted: u.isTargeted ?? t.targeted ?? false,
                    }
                  : t,
              ),
            }))
          }
          onDropMedia={addAsset}
          onDeleteClip={() => edit((p) => deleteClip(p, selected))}
        />
      </section>
    </>
  );
  const emptyPanel = () => (
    <section className="empty">
      <span className="large-mark" aria-hidden="true">
        Y
      </span>
      <h1>{t("empty.title")}</h1>
      <p>{t("empty.body")}</p>
      <p>{t("empty.persist")}</p>
    </section>
  );
  return (
    <div className="app">
      <header>
        <div className="identity">
          <span className="mark" aria-hidden="true">
            Y
          </span>
          <div>
            <strong>YAMAKAN</strong>
            <small>{t("brand.tagline")}</small>
          </div>
        </div>
        {classic ? (
          <nav>
            <button onClick={() => setTools(false)} aria-pressed={!tools}>
              {t("nav.production")}
            </button>
            <button onClick={() => setTools(true)} aria-pressed={tools}>
              {t("nav.tools")}
            </button>
          </nav>
        ) : (
          <WorkspaceTabs
            workspace={workspace}
            onOpen={openWorkspace}
            t={t}
            unsaved={Boolean(history?.past.length)}
          />
        )}
        <span className="badge">{t("badge.local")}</span>
        {/* The visible text (the other language's name) is the accessible
            name; it is marked with its own language. */}
        <button
          type="button"
          className="language"
          title={t("lang.label")}
          onClick={() => {
            const next = lang === "ar" ? "en" : "ar";
            saveLang(next);
            setLang(next);
          }}
        >
          <span lang={lang === "ar" ? "en" : "ar"}>{t("lang.switch")}</span>
        </button>
      </header>
      <div role="status" className="status" dir="auto">
        {busy
          ? t("status.working")
          : typeof message === "string"
            ? message
            : t(message.key, message.vars)}
      </div>
      <div className="workspace">
        <aside>
          <h2>{t("projects.title")}</h2>
          <label>
            {t("projects.name")}
            <input
              dir="auto"
              value={name ?? t("projects.defaultName")}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
            />
          </label>
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                if (!keptAsideHandled(unapplied, downloadedUnapplied)) {
                  setMessage(msg("conflict.handleFirst"));
                  return;
                }
                if (history?.past.length && !(await save())) return;
                accept(
                  await call("yamakan.project.create", {
                    name: name ?? t("projects.defaultName"),
                  }),
                );
                await refresh();
              })
            }
          >
            {t("projects.create")}
          </button>
          <div className="project-list">
            {projects.map((item) => (
              <div key={item.id}>
                <button
                  disabled={busy || item.error}
                  onClick={() =>
                    run(async () => {
                      if (
                        item.id !== head.current?.id &&
                        !keptAsideHandled(unapplied, downloadedUnapplied)
                      ) {
                        setMessage(msg("conflict.handleFirst"));
                        return;
                      }
                      if (history?.past.length && !(await save())) return;
                      accept(
                        await call("yamakan.project.open", {
                          projectId: item.id,
                        }),
                      );
                    })
                  }
                >
                  <bdi>{item.name}</bdi>
                  <small dir="auto">
                    {item.error ||
                      t("projects.revision", { revision: item.revision })}
                  </small>
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      setRevisionHistory(
                        await call("yamakan.project.history", {
                          projectId: item.id,
                        }),
                      );
                    })
                  }
                >
                  {t("projects.history")}
                </button>
              </div>
            ))}
          </div>
          <section
            className="backups engine-health"
            aria-label={t("localEngine.title")}
            data-testid="engine-panel"
          >
            <h2>{t("localEngine.title")}</h2>
            <p className="note">{t("localEngine.note")}</p>
            <button
              disabled={busy}
              data-testid="engine-check"
              onClick={() =>
                run(async () => {
                  // A failed check must not leave an earlier answer on screen.
                  setEngine(null);
                  setEngine(await call("yamakan.engines.local", {}));
                })
              }
            >
              {t("localEngine.check")}
            </button>
            {engine && (
              <div data-testid="engine-result">
                <p data-testid="engine-connection">
                  {!engine.configured
                    ? t("localEngine.notConfigured")
                    : !engine.reachable
                      ? t("localEngine.unreachable")
                      : t("localEngine.reachable", {
                          version: engine.version ?? t("localEngine.unknown"),
                          device:
                            engine.device?.name ||
                            engine.device?.type ||
                            t("localEngine.unknown"),
                        })}
                </p>
                {engine.configured && engine.reachable && (
                  <p data-testid="engine-start">
                    {engine.startedSafely
                      ? t("localEngine.startedSafely")
                      : t("localEngine.startedUnsafely")}
                    {engine.missing.length > 0 &&
                      ` ${t("localEngine.missing", { flags: engine.missing.join(", ") })}`}
                    {engine.refused.length > 0 &&
                      ` ${t("localEngine.refused", { flags: engine.refused.join(", ") })}`}
                    {engine.exposed ? ` ${t("localEngine.exposed")}` : ""}
                  </p>
                )}
                {/* Apart, always: a healthy connection is not working generation. */}
                <p data-testid="engine-generation">
                  {t("localEngine.generationUnavailable")}
                </p>
              </div>
            )}
          </section>
          <section className="backups" aria-label={t("backups.title")}>
            <h2>{t("backups.title")}</h2>
            <p className="note">{t("backups.note")}</p>
            <button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const made = await call("yamakan.workspace.backup", {});
                  setBackups(await call("yamakan.workspace.backups", {}));
                  setMessage(
                    made.damaged
                      ? msg("backups.madeDamaged", { count: made.damaged })
                      : msg("backups.made"),
                  );
                })
              }
            >
              {t("backups.create")}
            </button>
            {!backups && (
              <button
                disabled={busy}
                onClick={() =>
                  run(async () =>
                    setBackups(await call("yamakan.workspace.backups", {})),
                  )
                }
              >
                {t("backups.show")}
              </button>
            )}
            {backups && backups.length === 0 && <p>{t("backups.none")}</p>}
            {backups && backups.length > 0 && (
              <ul className="backup-list">
                {backups.map((b) => (
                  <li key={b.backupId}>
                    {b.complete ? (
                      <>
                        <span>
                          {t("backups.summary", {
                            date: formatDate(lang, b.createdAt),
                            projects: b.projects,
                            size: Math.max(1, Math.ceil(b.bytes / 1e6)),
                          })}
                        </span>
                        {b.damaged > 0 && (
                          <small className="error">
                            {t("backups.damaged", { count: b.damaged })}
                          </small>
                        )}
                        {b.creative !== "complete" && (
                          <small className="note">
                            {t("backups.partialScope")}
                          </small>
                        )}
                        <button
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              const restored = await call(
                                "yamakan.workspace.restore",
                                { backupId: b.backupId },
                              );
                              setMessage(
                                restored.quarantined.length
                                  ? restored.fenced?.jobsHeld
                                    ? msg("backups.restoredQuarantinedHeld", {
                                        folder: restored.root,
                                        count: restored.quarantined.length,
                                        held: restored.fenced.jobsHeld,
                                      })
                                    : msg("backups.restoredQuarantined", {
                                        folder: restored.root,
                                        count: restored.quarantined.length,
                                      })
                                  : restored.fenced?.jobsHeld
                                    ? msg("backups.restoredHeld", {
                                        folder: restored.root,
                                        count: restored.fenced?.jobsHeld,
                                      })
                                    : msg("backups.restored", {
                                        folder: restored.root,
                                      }),
                              );
                            })
                          }
                        >
                          {t("backups.restore")}
                        </button>
                      </>
                    ) : (
                      <span>{t("backups.incomplete", { id: b.backupId })}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
          {p && (
            <>
              <h2>
                {t("assets.title")}{" "}
                <span>{formatNumber(lang, p.assets.length)}</span>
              </h2>
              <div className="file-import">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => input.current?.click()}
                >
                  {t("assets.import")}
                </button>
                <input
                  ref={input}
                  type="file"
                  className="file-import__native"
                  aria-label={t("assets.import")}
                  accept=".png,.jpg,.jpeg,.webp,.mp4,.mov,.webm,.wav,.mp3,.ogg"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    run(async () => {
                      await importMedia(p, file);
                    });
                  }}
                />
              </div>
              <div className="asset-list">
                {p.assets.map((a) => (
                  <button
                    key={a.id}
                    onClick={() => addAsset(a.id)}
                    disabled={busy}
                  >
                    {a.kind === "image" && (
                      <img
                        src={mediaUrl(
                          `/api/v1/projects/${p.id}/assets/${a.id}`,
                        )}
                        alt=""
                      />
                    )}
                    <span>
                      <bdi>{a.name}</bdi>
                      <small>
                        {t(`assets.kind.${a.kind}`)} ·{" "}
                        {t("assets.size", { kb: Math.round(a.bytes / 1024) })}
                      </small>
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
          <p className="hint">{t("hint.media")}</p>
        </aside>
        <main>
          {revisionHistory && (
            <section className="tools" aria-label={t("history.label")}>
              <h2>{t("history.title")}</h2>
              <p>
                {t("history.current", {
                  id: revisionHistory.projectId,
                  revision:
                    revisionHistory.currentRevision ?? t("history.unverified"),
                })}
              </p>
              <p>{t("history.note")}</p>
              {revisionHistory.currentRevision === null && (
                <p className="error">{t("history.unverifiable")}</p>
              )}
              {revisionHistory.snapshots.map((snapshot) => (
                <div key={snapshot.revision} className="scene">
                  <span>
                    {t("history.item", {
                      revision: snapshot.revision,
                      name: snapshot.name || snapshot.error || "",
                    })}
                  </span>
                  <button
                    disabled={
                      !restoreAllowed({
                        busy,
                        verified: snapshot.verified,
                        history,
                        downloadedDraft,
                        unapplied,
                        downloadedUnapplied,
                      })
                    }
                    onClick={() =>
                      run(async () => {
                        // A restore replaces documents too, as an undo does.
                        if (documentWorkUnsaved()) {
                          setMessage(msg("status.documentUnsaved"));
                          return;
                        }
                        accept(
                          await replaceHead(() =>
                            call("yamakan.project.restore", {
                              projectId: revisionHistory.projectId,
                              revision: snapshot.revision,
                              expectedHeadFingerprint:
                                revisionHistory.headFingerprint,
                            }),
                          ),
                        );
                        await refresh();
                      })
                    }
                  >
                    {t("history.restore", { revision: snapshot.revision })}
                  </button>
                </div>
              ))}
              {unapplied && downloadedUnapplied !== unapplied ? (
                <p>{t("history.unappliedFirst")}</p>
              ) : null}
              {history?.past.length ? (
                <>
                  <p>{t("history.saveFirst")}</p>
                  <button
                    disabled={busy}
                    onClick={() => {
                      const draft = history.present;
                      const url = URL.createObjectURL(
                        new Blob([JSON.stringify(draft, null, 2)], {
                          type: "application/json",
                        }),
                      );
                      const link = document.createElement("a");
                      link.href = url;
                      link.download = `yamakan-draft-${draft.id}.json`;
                      link.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                      setDownloadedDraft(draft);
                    }}
                  >
                    {t("history.downloadDraft")}
                  </button>
                </>
              ) : null}
              <button onClick={() => setRevisionHistory(null)}>
                {t("history.close")}
              </button>
            </section>
          )}
          {classic ? (
            tools ? (
              <section className="tools">
                <h1>{t("tools.title")}</h1>
                <p>{t("tools.intro")}</p>
                {studioPanel()}
                {cinemaPanel()}
                {planPanel()}
                {directorPanel()}
                {catalogPanel()}
              </section>
            ) : p && view ? (
              <>
                {topBar(p)}
                {editPanel(p, view, true)}
              </>
            ) : (
              emptyPanel()
            )
          ) : (
            <>
              {p ? topBar(p) : null}
              {/* The job tray: one export job, seen in every workspace. */}
              {p ? jobPanel() : null}
              <WorkspacePanel
                id="create"
                workspace={workspace}
                visited={visited}
              >
                {p ? (
                  <CreateWorkspace
                    key={p.id}
                    projectId={p.id}
                    assets={p.assets}
                    placedAssetIds={
                      new Set(p.clips.map((c) => c.assetId ?? ""))
                    }
                    busy={busy}
                    t={t}
                    lang={lang}
                    checkEngine={async () => {
                      const { operations } = await call(
                        "yamakan.engines.capabilities",
                        {},
                      );
                      const video = operations.find(
                        (o: { operation: string }) =>
                          o.operation === "textToVideo",
                      );
                      return video
                        ? { available: video.available, reason: video.reason }
                        : null;
                    }}
                    projectFps={fps}
                    revision={p.revision}
                    ticksOf={(asset) =>
                      (asset as unknown as { durationFrames: number })
                        .durationFrames * frameTicks
                    }
                    presets={{
                      // The project's one presets document, if it has one.
                      load: async () => {
                        const documents = (await call("yamakan.document.list", {
                          projectId: p.id,
                        })) as unknown as { id: string; kind: string }[];
                        const ref = documents.find(
                          (d) => d.kind === "promptPresets",
                        );
                        if (!ref) return null;
                        const found = (await call("yamakan.document.get", {
                          projectId: p.id,
                          documentId: ref.id,
                        })) as any;
                        return {
                          documentId: ref.id,
                          contentHash: found.contentHash,
                          presets: found.content,
                        };
                      },
                      // As a story is saved: the editor's work first, then the presets against
                      // the head, then the project reopened at its new revision.
                      save: (next) =>
                        new Promise((resolve) => {
                          let kept: any = null;
                          run(async () => {
                            if (!(await save())) return;
                            const answer = (await call(
                              "yamakan.prompt.savePresets",
                              {
                                projectId: p.id,
                                expectedRevision: head.current!.revision,
                                ...next,
                              },
                            )) as any;
                            // What the service stored (it trims names and prompts), when the
                            // head still holds this version; else what was sent.
                            const stored = (await call("yamakan.document.get", {
                              projectId: p.id,
                              documentId: next.documentId,
                            })) as any;
                            kept = {
                              documentId: next.documentId,
                              contentHash: answer.document.contentHash,
                              presets:
                                stored.contentHash ===
                                answer.document.contentHash
                                  ? stored.content
                                  : next.presets,
                            };
                            accept(
                              await call("yamakan.project.open", {
                                projectId: p.id,
                              }),
                            );
                          }).finally(() => resolve(kept));
                        }),
                    }}
                    loadStory={async () => {
                      const documents = (await call("yamakan.document.list", {
                        projectId: p.id,
                      })) as unknown as { id: string; kind: string }[];
                      for (const ref of documents)
                        if (ref.kind === "story") {
                          const found = (await call("yamakan.document.get", {
                            projectId: p.id,
                            documentId: ref.id,
                          })) as any;
                          if (found.content?.title === CREATE_STORY_TITLE)
                            return {
                              documentId: ref.id,
                              contentHash: found.contentHash,
                              story: found.content,
                            };
                        }
                      return null;
                    }}
                    loadStories={async () => {
                      const documents = (await call("yamakan.document.list", {
                        projectId: p.id,
                      })) as unknown as { id: string; kind: string }[];
                      const stories = [];
                      for (const ref of documents)
                        if (ref.kind === "story") {
                          const found = (await call("yamakan.document.get", {
                            projectId: p.id,
                            documentId: ref.id,
                          })) as any;
                          stories.push({
                            documentId: ref.id,
                            contentHash: found.contentHash as string,
                            story: found.content,
                          });
                        }
                      return stories;
                    }}
                    storyHost={storyHost(p)}
                    reopenProject={() =>
                      run(async () => {
                        if (!(await save())) return;
                        accept(
                          await call("yamakan.project.open", {
                            projectId: p.id,
                          }),
                        );
                      })
                    }
                    saveStory={(next) =>
                      new Promise((resolve) => {
                        let kept: any = null;
                        run(async () => {
                          if (!(await save())) return;
                          const answer = (await call("yamakan.story.save", {
                            projectId: p.id,
                            expectedRevision: head.current!.revision,
                            ...next,
                          } as any)) as any;
                          // Kept from here, whatever reopening the project then says.
                          kept = {
                            documentId: next.documentId,
                            contentHash:
                              answer.contentHash ??
                              answer.document?.contentHash ??
                              null,
                            story: next.story,
                          };
                          accept(
                            await call("yamakan.project.open", {
                              projectId: p.id,
                            }),
                          );
                          // As the service stored it, with the records it wrote: a later
                          // save must keep them.
                          const stored = (await call("yamakan.document.get", {
                            projectId: p.id,
                            documentId: next.documentId,
                          })) as any;
                          kept = {
                            documentId: next.documentId,
                            contentHash: stored.contentHash,
                            story: stored.content,
                          };
                        }).finally(() => resolve(kept));
                      })
                    }
                    loadModels={async () =>
                      (await call("yamakan.generation.options", {})).models
                    }
                    elements={{
                      load: async () => {
                        const documents = (await call("yamakan.document.list", {
                          projectId: p.id,
                        })) as unknown as { id: string; kind: string }[];
                        const found = [];
                        for (const ref of documents)
                          if (ref.kind === "referencePack") {
                            const read = (await call("yamakan.document.get", {
                              projectId: p.id,
                              documentId: ref.id,
                            })) as any;
                            const pack = asElement(read.content);
                            // A pack can hold footage too, which this cannot show.
                            const stills = pack?.entries.every(
                              (e) =>
                                head.current?.assets.find(
                                  (a) => a.id === e.assetId,
                                )?.kind === "image",
                            );
                            if (pack && stills)
                              found.push({
                                documentId: ref.id,
                                contentHash: read.contentHash,
                                pack,
                              });
                          }
                        return found;
                      },
                      save: (next) =>
                        new Promise((resolve) => {
                          let kept: any = null;
                          run(async () => {
                            if (!(await save())) return;
                            const answer = (await call("yamakan.pack.save", {
                              projectId: p.id,
                              expectedRevision: head.current!.revision,
                              ...next,
                            } as any)) as any;
                            // Kept from here, whatever reopening the project then says.
                            kept = {
                              documentId: next.documentId,
                              contentHash: answer.document.contentHash,
                              pack: next.pack,
                            };
                            accept(
                              await call("yamakan.project.open", {
                                projectId: p.id,
                              }),
                            );
                          }).finally(() => resolve(kept));
                        }),
                      importImage: (file) => {
                        if (busy) return Promise.resolve("busy" as const);
                        return new Promise((resolve) => {
                          let made: any = null;
                          run(async () => {
                            made = await importMedia(p, file);
                          }).finally(() => resolve(made));
                        });
                      },
                    }}
                    people={{
                      list: async () =>
                        (await call("yamakan.consent.list", {})) as any,
                      packs: async () => {
                        const documents = (await call("yamakan.document.list", {
                          projectId: p.id,
                        })) as unknown as { id: string; kind: string }[];
                        // One pack that cannot be read leaves the others shown.
                        const read = await Promise.allSettled(
                          documents
                            .filter((ref) => ref.kind === "referencePack")
                            .map(async (ref) => ({
                              documentId: ref.id,
                              ...((await call("yamakan.document.get", {
                                projectId: p.id,
                                documentId: ref.id,
                              })) as any),
                            })),
                        );
                        const people = [];
                        for (const r of read) {
                          if (r.status !== "fulfilled") continue;
                          const pack = asPersonPack(r.value.content);
                          if (pack)
                            people.push({
                              documentId: r.value.documentId,
                              contentHash: r.value.contentHash,
                              pack,
                            });
                        }
                        return { people };
                      },
                      // Consents are the workspace's, not the project's: nothing to save first.
                      grant: (input) =>
                        call("yamakan.consent.grant", input).then(
                          () => true,
                          () => false,
                        ),
                      revoke: (consentId) =>
                        call("yamakan.consent.revoke", { consentId }).then(
                          () => true,
                          () => false,
                        ),
                      revalidate: (consentId) =>
                        call("yamakan.consent.revalidate", { consentId }).then(
                          () => true,
                          () => false,
                        ),
                      link: (next) =>
                        new Promise((resolve) => {
                          let kept = false;
                          run(async () => {
                            if (!(await save())) return;
                            await call("yamakan.pack.save", {
                              projectId: p.id,
                              expectedRevision: head.current!.revision,
                              ...next,
                            } as any);
                            kept = true;
                            accept(
                              await call("yamakan.project.open", {
                                projectId: p.id,
                              }),
                            );
                          }).finally(() => resolve(kept));
                        }),
                    }}
                    gates={{
                      list: async () =>
                        (await call("yamakan.gates.list", {})) as any,
                      approve: (request) =>
                        call("yamakan.gates.approve", request),
                      revoke: (approvalId) =>
                        call("yamakan.gates.revoke", { approvalId }),
                    }}
                    generation={{
                      start: (request) =>
                        call("yamakan.generation.start", {
                          projectId: p.id,
                          ...request,
                        }),
                      status: (generationId) =>
                        call("yamakan.generation.status", { generationId }),
                      list: async () =>
                        (await call("yamakan.generation.list", {
                          projectId: p.id,
                        })) as any,
                      dismiss: (generationId) =>
                        call("yamakan.generation.dismiss", { generationId }),
                      stop: (generationId) =>
                        call("yamakan.generation.cancel", { generationId }),
                      bringIn: (generationId) =>
                        new Promise((resolve) => {
                          let asset: any = null;
                          let take: any = null;
                          run(async () => {
                            if (!(await save())) return;
                            const made = await call(
                              "yamakan.generation.import",
                              { generationId },
                            );
                            take = (made as any).take ?? null;
                            const opened = await call("yamakan.project.open", {
                              projectId: p.id,
                            });
                            accept(opened);
                            await refresh();
                            asset =
                              opened.assets.find(
                                (a: { id: string }) => a.id === made.assetId,
                              ) ?? null;
                          }).finally(() =>
                            resolve(asset ? { asset, take } : null),
                          );
                        }),
                    }}
                    revise={revise?.projectId === p.id ? revise : null}
                    readDraft={({ documentId, shotId, takeId }) =>
                      call("yamakan.take.revisionDraft", {
                        projectId: p.id,
                        documentId,
                        shotId,
                        takeId: takeId!,
                      })
                    }
                    onRevise={startRevise}
                    onReviseClear={() => setRevise(null)}
                    onBackToShot={(target, takeId) => {
                      setShownTake({
                        ...target,
                        projectId: p.id,
                        takeId,
                        asked: ++asks.current,
                      });
                      openWorkspace("story");
                    }}
                    importVideo={(file, check) => {
                      if (busy) return Promise.resolve("busy" as const);
                      return new Promise((resolve) => {
                        let made: any = null;
                        run(async () => {
                          if (await check()) made = await importMedia(p, file);
                        }).finally(() => resolve(made));
                      });
                    }}
                    place={(assetId) => placeWhole(p, assetId)}
                    openEdit={() => openWorkspace("edit")}
                  />
                ) : (
                  emptyPanel()
                )}
              </WorkspacePanel>
              <WorkspacePanel
                id="story"
                workspace={workspace}
                visited={visited}
              >
                {p ? (
                  <section className="story">
                    <h2>{t("workspace.story")}</h2>
                    <p>{t("workspace.storyIntro")}</p>
                    <ShotCards
                      key={`cards-${p.id}`}
                      projectId={p.id}
                      revision={p.revision}
                      focusTake={shownTake}
                      host={{
                        call: (operation, parameters) =>
                          client.call(operation as never, parameters as never),
                        t,
                        lang,
                        seconds: (value) => formatSeconds(lang, value),
                        number: (value) => formatNumber(lang, value),
                        moment: (ms) =>
                          formatDate(lang, new Date(ms).toISOString()),
                        assetName: (id) =>
                          p.assets.find((x) => x.id === id)?.name ?? null,
                        onRevise: startRevise,
                        onReview: (at) => {
                          setDirectorOpen(true);
                          setReviewShot((held) => ({
                            ...at,
                            projectId: p.id,
                            asked: (held?.asked ?? 0) + 1,
                          }));
                        },
                      }}
                    />
                    {scenesPanel(p)}
                    <StoryBrief
                      key={p.id}
                      projectId={p.id}
                      revision={p.revision}
                      t={t}
                      {...storyHost(p)}
                      registerUnsaved={registerUnsaved}
                    />
                  </section>
                ) : (
                  emptyPanel()
                )}
                {p ? <section className="plan">{planPanel()}</section> : null}
                <section className="tools">
                  {cinemaPanel(workspace === "story")}
                  {/* The Director's other tools (packs, takes, Cinema shots, engines), kept
                      out of the story flow; the production plan above runs the stages. */}
                  <details
                    className="director"
                    open={directorOpen}
                    onToggle={(e) => setDirectorOpen(e.currentTarget.open)}
                  >
                    <summary>{t("director.title")}</summary>
                    {directorPanel()}
                  </details>
                </section>
              </WorkspacePanel>
              <WorkspacePanel id="edit" workspace={workspace} visited={visited}>
                {p && view ? editPanel(p, view, false) : emptyPanel()}
                {p ? (
                  <section className="tools">
                    {/* A new view per project: no proposal of another stays up. */}
                    <PanelBoundary
                      fallback={<p role="status">{t("proposal.unread")}</p>}
                    >
                      <Suspense
                        fallback={<p role="status">{t("proposal.loading")}</p>}
                      >
                        <ProposalReview
                          key={p.id}
                          projectId={p.id}
                          revision={p.revision}
                          project={p}
                          client={{
                            call: (operation, parameters) =>
                              client.call(
                                operation as never,
                                parameters as never,
                              ),
                          }}
                          t={t}
                          lang={lang}
                          unsaved={Boolean(history?.past.length || unapplied)}
                          onApply={applyProposal}
                          onDiscard={discardProposal}
                          changes={changedElsewhere}
                        />
                      </Suspense>
                    </PanelBoundary>
                  </section>
                ) : null}
                <section className="tools studio-panel" id="studio-panel">
                  {/* Studio is a focused panel of Edit (with or without a
                      project: without one it is session-only), opened on
                      demand (its engine loads then), shown at once, and
                      kept open after. */}
                  {studioOpen ? (
                    studioPanel()
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setStudioOpen(true);
                        requestAnimationFrame(() =>
                          document
                            .getElementById("studio-panel")
                            ?.scrollIntoView({ block: "start" }),
                        );
                      }}
                    >
                      {t("workspace.openStudio")}
                    </button>
                  )}
                </section>
              </WorkspacePanel>
              <WorkspacePanel
                id="finish"
                workspace={workspace}
                visited={visited}
              >
                {p ? (
                  <section className="finish" data-testid="finish-panel">
                    <h2>{t("workspace.finish")}</h2>
                    <p>{t("workspace.finishIntro")}</p>
                    <p data-testid="finish-output">
                      {t("workspace.output", {
                        // A frame size, not a quantity: no digit grouping.
                        size: `${p.width}×${p.height}`,
                        seconds: Math.round(
                          Math.max(
                            0,
                            ...p.clips.map(
                              (c) => c.startFrame + c.durationFrames,
                            ),
                          ) / fps,
                        ),
                      })}
                    </p>
                    {/* Caption tracks (YU-024). */}
                    <Captions
                      key={p.id}
                      projectId={p.id}
                      revision={p.revision}
                      playheadTicks={() =>
                        Math.round(playheadNow.current * 1000) * 705_600
                      }
                      lang={lang}
                      t={t}
                      client={{
                        call: (operation, parameters) =>
                          client.call(operation as never, parameters as never),
                      }}
                      onSaved={documentSaved}
                      registerUnsaved={registerUnsaved}
                    />
                  </section>
                ) : (
                  emptyPanel()
                )}
                {/* Agent tools, with or without an open project. */}
                <details className="agent-tools">
                  <summary>{t("nav.tools")}</summary>
                  {catalogPanel()}
                </details>
              </WorkspacePanel>
            </>
          )}
        </main>
      </div>
      {aboutOpen && (
        <PanelBoundary fallback={<p role="status">{t("about.unread")}</p>}>
          <Suspense fallback={<p role="status">{t("about.reading")}</p>}>
            <AboutPanel
              call={(operation, parameters) =>
                client.call(operation as never, parameters as never)
              }
              t={t}
              onClose={() => {
                setAboutOpen(false);
                aboutButton.current?.focus();
              }}
            />
          </Suspense>
        </PanelBoundary>
      )}
      <footer>
        {t("footer")}{" "}
        <button
          type="button"
          ref={aboutButton}
          data-testid="about-open"
          aria-expanded={aboutOpen}
          onClick={() => setAboutOpen((was) => !was)}
        >
          {t("about.open")}
        </button>
      </footer>
    </div>
  );
}
// The page starts in the chosen language and direction before React draws.
document.documentElement.lang = initialLang();
document.documentElement.dir = direction(initialLang());
void startSession().finally(() =>
  createRoot(document.getElementById("root")!).render(<App />),
);
