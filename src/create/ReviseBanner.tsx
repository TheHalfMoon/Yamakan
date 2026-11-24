// What Create says while a run is to become a take of a story shot (MPR-104): which shot, what the
// service says of the request it begins from, and the way out.
import { useEffect, useRef } from "react";
import type { MessageKey } from "../i18n.ts";
import {
  checkRows,
  type ReviseIntent,
  type RevisionAnswer,
} from "./revise-draft.ts";

const FIELDS: Readonly<Record<string, MessageKey>> = Object.freeze({
  route: "create.revise.field.route",
  recipe: "create.revise.field.recipe",
  model: "create.revise.field.model",
  prompt: "create.revise.field.prompt",
  seed: "create.revise.field.seed",
  width: "create.revise.field.width",
  height: "create.revise.field.height",
  durationFrames: "create.revise.field.durationFrames",
  firstFrame: "create.revise.field.firstFrame",
});

export function ReviseBanner({
  intent,
  answer,
  choosing,
  t,
  onKeepTyped,
  onUseTake,
  onAgain,
  onClear,
}: {
  intent: ReviseIntent;
  answer: RevisionAnswer | "reading" | "unread" | "none";
  // Whether words a person typed would be replaced, and they have not chosen yet.
  choosing: boolean;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  onKeepTyped: () => void;
  onUseTake: () => void;
  onAgain: () => void;
  onClear: () => void;
}) {
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    heading.current?.focus();
  }, [intent.asked]);
  const read = typeof answer === "object" ? answer : null;
  return (
    <section className="create-revise" aria-labelledby="create-revise-title">
      <h3
        id="create-revise-title"
        ref={heading}
        tabIndex={-1}
        data-testid="create-revise-banner"
      >
        {t(
          intent.takeId === null
            ? "create.revise.titleNew"
            : "create.revise.title",
          { shot: `⁨${intent.shotName}⁩` },
        )}
      </h3>
      <div role="status">
        {answer === "reading" ? <p>{t("create.revise.reading")}</p> : null}
        {answer === "unread" ? <p>{t("create.revise.unread")}</p> : null}
        {read?.draft === null ? (
          <p data-testid="create-revise-reason">
            {t("create.revise.noDraft")}{" "}
            {read.reason ? <span dir="auto">{read.reason}</span> : null}
          </p>
        ) : null}
        {choosing ? <p>{t("create.revise.choose")}</p> : null}
        {read?.draft && !read.startable ? (
          <p data-testid="create-revise-stopped">
            {t("create.revise.stopped")}
          </p>
        ) : null}
      </div>
      {answer === "unread" ? (
        <button
          type="button"
          data-testid="create-revise-again"
          onClick={onAgain}
        >
          {t("create.revise.again")}
        </button>
      ) : null}
      {choosing ? (
        <div className="create-video-actions">
          <button
            type="button"
            data-testid="create-revise-keep-typed"
            onClick={onKeepTyped}
          >
            {t("create.revise.keepTyped")}
          </button>
          <button
            type="button"
            data-testid="create-revise-use-take"
            onClick={onUseTake}
          >
            {t("create.revise.useTake")}
          </button>
        </div>
      ) : null}
      {read?.checks.length ? (
        <ul className="create-revise-checks">
          {checkRows(read.checks).map((c) => (
            <li
              key={c.field}
              data-testid="create-revise-check"
              data-field={c.field}
              data-state={c.state}
            >
              <strong>{t(`create.revise.state.${c.state}`)}</strong>{" "}
              {Object.hasOwn(FIELDS, c.field) ? (
                t(FIELDS[c.field]!)
              ) : (
                <bdi>{c.field}</bdi>
              )}
              {": "}
              <bdi>{c.message}</bdi>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="note">{t("create.revise.undoEnds")}</p>
      <button type="button" data-testid="create-target-clear" onClick={onClear}>
        {t("create.revise.clear")}
      </button>
    </section>
  );
}
