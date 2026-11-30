import { useEffect, useRef, useState } from "react";
import type { MessageKey } from "../i18n.ts";
import {
  RENDER3D_FPS,
  RENDER3D_FINISHES,
  RENDER3D_LIGHTS,
  RENDER3D_MOVES,
  RENDER3D_QUALITY,
  RENDER3D_SECONDS,
  RENDER3D_SIZES,
  DEFAULT_RENDER3D_CHOICES,
  render3dSettings,
  render3dView,
  type Render3DChoices,
  type Render3DJob,
  type Render3DView,
} from "./render3d.ts";
import { DIRECTIONS } from "../../core/prompts/directions.ts";

type Translate = (
  key: MessageKey,
  vars?: Record<string, string | number>,
) => string;

/** What the page gives the panel: the service's commands, and the editor's own placing. */
export type Render3DHost = {
  capability(): Promise<{ available: boolean; message?: string }>;
  start(settings: ReturnType<typeof render3dSettings>): Promise<{ id: string }>;
  status(jobId: string): Promise<Render3DJob>;
  cancel(jobId: string): Promise<unknown>;
  // Saves the editor's work, reopens the project (the new video is in it) and places the whole
  // video on the timeline: null when placed, or why it was not.
  place(assetId: string): Promise<string | null>;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// A render still running when the panel is unmounted (another project opened) is followed
// again when the project's panel comes back.
// It keeps the choices it was started with, so the panel shows them again.
const running = new Map<string, { jobId: string; choices: Render3DChoices }>();

/**
 * Render the project's saved Cinema scene with Blender, then place it on the timeline. Only a
 * saved scene is rendered: the job renders what the project holds, never unsaved changes.
 * Nothing in the editor changes until the person chooses Place on timeline.
 */
export function Render3D({
  host,
  t,
  projectId,
  sceneSaved,
}: {
  host: Render3DHost;
  t: Translate;
  projectId: string;
  sceneSaved: boolean;
}) {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [unavailable, setUnavailable] = useState("");
  const [choices, setChoices] = useState<Render3DChoices>(
    () => running.get(projectId)?.choices ?? DEFAULT_RENDER3D_CHOICES,
  );
  const [jobId, setJobId] = useState<string | null>(
    () => running.get(projectId)?.jobId ?? null,
  );
  const [view, setView] = useState<Render3DView | null>(() =>
    running.has(projectId) ? { kind: "working", percent: 0 } : null,
  );
  // Why starting, following, cancelling or placing did not work, and which it was.
  const [problem, setProblem] = useState<{
    key: MessageKey;
    detail: string;
  } | null>(null);
  const [placing, setPlacing] = useState(false);
  const [placed, setPlaced] = useState(false);
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    let current = true;
    host
      .capability()
      .then((c) => {
        if (!current) return;
        setAvailable(c.available);
        setUnavailable(c.message ?? "");
      })
      .catch((e: unknown) => {
        if (!current) return;
        setAvailable(false);
        setUnavailable(message(e));
      });
    return () => {
      current = false;
    };
    // The page's one host; asked once.
  }, []);

  // While a render runs, its state is read every second. A failed read is tried again, more
  // slowly, so a dropped connection does not leave the panel stuck.
  useEffect(() => {
    if (!jobId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let misses = 0;
    const tick = async () => {
      try {
        const job = await hostRef.current.status(jobId);
        if (!current) return;
        misses = 0;
        setProblem((p) => (p?.key === "render3d.lost" ? null : p));
        const next = render3dView(job);
        setView(next);
        if (next.kind === "working") timer = setTimeout(tick, 1000);
        else running.delete(projectId);
      } catch (e) {
        if (!current) return;
        misses++;
        setProblem({ key: "render3d.lost", detail: message(e) });
        // The service's own refusal (the job unknown, the session ended) or five minutes of
        // misses: the panel stops following, so Render is offered again.
        if (
          (e as { retryable?: boolean }).retryable === false ||
          misses >= 30
        ) {
          running.delete(projectId);
          setView(null);
          return;
        }
        timer = setTimeout(tick, Math.min(10000, 1000 * 2 ** misses));
      }
    };
    void tick();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [jobId]);

  const working = view?.kind === "working";
  const start = async () => {
    setProblem(null);
    setPlaced(false);
    setView({ kind: "working", percent: 0 });
    try {
      const job = await host.start(render3dSettings(choices));
      running.set(projectId, { jobId: job.id, choices });
      setJobId(job.id);
    } catch (e) {
      setView(null);
      setProblem({ key: "render3d.failed", detail: message(e) });
    }
  };
  const place = async (assetId: string) => {
    setProblem(null);
    setPlacing(true);
    try {
      const why = await host.place(assetId);
      if (why) setProblem({ key: "render3d.placeFailed", detail: why });
      else setPlaced(true);
    } finally {
      setPlacing(false);
    }
  };
  const choose = <K extends keyof Render3DChoices>(
    key: K,
    value: Render3DChoices[K],
  ) => setChoices((c) => ({ ...c, [key]: value }));

  if (available === false)
    return (
      <div className="cinema-blender" data-testid="cinema-blender">
        <strong>{t("render3d.title")}</strong>
        <p data-testid="cinema-blender-unavailable">
          {t("render3d.unavailable")} <bdi>{unavailable}</bdi>
        </p>
      </div>
    );

  // Announced when it changes: what the render is doing, not each percent.
  const said =
    view?.kind === "working"
      ? t("render3d.rendering")
      : view?.kind === "done"
        ? placed
          ? t("render3d.placed")
          : t("render3d.done")
        : view?.kind === "cancelled"
          ? t("render3d.cancelled")
          : "";
  const failure =
    view?.kind === "failed"
      ? (view.message ??
        t(view.noVideo ? "render3d.noVideo" : "render3d.unknown"))
      : null;

  return (
    <div
      className="cinema-blender"
      role="group"
      aria-labelledby="cinema-blender-title"
      data-testid="cinema-blender"
    >
      <strong id="cinema-blender-title">{t("render3d.title")}</strong>
      <p className="cinema-lens-note">{t("render3d.note")}</p>
      <div className="cinema-blender-choices">
        <label>
          {t("render3d.size")}{" "}
          <select
            data-testid="cinema-blender-size"
            value={choices.size}
            disabled={working}
            onChange={(e) =>
              choose("size", e.target.value as Render3DChoices["size"])
            }
          >
            {Object.entries(RENDER3D_SIZES).map(([key, s]) => (
              <option key={key} value={key}>
                {t("render3d.sizeValue", { width: s.width, height: s.height })}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("render3d.length")}{" "}
          <select
            data-testid="cinema-blender-seconds"
            value={choices.seconds}
            disabled={working}
            onChange={(e) =>
              choose(
                "seconds",
                Number(e.target.value) as Render3DChoices["seconds"],
              )
            }
          >
            {RENDER3D_SECONDS.map((s) => (
              <option key={s} value={s}>
                {t("render3d.seconds", { n: s })}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("render3d.fps")}{" "}
          <select
            data-testid="cinema-blender-fps"
            value={choices.fps}
            disabled={working}
            onChange={(e) =>
              choose("fps", Number(e.target.value) as Render3DChoices["fps"])
            }
          >
            {RENDER3D_FPS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("render3d.quality")}{" "}
          <select
            data-testid="cinema-blender-quality"
            value={choices.quality}
            disabled={working}
            onChange={(e) =>
              choose("quality", e.target.value as Render3DChoices["quality"])
            }
          >
            {Object.keys(RENDER3D_QUALITY).map((q) => (
              <option key={q} value={q}>
                {t(`render3d.quality.${q as Render3DChoices["quality"]}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("create.direction.movement")}{" "}
          <select
            data-testid="cinema-blender-move"
            value={choices.move}
            disabled={working}
            onChange={(e) =>
              choose("move", e.target.value as Render3DChoices["move"])
            }
          >
            {RENDER3D_MOVES.map((m) => (
              <option key={m} value={m}>
                {DIRECTIONS.movement[m]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("create.direction.light")}{" "}
          <select
            data-testid="cinema-blender-light"
            value={choices.light}
            disabled={working}
            onChange={(e) =>
              choose("light", e.target.value as Render3DChoices["light"])
            }
          >
            {RENDER3D_LIGHTS.map((l) => (
              <option key={l} value={l}>
                {l === "neutral"
                  ? t("render3d.lightNeutral")
                  : DIRECTIONS.light[l]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("render3d.finish")}{" "}
          <select
            data-testid="cinema-blender-finish"
            value={choices.finish}
            disabled={working}
            onChange={(e) =>
              choose("finish", e.target.value as Render3DChoices["finish"])
            }
          >
            {RENDER3D_FINISHES.map((f) => (
              <option key={f} value={f}>
                {t(`render3d.finish.${f}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="cinema-objects-buttons">
        <button
          type="button"
          data-testid="cinema-blender-render"
          disabled={available !== true || !sceneSaved || working || placing}
          onClick={() => void start()}
        >
          {t("render3d.render")}
        </button>
        {working && jobId ? (
          <button
            type="button"
            data-testid="cinema-blender-cancel"
            onClick={() =>
              host.cancel(jobId).catch((e: unknown) =>
                setProblem({
                  key: "render3d.cancelFailed",
                  detail: message(e),
                }),
              )
            }
          >
            {t("render3d.cancel")}
          </button>
        ) : null}
        {view?.kind === "done" ? (
          <button
            type="button"
            data-testid="cinema-blender-place"
            disabled={placing}
            onClick={() => void place(view.assetId)}
          >
            {t("render3d.place")}
          </button>
        ) : null}
      </div>
      {!sceneSaved && available ? (
        <p data-testid="cinema-blender-save-first">{t("render3d.saveFirst")}</p>
      ) : null}
      <output
        aria-live="polite"
        data-testid="cinema-blender-state"
        data-state={view?.kind ?? "idle"}
      >
        {said}
      </output>
      {view?.kind === "working" ? (
        <progress
          data-testid="cinema-blender-progress"
          max={100}
          value={view.percent}
          aria-label={t("render3d.progress", { percent: view.percent })}
        >
          {view.percent}%
        </progress>
      ) : null}
      {failure !== null ? (
        <p role="alert" data-testid="cinema-blender-error">
          {t("render3d.failed")} <bdi>{failure}</bdi>
        </p>
      ) : null}
      {problem ? (
        <p role="alert" data-testid="cinema-blender-problem">
          {t(problem.key)} <bdi>{problem.detail}</bdi>
        </p>
      ) : null}
    </div>
  );
}
