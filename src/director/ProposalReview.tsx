import { useEffect, useRef, useState } from "react";
import type { MessageKey } from "../i18n.ts";
import {
  applyBlocked,
  operationKey,
  proposalDetail,
  proposalList,
  refusalKey,
  ticksToSeconds,
  whereOf,
  type OpenProject,
  type ProposalApplyOutcome,
  type ProposalDetail,
  type ProposalEntry,
} from "./proposal-review.ts";

type Client = {
  call: (operation: string, args: Record<string, unknown>) => Promise<unknown>;
};
type Translate = (
  key: MessageKey,
  vars?: Record<string, string | number>,
) => string;

type Notice = {
  key: MessageKey;
  vars?: Record<string, string | number>;
} | null;

/**
 * Edits an agent proposed (MPR-303), for a person to read and apply or discard. The list and the
 * description come from the service; the names of shots and tracks are looked up here in the
 * project the page has open. A note and an author are shown as text, never as markup. Applying and
 * discarding go through the host, because each makes a revision the editor must take.
 */
export function ProposalReview({
  projectId,
  revision,
  project,
  client,
  t,
  lang,
  unsaved,
  onApply,
  onDiscard,
  changes = 0,
}: {
  projectId: string;
  revision: number | null;
  project: OpenProject;
  client: Client;
  t: Translate;
  lang: string;
  unsaved: boolean;
  onApply: (
    proposalId: string,
    proposalHash: string,
  ) => Promise<ProposalApplyOutcome>;
  onDiscard: (proposalId: string) => Promise<ProposalApplyOutcome>;
  // Bumped by the host when the project changed elsewhere: the list is read again.
  changes?: number;
}) {
  const [entries, setEntries] = useState<ProposalEntry[] | "unknown" | null>(
    null,
  );
  const [open, setOpen] = useState<{
    proposalId: string;
    detail: ProposalDetail;
  } | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [reads, setReads] = useState(0);
  const caller = useRef(client);
  caller.current = client;

  useEffect(() => {
    let current = true;
    caller.current
      .call("yamakan.proposal.list", { projectId })
      .then((answer) => {
        if (!current) return;
        setEntries(proposalList(answer) ?? "unknown");
      })
      .catch(() => current && setEntries("unknown"));
    return () => {
      current = false;
    };
  }, [projectId, revision, reads, changes]);

  const when = (ms: number) =>
    new Date(ms).toLocaleString(lang === "ar" ? "ar" : "en", {
      dateStyle: "medium",
      timeStyle: "short",
    });

  const review = async (proposalId: string) => {
    setNotice(null);
    try {
      const detail = proposalDetail(
        await client.call("yamakan.proposal.read", { projectId, proposalId }),
      );
      if (!detail) throw new Error("unreadable");
      setOpen({ proposalId, detail });
    } catch {
      setNotice({ key: "proposal.unreadable" });
    }
  };

  const settle = async (
    proposalId: string,
    run: () => Promise<ProposalApplyOutcome>,
    done: (revision: number) => Notice,
  ) => {
    setBusy(true);
    try {
      const outcome = await run();
      if (outcome.kind === "applied") {
        setNotice(done(outcome.revision));
        if (open?.proposalId === proposalId) setOpen(null);
      } else if (outcome.kind === "refused")
        setNotice({ key: refusalKey(outcome.code, outcome.message) });
      else if (outcome.kind === "busy") setNotice({ key: "proposal.busy" });
      else setNotice({ key: "proposal.unknown" });
    } finally {
      setBusy(false);
      setReads((n) => n + 1);
    }
  };
  const apply = () =>
    open &&
    settle(
      open.proposalId,
      () => onApply(open.proposalId, open.detail.proposalHash),
      (revision) => ({ key: "proposal.applied", vars: { revision } }),
    );
  const discard = (proposalId: string) =>
    settle(
      proposalId,
      () => onDiscard(proposalId),
      () => ({ key: "proposal.discarded" }),
    );

  const blocked = open ? applyBlocked(open.detail) : null;
  return (
    <section
      className="proposal-review"
      data-testid="proposal-review"
      aria-labelledby="proposal-review-title"
    >
      <h3 id="proposal-review-title">{t("proposal.title")}</h3>
      {entries === null ? (
        <p>{t("proposal.loading")}</p>
      ) : entries === "unknown" ? (
        <p>{t("proposal.listUnreadable")}</p>
      ) : entries.length === 0 ? (
        <p>{t("proposal.empty")}</p>
      ) : (
        <ul>
          {entries.map((e) => (
            <li key={e.proposalId} data-testid={`proposal-row-${e.proposalId}`}>
              {"unreadable" in e ? (
                <span>{t("proposal.unreadable")}</span>
              ) : (
                <>
                  <strong>
                    {t("proposal.by")}{" "}
                    {e.authorLabel ? (
                      <>
                        <bdi>{e.authorLabel}</bdi> (<bdi>{e.author}</bdi>)
                      </>
                    ) : (
                      <bdi>{e.author}</bdi>
                    )}
                  </strong>
                  {e.note ? (
                    <>
                      {" "}
                      <bdi>{e.note}</bdi>
                    </>
                  ) : null}
                  <br />
                  <span>
                    {t("proposal.changes", { count: e.operationCount })}
                    {" · "}
                    {t("proposal.filed", { when: when(e.createdAtMs) })}
                    {" · "}
                    {t("proposal.expires", { when: when(e.expiresAtMs) })}
                    {" · "}
                    {e.expired
                      ? t("proposal.state.expired")
                      : e.current
                        ? t("proposal.state.current")
                        : t("proposal.state.stale")}
                  </span>{" "}
                  <button
                    type="button"
                    data-testid={`proposal-open-${e.proposalId}`}
                    disabled={busy}
                    onClick={() => review(e.proposalId)}
                  >
                    {t("proposal.open")}
                  </button>
                </>
              )}{" "}
              <button
                type="button"
                data-testid={`proposal-discard-${e.proposalId}`}
                disabled={busy || revision === null}
                onClick={() => discard(e.proposalId)}
              >
                {t("proposal.discard")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {open ? (
        <div data-testid="proposal-description">
          {open.detail.description ? (
            <>
              <p>
                {t("proposal.totals", {
                  added: open.detail.description.totals.clipsAdded,
                  removed: open.detail.description.totals.clipsRemoved,
                  changed: open.detail.description.totals.clipsChanged,
                  tracksAdded: open.detail.description.totals.tracksAdded,
                  tracksRemoved: open.detail.description.totals.tracksRemoved,
                  before: ticksToSeconds(
                    open.detail.description.totals.durationBeforeTicks,
                  ),
                  after: ticksToSeconds(
                    open.detail.description.totals.durationAfterTicks,
                  ),
                })}
              </p>
              <ol>
                {open.detail.description.operations.map((op) => {
                  const where = whereOf(op, project);
                  return (
                    <li key={op.index}>
                      {t(operationKey(op.type))}
                      {where.kind === "shot" ? (
                        <>
                          {" "}
                          {t("proposal.where.shot")} <bdi>{where.name}</bdi>
                        </>
                      ) : where.kind === "track" ? (
                        <>
                          {" "}
                          {t("proposal.where.track")} <bdi>{where.name}</bdi>
                          {where.seconds
                            ? ` ${t("proposal.where.at", { seconds: where.seconds })}`
                            : null}
                        </>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </>
          ) : (
            <p>{t("proposal.noDescription")}</p>
          )}
          <button
            type="button"
            data-testid="proposal-apply"
            disabled={busy || blocked !== null || unsaved}
            onClick={apply}
          >
            {t("proposal.apply")}
          </button>{" "}
          {blocked ? (
            <span>
              {t(
                blocked === "expired"
                  ? "proposal.state.expired"
                  : "proposal.state.stale",
              )}
            </span>
          ) : unsaved ? (
            <span>{t("proposal.unsaved")}</span>
          ) : null}
        </div>
      ) : null}
      <div data-testid="proposal-message" role="status" aria-live="polite">
        {notice ? t(notice.key, notice.vars) : null}
      </div>
    </section>
  );
}
