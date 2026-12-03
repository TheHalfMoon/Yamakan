// MPR-302: the production plan. The nine stages of a project's production run, what each needs and
// makes, what waits for the person's approval and which approvals no longer match the project;
// the one stage that can be acted on offers its action, and approval is confirmed inline with a
// chosen length. Everything is read through yamakan.flow.snapshot and written through the existing
// Director commands; the plan starts no generation and no export.
import { useCallback, useEffect, useRef, useState } from "react";
import { formatDate, formatSeconds, type Lang } from "../i18n.ts";
import { planTranslate, type PlanKey } from "./plan-messages.ts";
import {
  DEFAULT_EXPIRY_MS,
  EXPIRY_CHOICES_MS,
  EXPIRY_KEYS,
  PLAN_PIPELINE,
  STAGE_KEYS,
  parseSnapshot,
  planRows,
  refusalKey,
  type PlanOutput,
  type PlanRow,
  type PlanSnapshot,
} from "./production-plan.ts";
import { shortHash, ticksToSeconds } from "./take-review.ts";

type Translate = (
  key: PlanKey,
  vars?: Record<string, string | number>,
) => string;
type Client = {
  call: (operation: string, args: Record<string, unknown>) => Promise<unknown>;
};

const POLL_MS = 5_000;
// The pages that do a record stage's work; the plan only names them.
const RECORD_NOTES: Record<string, PlanKey> = {
  model_selection: "plan.record.routes",
  generation: "plan.record.generation",
  export: "plan.record.export",
};

type Said = { key: PlanKey; stage?: string };

const stageName = (t: Translate, name: string) =>
  STAGE_KEYS[name] ? t(STAGE_KEYS[name]) : name;

export function ProductionPlan({
  projectId,
  revision,
  client,
  lang,
}: {
  projectId: string;
  revision: number;
  client: Client;
  lang: Lang;
}) {
  const t: Translate = (key, vars) => planTranslate(lang, key, vars);
  const [snapshot, setSnapshot] = useState<PlanSnapshot | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [nextOutput, setNextOutput] = useState<PlanOutput | null>(null);
  const [acting, setActing] = useState(false);
  // What the plan last said, kept by key and translated when shown, so it follows the language.
  const [message, setMessage] = useState<Said | null>(null);
  // The row being approved and the run version shown when its confirm opened: the approval is
  // sent for that version, so a run that moved since is refused, never approved blind.
  const [confirming, setConfirming] = useState<{
    row: PlanRow;
    version: number;
  } | null>(null);
  const [expiryMs, setExpiryMs] = useState<number>(DEFAULT_EXPIRY_MS);
  const caller = useRef(client);
  caller.current = client;
  const live = useRef(true);
  const inFlight = useRef(false);
  // A read asked for while another was in flight: done as soon as that one ends.
  const again = useRef(false);
  const section = useRef<HTMLElement | null>(null);
  const title = useRef<HTMLHeadingElement | null>(null);
  const cursor = useRef<string | undefined>(undefined);
  const approveButton = useRef<HTMLButtonElement | null>(null);
  const expirySelect = useRef<HTMLSelectElement | null>(null);
  const statusText = useRef<Record<string, HTMLElement | null>>({});
  const focusAfter = useRef<string | null>(null);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // One read of the plan: the snapshot, and a record stage's output when it is the one to act on.
  const read = useCallback(async () => {
    try {
      const value = await caller.current.call("yamakan.flow.snapshot", {
        projectId,
        pipelineName: PLAN_PIPELINE,
      });
      if (!live.current) return;
      const parsed = parseSnapshot(value);
      setUnknown(parsed === null);
      setSnapshot(parsed);
      let output: PlanOutput | null = null;
      const focus = parsed ? planRows(parsed).find((r) => r.current) : null;
      if (
        parsed?.runId &&
        focus &&
        focus.stage.current === null &&
        focus.stage.outputKind !== null &&
        focus.stage.approval.state !== "awaiting"
      ) {
        const answer = (await caller.current.call(
          "yamakan.director.stageOutput",
          { runId: parsed.runId, stage: focus.stage.name },
        )) as {
          ready?: unknown;
          outputHash?: unknown;
          problems?: { code?: unknown }[];
        };
        if (!live.current) return;
        output =
          typeof answer?.ready === "boolean"
            ? {
                ready: answer.ready,
                outputHash:
                  typeof answer.outputHash === "string"
                    ? answer.outputHash
                    : null,
                problems: (answer.problems ?? [])
                  .map((p) => p?.code)
                  .filter((c): c is string => typeof c === "string"),
              }
            : null;
      }
      setNextOutput(output);
    } catch {
      if (live.current) {
        setUnknown(true);
        setSnapshot(null);
      }
    }
  }, [projectId]);

  // A guarded read: at most one request in flight, and one asked for meanwhile is done after it.
  const refresh = useCallback(async (): Promise<void> => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    try {
      await read();
    } finally {
      inFlight.current = false;
    }
    if (again.current && live.current) {
      again.current = false;
      await refresh();
    }
  }, [read]);

  // A save of the project closes an open confirm. Focus moves to its stage only when it was in the
  // confirm, so a person typing elsewhere (the story, while it autosaves) keeps their place.
  const confirmingNow = useRef<string | null>(null);
  confirmingNow.current = confirming?.row.stage.name ?? null;
  useEffect(() => {
    const open = confirmingNow.current;
    if (open && document.activeElement?.closest(".production-plan-confirm"))
      focusAfter.current = open;
    setConfirming(null);
    void refresh();
  }, [projectId, revision, refresh]);

  // While the plan is on screen and the page is visible: one progress read every 5 seconds, and
  // the plan read again only when the project moved.
  useEffect(() => {
    cursor.current = undefined;
    const tick = async () => {
      if (
        document.visibilityState !== "visible" ||
        section.current?.offsetParent === null ||
        inFlight.current
      )
        return;
      inFlight.current = true;
      try {
        const answer = (await caller.current.call("yamakan.progress.read", {
          projectId,
          ...(cursor.current ? { after: cursor.current } : {}),
        })) as { unchanged?: unknown; cursor?: unknown };
        if (!live.current) return;
        const moved =
          cursor.current !== undefined && answer?.unchanged !== true;
        if (typeof answer?.cursor === "string") cursor.current = answer.cursor;
        if (moved) await read();
      } catch {
        // The next tick tries again.
      } finally {
        inFlight.current = false;
      }
      if (again.current && live.current) {
        again.current = false;
        await refresh();
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [projectId, read, refresh]);

  // Focus follows the confirm step: into it on open, back to Approve on cancel, to the stage's
  // status once approved.
  useEffect(() => {
    if (confirming) expirySelect.current?.focus();
  }, [confirming]);
  useEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    focusAfter.current = null;
    const into =
      target === "approve"
        ? approveButton.current
        : (statusText.current[target] ?? null);
    (into ?? title.current)?.focus();
  });

  const act = async (
    run: () => Promise<unknown>,
    said: Said,
    focus: string | null = null,
  ) => {
    setActing(true);
    setMessage(null);
    try {
      await run();
      if (!live.current) return;
      setConfirming(null);
      setMessage(said);
      focusAfter.current = focus;
    } catch (error) {
      if (!live.current) return;
      setConfirming(null);
      setMessage({ key: refusalKey(error) ?? "plan.refused.failed" });
      // A refused action leaves focus on its stage's status (or the plan's title).
      focusAfter.current = focus ?? "title";
    } finally {
      if (live.current) {
        await refresh();
        setActing(false);
      }
    }
  };

  const rows = snapshot ? planRows(snapshot, nextOutput) : [];
  const runId = snapshot?.runId ?? null;
  const time = (ms: number | null) =>
    ms === null ? "—" : formatDate(lang, new Date(ms).toISOString());
  const seconds = (ticks: number) =>
    formatSeconds(lang, Number(ticksToSeconds(ticks)));
  const list = (items: string[]) =>
    items
      .map((a) => {
        const key = `plan.produces.${a}` as PlanKey;
        const said = t(key);
        return said === key ? a : said;
      })
      .join(t("plan.list.separator"));

  const advance = (row: PlanRow, status: "awaiting_human" | "completed") =>
    act(
      () =>
        caller.current.call("yamakan.director.advance", {
          runId,
          stage: row.stage.name,
          status,
          outputHash: row.outputHash,
          expectedVersion: snapshot?.runVersion,
        }),
      {
        key:
          status === "completed" ? "plan.acted.done" : "plan.acted.submitted",
        stage: row.stage.name,
      },
      row.stage.name,
    );

  const status = !snapshot
    ? unknown
      ? "unknown"
      : "loading"
    : snapshot.done
      ? "done"
      : runId
        ? "running"
        : "none";

  return (
    <section
      ref={section}
      className="production-plan"
      data-testid="production-plan"
      data-plan-run={runId ?? ""}
      data-plan-status={status}
      aria-labelledby="production-plan-title"
    >
      <h3 id="production-plan-title" tabIndex={-1} ref={title}>
        {t("plan.title")}
      </h3>
      <p>{t("plan.intro")}</p>
      <div className="production-plan-actions">
        {snapshot && !runId ? (
          <button
            type="button"
            data-testid="plan-start"
            disabled={acting}
            onClick={() =>
              void act(
                () =>
                  caller.current.call("yamakan.director.start", {
                    projectId,
                    pipelineName: PLAN_PIPELINE,
                  }),
                { key: "plan.acted.started" },
                rows[0]?.stage.name ?? null,
              )
            }
          >
            {t("plan.start")}
          </button>
        ) : null}
        <button
          type="button"
          data-testid="plan-refresh"
          disabled={acting}
          onClick={() => void refresh()}
        >
          {t("plan.refresh")}
        </button>
      </div>
      <p data-testid="plan-message" aria-live="polite" role="status">
        {(message &&
          t(
            message.key,
            message.stage ? { stage: stageName(t, message.stage) } : {},
          )) ??
          (status === "unknown"
            ? t("plan.unknown")
            : status === "loading"
              ? t("plan.loading")
              : status === "done"
                ? t("plan.done")
                : "")}
      </p>
      {snapshot ? (
        <ol className="production-plan-stages">
          {rows.map((row) => {
            const s = row.stage;
            const approval = s.approval;
            return (
              <li
                key={s.name}
                data-testid={`plan-stage-${s.name}`}
                data-stage-status={s.status}
                data-approval={approval.state}
                aria-current={row.current ? "step" : undefined}
              >
                <h4>{stageName(t, s.name)}</h4>
                <p
                  tabIndex={-1}
                  ref={(el) => {
                    statusText.current[s.name] = el;
                  }}
                >
                  {t(`plan.status.${s.status}` as PlanKey)}
                  {" · "}
                  {t(`plan.approval.${approval.state}` as PlanKey, {
                    time: time(approval.expiresAtMs),
                  })}
                </p>
                {approval.staleReason ? (
                  <p>{t(`plan.stale.${approval.staleReason}` as PlanKey)}</p>
                ) : null}
                {s.requiredArtifactsIn.length ? (
                  <p>
                    {t("plan.needs", { items: list(s.requiredArtifactsIn) })}
                  </p>
                ) : null}
                {s.produces.length ? (
                  <p>{t("plan.makes", { items: list(s.produces) })}</p>
                ) : null}
                {s.summary ? (
                  <p>
                    {t("plan.envelope", {
                      shots: s.summary.shots,
                      seconds: seconds(s.summary.totalDurationTicks),
                    })}
                  </p>
                ) : null}
                {row.current && RECORD_NOTES[s.name] ? (
                  <p>{t(RECORD_NOTES[s.name])}</p>
                ) : null}
                {row.problems.length ? (
                  <ul data-testid={`plan-problems-${s.name}`}>
                    {row.problems.map((code) => {
                      const key = `plan.problem.${code}` as PlanKey;
                      const said = t(key);
                      return (
                        <li key={code} data-problem={code}>
                          {said === key ? t("plan.unknown") : said}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                {row.action === "submit" || row.action === "submitAgain" ? (
                  <button
                    type="button"
                    data-testid={`plan-submit-${s.name}`}
                    disabled={acting}
                    onClick={() => void advance(row, "awaiting_human")}
                  >
                    {t(
                      row.action === "submit"
                        ? "plan.submit"
                        : "plan.submitAgain",
                    )}
                  </button>
                ) : null}
                {row.action === "markDone" ? (
                  <button
                    type="button"
                    data-testid={`plan-done-${s.name}`}
                    disabled={acting}
                    onClick={() => void advance(row, "completed")}
                  >
                    {t("plan.markDone")}
                  </button>
                ) : null}
                {row.action === "approve" &&
                confirming?.row.stage.name !== s.name ? (
                  <button
                    type="button"
                    data-testid={`plan-approve-${s.name}`}
                    ref={approveButton}
                    disabled={acting}
                    onClick={() => {
                      if (snapshot.runVersion === null) return;
                      setExpiryMs(DEFAULT_EXPIRY_MS);
                      setConfirming({ row, version: snapshot.runVersion });
                    }}
                  >
                    {t("plan.approve")}
                  </button>
                ) : null}
                {confirming?.row.stage.name === s.name ? (
                  <div
                    className="production-plan-confirm"
                    role="group"
                    aria-labelledby={`plan-confirm-${s.name}`}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setConfirming(null);
                        focusAfter.current = "approve";
                      }
                    }}
                  >
                    <p id={`plan-confirm-${s.name}`}>
                      <strong>
                        {t("plan.confirm.title", {
                          stage: stageName(t, s.name),
                        })}
                      </strong>
                    </p>
                    <p>
                      {t("plan.confirm.summary", { hash: "" })}
                      <bdi dir="ltr">
                        {shortHash(confirming.row.outputHash)}
                      </bdi>
                    </p>
                    {s.summary ? (
                      <p>
                        {t("plan.envelope", {
                          shots: s.summary.shots,
                          seconds: seconds(s.summary.totalDurationTicks),
                        })}
                      </p>
                    ) : null}
                    <label>
                      {t("plan.confirm.expiry")}{" "}
                      <select
                        data-testid="plan-expiry"
                        ref={expirySelect}
                        value={expiryMs}
                        onChange={(e) => setExpiryMs(Number(e.target.value))}
                      >
                        {EXPIRY_CHOICES_MS.map((ms) => (
                          <option key={ms} value={ms}>
                            {t(EXPIRY_KEYS[ms])}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      data-testid="plan-approve-confirm"
                      disabled={acting}
                      onClick={() =>
                        void act(
                          () =>
                            caller.current.call("yamakan.director.approve", {
                              runId,
                              stage: s.name,
                              outputHash: confirming.row.outputHash,
                              ttlMs: expiryMs,
                              expectedVersion: confirming.version,
                            }),
                          { key: "plan.acted.approved", stage: s.name },
                          s.name,
                        )
                      }
                    >
                      {t("plan.confirm.approve")}
                    </button>
                    <button
                      type="button"
                      data-testid="plan-approve-cancel"
                      onClick={() => {
                        setConfirming(null);
                        focusAfter.current = "approve";
                      }}
                    >
                      {t("plan.confirm.cancel")}
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
