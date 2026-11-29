// What Yamakan carries and is offered under (MPR-209): the source offer for its AGPL-3.0 modules,
// then each notice and licence in full, read from the service. Licence texts stay left to right.
import { useEffect, useRef, useState } from "react";
import type { MessageKey } from "../i18n.ts";

type Translate = (
  key: MessageKey,
  vars?: Record<string, string | number>,
) => string;
type Listed = {
  product: { name: string; version: string; licence: string };
  documents: { id: string; title: string; bytes: number; sha256: string }[];
  sourceOffer: {
    modules: {
      path: string;
      upstream: string;
      commit: string;
      licence: string;
    }[];
    yamakanSource: { kind: "url"; url: string } | { kind: "unset" };
    combinedLicence: string;
  };
};

export default function AboutPanel({
  call,
  t,
  onClose,
}: {
  call: (operation: string, args: Record<string, unknown>) => Promise<unknown>;
  t: Translate;
  onClose: () => void;
}) {
  const [listed, setListed] = useState<Listed | "unread" | null>(null);
  const [open, setOpen] = useState<
    { id: string; text: string } | "unread" | null
  >(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const shown = useRef<HTMLPreElement | null>(null);
  // An answer for a document pressed before the last is dropped.
  const asked = useRef(0);

  useEffect(() => {
    heading.current?.focus();
    let current = true;
    call("yamakan.about.notices", {})
      .then((value) => {
        if (current) setListed(value as Listed);
      })
      .catch(() => {
        if (current) setListed("unread");
      });
    return () => {
      current = false;
    };
    // Once, as it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const read = (id: string) => {
    const mine = ++asked.current;
    setOpen(null);
    call("yamakan.about.notices", { document: id })
      .then((value) => {
        if (mine !== asked.current) return;
        setOpen({ id, text: (value as { text: string }).text });
        requestAnimationFrame(() => shown.current?.focus());
      })
      .catch(() => {
        if (mine === asked.current) setOpen("unread");
      });
  };

  return (
    <section
      className="about"
      data-testid="about-panel"
      aria-labelledby="about-title"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <h2 id="about-title" ref={heading} tabIndex={-1}>
        {t("about.title")}
      </h2>
      <div role="status">
        {listed === null ? <p>{t("about.reading")}</p> : null}
        {listed === "unread" ? <p>{t("about.unread")}</p> : null}
      </div>
      {listed && listed !== "unread" ? (
        <>
          <p data-testid="about-product">
            <bdi dir="ltr">
              {listed.product.name} {listed.product.version}
            </bdi>
            {" · "}
            <bdi dir="ltr">{listed.product.licence}</bdi>
          </p>
          <h3>{t("about.offerTitle")}</h3>
          <p>{t("about.offerCombined")}</p>
          <ul data-testid="about-offer-modules">
            {listed.sourceOffer.modules.map((m) => (
              <li key={m.path} data-testid="about-offer-module">
                <bdi dir="ltr">
                  {m.path} · {m.upstream} @ {m.commit} · {m.licence}
                </bdi>
              </li>
            ))}
          </ul>
          <p data-testid="about-offer-source">
            {listed.sourceOffer.yamakanSource.kind === "url" ? (
              <>
                {t("about.offerSource")}{" "}
                <bdi dir="ltr">{listed.sourceOffer.yamakanSource.url}</bdi>
              </>
            ) : (
              t("about.offerUnset")
            )}
          </p>
          <h3>{t("about.documents")}</h3>
          <ul className="about-documents">
            {listed.documents.map((d) => (
              <li key={d.id}>
                <button
                  type="button"
                  data-testid="about-document"
                  data-id={d.id}
                  aria-pressed={open !== "unread" && open?.id === d.id}
                  onClick={() => read(d.id)}
                >
                  <bdi dir="ltr">{d.title}</bdi>
                </button>
              </li>
            ))}
          </ul>
          {open === "unread" ? (
            <p role="status">{t("about.documentUnread")}</p>
          ) : null}
          {open && open !== "unread" ? (
            <pre
              ref={shown}
              tabIndex={0}
              dir="ltr"
              lang="en"
              className="about-text"
              data-testid="about-text"
              data-id={open.id}
              aria-label={open.id}
            >
              {open.text}
            </pre>
          ) : null}
        </>
      ) : null}
      <button type="button" data-testid="about-close" onClick={onClose}>
        {t("about.close")}
      </button>
    </section>
  );
}
