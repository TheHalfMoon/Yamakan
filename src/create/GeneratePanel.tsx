// Starting a model on the person's own Kaggle GPU, and following it. Nothing runs
// until they tick that their prompt may leave this machine and press the button, each
// time. There is no percentage because Kaggle gives none: only a state and the time.
import React, { useEffect, useRef, useState } from "react";
import type {
  LicenceTerms,
  OpenLicenceField,
} from "../../core/engines/licence.ts";
import type { MessageKey } from "../i18n.ts";
import { Approvals, type GatesApi } from "./Approvals.tsx";
import {
  choiceOf,
  mayStart,
  picturePins,
  startRequest,
  type RunReceipt,
  outcomeLines,
  type RunOutcome,
} from "./create-model.ts";

type Translate = (
  key: MessageKey,
  vars?: Record<string, string | number>,
) => string;

export type GenerateModel = {
  recipeId: string;
  name: string;
  // Absent from a service older than this page: a text-to-video.
  operation?: "textToVideo" | "imageToVideo";
  model: string;
  revision: string;
  licence: string;
  // Absent from a service older than this page: what of it is not known.
  licenceOpen?: readonly OpenLicenceField[];
  // Absent from a service older than this page: what a person reads of its licence before a run.
  licenceTerms?: LicenceTerms;
  width: number;
  height: number;
  frames: number;
  fps: number;
  steps: number;
  expectedSeconds: number;
  timeoutSeconds: number;
  notebook: string;
};

export type MadeAsset = {
  id: string;
  kind: string;
  name: string;
  hash: string;
  bytes: number;
};

export type RunRecord = {
  generationId: string;
  recipeId: string;
  prompt: string | null;
  seed: number | null;
  startedAt: number;
  state: string;
  uncertain: boolean;
  stopped: boolean;
  held: boolean;
  diagnostic: string | null;
  imported: { assetId: string } | null;
  // Absent from a service older than this page.
  inputs?: { assetId: string; assetHash: string }[];
  target?: ShotTarget | null;
  take?: TakeAnswer | null;
} & RunOutcome;

// The story shot a run's video is made for, and whether it became a take of it.
export type ShotTarget = { documentId: string; shotId: string };
export type TakeAnswer =
  | { appended: true; takeId: string; notice?: string }
  | { appended: false; message: string };

export type GenerationApi = {
  start: (request: {
    recipeId: string;
    prompt: string;
    seed: number;
    width: number;
    height: number;
    durationFrames: number;
    // A run from a picture: the still, and the person's word about who it shows.
    firstFrameAssetId?: string;
    noUnconsentedPerson?: true;
    target?: ShotTarget;
    derivedFromTakeId?: string;
  }) => Promise<{ generationId: string; uncertain?: string }>;
  status: (generationId: string) => Promise<
    {
      state: string;
      diagnostic?: string;
      imported: unknown;
    } & RunOutcome
  >;
  stop: (generationId: string) => Promise<unknown>;
  // Under the editor's busy state. The new asset and whether it became a take, or null if it did
  // not come in.
  bringIn: (
    generationId: string,
  ) => Promise<{ asset: MadeAsset; take?: TakeAnswer | null } | null>;
  // What this project has under way, newest first, whatever has restarted since.
  list: () => Promise<readonly RunRecord[]>;
  dismiss: (generationId: string) => Promise<unknown>;
};

type Run = {
  generationId: string;
  recipeId: string;
  prompt: string;
  seed: number;
  startedAt: number;
  // Stopped following: Kaggle's public interface cannot stop the run itself.
  stopped?: boolean;
  // Not known to have reached Kaggle, and never sent again.
  uncertain?: boolean;
  // A restored copy of a workspace: the run belongs to the original.
  held?: boolean;
  inputs?: { assetId: string; assetHash: string }[];
  target?: ShotTarget;
};

const asRun = (r: RunRecord): Run => ({
  generationId: r.generationId,
  recipeId: r.recipeId,
  prompt: r.prompt ?? "",
  seed: r.seed ?? 0,
  startedAt: r.startedAt,
  stopped: r.stopped,
  uncertain: r.uncertain,
  held: r.held,
  inputs: r.inputs,
  ...(r.target ? { target: r.target } : {}),
});

const POLL_MS = 20_000;
const FINISHED = new Set(["succeeded", "failed", "cancelled"]);

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export function GeneratePanel(props: {
  model: GenerateModel;
  // Whether the model chosen on the page is one that can start from here.
  offered: boolean;
  models: readonly GenerateModel[];
  prompt: string;
  seed: number;
  seedValid: boolean;
  projectFps: number;
  busy: boolean;
  t: Translate;
  api: GenerationApi;
  // Whether its record was saved. Bringing it in again is safe, and tries again.
  onMade: (
    receipt: RunReceipt,
    asset: MadeAsset,
    generationId: string,
  ) => Promise<boolean>;
  findAsset: (id: string) => MadeAsset | undefined;
  // The same model started from a picture, when that is offered, and the project's stills
  // it can start from.
  fromPicture?: GenerateModel;
  stills: readonly { id: string; name: string }[];
  // The story shot the next run is for, and the take it revises; absent: a new shot.
  target?: ShotTarget;
  derivedFromTakeId?: string;
  // Why nothing may be started yet, beside what this panel asks for.
  heldBack?: string | null;
  // Which asking for that shot this is: a tick given before it does not count for it.
  asked?: number;
  // The picture the next run is to start from, set each time it is asked for anew.
  startPicture?: { id: string | null; asked: number } | null;
  // A shot by its name, when the page knows it.
  nameOfShot?: (target: ShotTarget) => string | null;
  // Its video is a take of its shot now.
  onTaken?: (target: ShotTarget) => void;
  onBackToShot?: (target: ShotTarget, takeId: string) => void;
  // What a person approves before anything is sent.
  gates: GatesApi;
  moment: (ms: number) => string;
}) {
  const { prompt, seed, seedValid, t, api } = props;
  // How the approvals stand changes as a run is sent, refused, or asked about.
  const [asked, setAsked] = useState(0);
  const [run, setRun] = useState<Run | null>(null);
  const [state, setState] = useState("queued");
  const [note, setNote] = useState("");
  // How it ended, where it ended without a usable video.
  const [outcome, setOutcome] = useState<RunOutcome>({});
  const shownRun = useRef<string | null>(null);
  shownRun.current = run?.generationId ?? null;
  const [lost, setLost] = useState(false);
  // Each tick is for the exact choice it was given on: another model, recipe or picture
  // needs it again, whatever the person switched through since.
  const [agreedFor, setAgreedFor] = useState<string | null>(null);
  const [pictureId, setPictureId] = useState("");
  // Asked each run: nothing here can tell who a picture shows.
  const [noPersonFor, setNoPersonFor] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [working, setWorking] = useState(false);
  // The take the last run became, or why it did not.
  const [added, setAdded] = useState<{
    target: ShotTarget;
    takeId: string;
    notice?: string;
  } | null>(null);
  const [notAdded, setNotAdded] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const picture = props.fromPicture
    ? props.stills.find((s) => s.id === pictureId)
    : undefined;
  const model = picture && props.fromPicture ? props.fromPicture : props.model;
  const choice = choiceOf(
    model.recipeId,
    picture?.id,
    props.target
      ? [
          props.target.documentId,
          props.target.shotId,
          props.derivedFromTakeId ?? "",
          props.asked ?? 0,
        ].join(" ")
      : undefined,
  );
  const agreed = agreedFor === choice;
  const noPerson = noPersonFor === choice;
  const finished = FINISHED.has(state);
  const receiptOf = (
    r: {
      recipeId: string;
      prompt: string | null;
      seed: number | null;
      inputs?: { assetId: string; assetHash: string }[];
    },
    sha256: string,
  ): RunReceipt => {
    const m = props.models.find((x) => x.recipeId === r.recipeId) ?? model;
    return {
      model: m.model,
      revision: m.revision,
      prompt: r.prompt ?? "",
      seed: r.seed ?? 0,
      steps: m.steps,
      sha256,
      licence: m.licence,
      ...(r.inputs?.length ? { inputs: r.inputs } : {}),
    };
  };
  const following =
    Boolean(run) && !run?.stopped && !run?.held && !finished && !lost;
  const runModel =
    (run && props.models.find((m) => m.recipeId === run.recipeId)) ?? model;

  // What this project has under way lives in the project: a run started before a
  // restart comes back here, and one that came in unrecorded gets its record.
  useEffect(() => {
    let current = true;
    api
      .list()
      .then(async (records) => {
        if (!current) return;
        const [latest] = records;
        if (!latest) return;
        // Made for a shot: the service adds it there, so it is never made a new one here.
        if (latest.target) {
          if (latest.take?.appended) {
            setAdded({ target: latest.target, ...latest.take });
            await api.dismiss(latest.generationId);
            return;
          }
          setRun(asRun(latest));
          setState(latest.state);
          setNote(latest.diagnostic ?? "");
          setOutcome(latest);
          setNotAdded(latest.take?.message ?? null);
          return;
        }
        const asset = latest.imported
          ? props.findAsset(latest.imported.assetId)
          : undefined;
        if (asset && latest.prompt !== null && latest.seed !== null) {
          const saved = await props.onMade(
            receiptOf(latest, asset.hash),
            asset,
            latest.generationId,
          );
          if (saved) await api.dismiss(latest.generationId);
          else if (current) setRun(asRun(latest));
          return;
        }
        if (current) {
          setRun(asRun(latest));
          setState(latest.state);
          setNote(latest.diagnostic ?? "");
          setOutcome(latest);
        }
      })
      .catch(() => {
        // Nothing can be started here either, then: the page says so elsewhere.
      });
    return () => {
      current = false;
    };
    // Once for this project: the panel is keyed by it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!run || run.stopped || run.held || lost) return;
    let current = true;
    const ask = async () => {
      try {
        const answer = await api.status(run.generationId);
        if (!current) return;
        setState(answer.state);
        setNote(answer.diagnostic ?? "");
        setOutcome(answer);
        setAsked((n) => n + 1);
        // Its own result proves it arrived; a notebook's state does not.
        if (answer.state === "succeeded" || answer.state === "failed")
          setRun((r) => (r?.uncertain ? { ...r, uncertain: false } : r));
      } catch (e) {
        if (!current) return;
        if ((e as { code?: string }).code === "NOT_FOUND") setLost(true);
        else setNote(e instanceof Error ? e.message : "");
      }
    };
    void ask();
    const timer = setInterval(() => void ask(), POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.generationId, run?.stopped, lost]);

  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [following]);

  useEffect(() => {
    if (finished) setNow(Date.now());
  }, [finished]);

  useEffect(() => {
    if (!props.startPicture) return;
    setPictureId(props.startPicture.id ?? "");
    setAgreedFor(null);
    setNoPersonFor(null);
    setAdded(null);
    // Once for each asking.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.startPicture?.asked]);

  const start = async () => {
    setOutcome({});
    setProblem("");
    setAdded(null);
    setNotAdded(null);
    setWorking(true);
    const { target, derivedFromTakeId } = props;
    try {
      const { generationId, uncertain } = await api.start({
        ...startRequest({
          model,
          prompt,
          seed,
          projectFps: props.projectFps,
          picture,
          noPerson,
        }),
        ...(target ? { target } : {}),
        ...(target && derivedFromTakeId ? { derivedFromTakeId } : {}),
      });
      setState("queued");
      setNote("");
      setLost(false);
      setAgreedFor(null);
      setNoPersonFor(null);
      setRun({
        generationId,
        recipeId: model.recipeId,
        prompt,
        seed,
        startedAt: Date.now(),
        uncertain: Boolean(uncertain),
        inputs: picturePins(picture, props.findAsset),
        ...(target ? { target } : {}),
      });
    } catch (e) {
      setAgreedFor(null);
      setNoPersonFor(null);
      // The answer can be lost with the run on its way. A refused one is not listed.
      const [latest] = await api.list().catch(() => [] as RunRecord[]);
      if (
        latest &&
        !latest.stopped &&
        !["succeeded", "failed", "cancelled"].includes(latest.state)
      ) {
        setRun(asRun(latest));
        setState(latest.state);
        setNote(latest.diagnostic ?? "");
        return;
      }
      setProblem(e instanceof Error ? e.message : t("create.startFailed"));
    } finally {
      setWorking(false);
      setAsked((n) => n + 1);
    }
  };

  const finishedWith = () => {
    if (run) void api.dismiss(run.generationId).catch(() => {});
    setRun(null);
    setState("queued");
    setNote("");
    setOutcome({});
    setLost(false);
    setNotAdded(null);
  };

  const bringIn = async () => {
    if (!run) return;
    setProblem("");
    setWorking(true);
    const made = await api.bringIn(run.generationId).catch(() => null);
    if (!made) {
      setWorking(false);
      setProblem(t("create.bringInFailed"));
      return;
    }
    const { asset, take } = made;
    if (run.target) {
      setWorking(false);
      if (take?.appended) {
        setAdded({ target: run.target, ...take });
        finishedWith();
        props.onTaken?.(run.target);
      } else setNotAdded(take?.message ?? t("create.revise.notAddedUnknown"));
      return;
    }
    const saved = await props.onMade(
      receiptOf(run, asset.hash),
      asset,
      run.generationId,
    );
    setWorking(false);
    if (saved) finishedWith();
  };

  const blocked = props.heldBack
    ? props.heldBack
    : !prompt
      ? t("create.needPrompt")
      : !seedValid
        ? t("create.seedInvalid")
        : null;
  const notebookLink = (
    <a href={runModel.notebook} target="_blank" rel="noreferrer noopener">
      {t("create.openNotebook")}
    </a>
  );

  const approvals = (
    <Approvals
      api={props.gates}
      t={t}
      moment={props.moment}
      busy={props.busy}
      following={following}
      asked={asked}
    />
  );
  // Named by the page, or said to be a shot of the story.
  const shotWords = (target: ShotTarget) => {
    const name = props.nameOfShot?.(target);
    return name ? `\u2068${name}\u2069` : t("create.revise.aShot");
  };
  const taken = (
    <div role="status">
      {added && (
        <p data-testid="create-run-take-added">
          {t("create.revise.added", { shot: shotWords(added.target) })}{" "}
          {added.notice ? <span dir="auto">{added.notice}</span> : null}
        </p>
      )}
    </div>
  );
  const backToShot = added && props.onBackToShot && (
    <button
      type="button"
      data-testid="create-back-to-shot"
      onClick={() => props.onBackToShot?.(added.target, added.takeId)}
    >
      {t("create.revise.back")}
    </button>
  );
  const forShot = (target: ShotTarget | undefined) =>
    target && (
      <p className="note" data-testid="create-run-target">
        {t("create.revise.target", { shot: shotWords(target) })}{" "}
        {t("create.revise.undoEnds")}
      </p>
    );
  if (!run && !props.offered)
    return (
      <div className="create-generate" data-testid="create-generate">
        <h3>{t("create.engineTitle")}</h3>
        {approvals}
        {taken}
        {backToShot}
        <p className="note" data-testid="create-not-from-here">
          {t("create.notFromHere")}
        </p>
      </div>
    );

  if (!run)
    return (
      <div className="create-generate" data-testid="create-generate">
        <h3>{t("create.engineTitle")}</h3>
        {approvals}
        {taken}
        {backToShot}
        {forShot(props.target)}
        {props.fromPicture && (
          <label className="create-picture">
            {t("create.picture")}
            <select
              data-testid="create-picture"
              value={picture ? picture.id : ""}
              onChange={(e) => {
                setPictureId(e.target.value);
                // What was agreed to was without this picture, or with another.
                setAgreedFor(null);
                setNoPersonFor(null);
              }}
            >
              <option value="">{t("create.pictureNone")}</option>
              {props.stills.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <span className="note">{t("create.pictureNote")}</span>
          </label>
        )}
        {picture && (
          <label className="create-agree">
            <input
              type="checkbox"
              checked={noPerson}
              data-testid="create-no-person"
              onChange={(e) => setNoPersonFor(e.target.checked ? choice : null)}
            />
            <span>{t("create.noRealPerson")}</span>
          </label>
        )}
        {model.licenceTerms && (
          <div className="note" data-testid="create-licence-terms">
            <p>
              {t("create.terms.licences", {
                name: model.name,
                weights: model.licenceTerms.weights,
                code: model.licenceTerms.code,
              })}{" "}
              {t(`create.terms.commercial.${model.licenceTerms.commercialUse}`)}
            </p>
            <ul data-testid="create-licence-restrictions">
              {model.licenceTerms.limits.map((limit) => (
                <li key={limit.kind}>
                  {t(`create.terms.limit.${limit.kind}`)}
                  {limit.detail ? (
                    <>
                      {" "}
                      <bdi>{limit.detail}</bdi>
                    </>
                  ) : null}
                </li>
              ))}
              {model.licenceTerms.limitsNotKnown.length ? (
                <li>
                  {t("create.terms.limitsNotKnown", {
                    fields: model.licenceTerms.limitsNotKnown
                      .map((field) => t(`create.licenceField.${field}`))
                      .join(t("create.licenceOpenAnd")),
                  })}
                </li>
              ) : null}
              {!model.licenceTerms.limits.length &&
              !model.licenceTerms.limitsNotKnown.length ? (
                <li>{t("create.terms.noRestrictions")}</li>
              ) : null}
            </ul>
            <p>
              {t(`create.terms.watermark.${model.licenceTerms.watermark.kind}`)}
              {model.licenceTerms.watermark.note ? (
                <>
                  {" "}
                  <bdi>{model.licenceTerms.watermark.note}</bdi>
                </>
              ) : null}
            </p>
            <p data-testid="create-licence-credit">
              {model.licenceTerms.attribution.kind === "required" ? (
                <>
                  {t("create.terms.credit")}{" "}
                  <bdi>{model.licenceTerms.attribution.text}</bdi>
                </>
              ) : (
                t(`create.terms.credit.${model.licenceTerms.attribution.kind}`)
              )}
            </p>
            <p>
              {t("create.terms.read", {
                date: model.licenceTerms.verifiedAt,
              })}{" "}
              <bdi dir="ltr">{model.licenceTerms.sourceUrl}</bdi>
              {". "}
              {t("create.terms.more")}
            </p>
          </div>
        )}
        <label className="create-agree">
          <input
            type="checkbox"
            checked={agreed}
            data-testid="create-agree"
            onChange={(e) => setAgreedFor(e.target.checked ? choice : null)}
          />
          <span>
            {t(picture ? "create.agreePicture" : "create.agree", {
              minutes: Math.ceil(model.expectedSeconds / 60),
            })}
          </span>
        </label>
        {blocked && <p className="note">{blocked}</p>}
        <button
          type="button"
          className="create-primary"
          disabled={
            !mayStart({ agreed, picture, noPerson }) ||
            Boolean(blocked) ||
            working ||
            props.busy
          }
          data-testid="create-generate-start"
          onClick={() => void start()}
        >
          {working ? t("create.starting") : t("create.generate")}
        </button>
        {problem && (
          <p role="alert" className="create-problem">
            {problem}
          </p>
        )}
      </div>
    );

  const line: MessageKey = lost
    ? "create.runLost"
    : run.held
      ? "create.runHeld"
      : run.stopped
        ? "create.runStopped"
        : run.uncertain
          ? "create.runUncertain"
          : state === "running"
            ? "create.runRunning"
            : state === "succeeded"
              ? "create.runDone"
              : state === "failed"
                ? "create.runFailed"
                : state === "cancelled"
                  ? "create.runCancelled"
                  : state === "unknown"
                    ? "create.runUnknown"
                    : "create.runQueued";
  return (
    <div className="create-generate" data-testid="create-generate">
      <h3>{t("create.engineTitle")}</h3>
      <p role="status" data-testid="create-run-state" data-state={state}>
        {t(line, { name: runModel.name })}
      </p>
      {approvals}
      {forShot(run.target)}
      {following && (
        <>
          <progress aria-label={t(line, { name: runModel.name })} />
          <p className="note" aria-hidden="true" data-testid="create-run-clock">
            {t("create.runClock", {
              elapsed: clock(now - run.startedAt),
              minutes: Math.ceil(runModel.expectedSeconds / 60),
            })}
          </p>
        </>
      )}
      <div role="status">
        {note && (
          <p className="note" dir="auto" data-testid="create-run-note">
            {note}
          </p>
        )}
        {!run.held && !lost && outcome.failureClass !== undefined && (
          <p
            className="note"
            data-testid="create-run-class"
            data-class={outcome.failureClass}
          >
            {outcomeLines(outcome, Boolean(run.stopped) && !finished)
              .map((key) => t(key))
              .join(" ")}
          </p>
        )}
      </div>
      {problem && (
        <p role="alert" className="create-problem">
          {problem}
        </p>
      )}
      {notAdded && (
        <p role="alert" data-testid="create-run-take-not-added">
          {t("create.revise.notAdded")} <span dir="auto">{notAdded}</span>
        </p>
      )}
      <div className="create-video-actions">
        {state === "succeeded" && !run.stopped && !run.held && !lost && (
          <button
            type="button"
            className="create-primary"
            disabled={working || props.busy}
            data-testid="create-run-bring-in"
            onClick={() => void bringIn()}
          >
            {t("create.runBringIn")}
          </button>
        )}
        {following && (
          <button
            type="button"
            data-testid="create-run-stop"
            onClick={() => {
              const { generationId } = run;
              void api
                .stop(generationId)
                .then(() => api.list())
                .then((all) => {
                  // Of the run this page still shows.
                  const ended = all.find(
                    (r) => r.generationId === generationId,
                  );
                  if (shownRun.current === generationId)
                    setOutcome(ended ?? {});
                })
                .catch(() => {});
              setRun({ ...run, stopped: true });
            }}
          >
            {t("create.runStop")}
          </button>
        )}
        {(finished || run.stopped || run.held || lost) && (
          <button
            type="button"
            data-testid="create-run-done"
            onClick={finishedWith}
          >
            {state === "failed" ? t("create.runRetry") : t("create.runDismiss")}
          </button>
        )}
      </div>
      {state === "failed" && !run.stopped && !lost && (
        <p className="note">{notebookLink}</p>
      )}
      {(following || run.stopped || lost) && (
        <p className="note">
          {run.stopped || lost
            ? t("create.runGoesOn", {
                minutes: Math.ceil(runModel.timeoutSeconds / 60),
              })
            : t("create.runStopNote", {
                minutes: Math.ceil(runModel.timeoutSeconds / 60),
              })}{" "}
          {notebookLink}
        </p>
      )}
    </div>
  );
}
