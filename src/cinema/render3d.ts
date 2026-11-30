// The Cinema page's 3D render (rendered by Blender, core/blender): the choices it offers, as the render
// settings the service accepts (core/blender/scene.ts), and what a render job says, as the page
// shows it. Pure, so it is tested without a page. The camera moves and lights are the Director's
// own (core/director/cinema-shot.ts CAMERA_MOVES, core/blender/scene.ts LIGHTING), so a move or a
// light looks the same from either.
import { CAMERA_MOVES } from "../../core/director/cinema-shot.ts";
import { DIRECTIONS } from "../../core/prompts/directions.ts";

export const RENDER3D_SIZES = {
  small: { width: 320, height: 180 },
  medium: { width: 640, height: 360 },
  large: { width: 1280, height: 720 },
} as const;
export type Render3DSize = keyof typeof RENDER3D_SIZES;

/** Samples per pixel: fewer is faster and grainier. */
export const RENDER3D_QUALITY = { draft: 8, good: 16, best: 32 } as const;
export type Render3DQuality = keyof typeof RENDER3D_QUALITY;

export const RENDER3D_SECONDS = [1, 2, 4] as const;
export const RENDER3D_FPS = [24, 30] as const;
export const RENDER3D_MOVES = Object.keys(DIRECTIONS.movement) as (
  "still" | "orbit" | "push" | "pull" | "pan" | "handheld"
)[];
export const RENDER3D_LIGHTS = [
  "neutral",
  ...(Object.keys(DIRECTIONS.light) as (
    "morning" | "golden" | "night" | "studio"
  )[]),
] as const;

// The compositor's finish (core/blender/scene.ts FINISHES); "none" is no compositing at all.
export const RENDER3D_FINISHES = ["none", "glow", "vignette", "film"] as const;

export type Render3DChoices = {
  size: Render3DSize;
  seconds: (typeof RENDER3D_SECONDS)[number];
  fps: (typeof RENDER3D_FPS)[number];
  quality: Render3DQuality;
  move: (typeof RENDER3D_MOVES)[number];
  light: (typeof RENDER3D_LIGHTS)[number];
  finish: (typeof RENDER3D_FINISHES)[number];
};

export const DEFAULT_RENDER3D_CHOICES: Render3DChoices = {
  size: "small",
  seconds: 1,
  fps: 30,
  quality: "draft",
  // A 90-degree orbit under the neutral light: what the panel rendered before moves and lights.
  move: "orbit",
  light: "neutral",
  finish: "none",
};

/** The settings the service is sent: never more than 120 frames (4 s at 30 fps). */
export function render3dSettings(choices: Render3DChoices) {
  const size = RENDER3D_SIZES[choices.size];
  return {
    width: size.width,
    height: size.height,
    fps: choices.fps,
    frames: Math.min(120, choices.seconds * choices.fps),
    samples: RENDER3D_QUALITY[choices.quality],
    orbitDegrees: 0,
    ...CAMERA_MOVES[choices.move],
    ...(choices.light === "neutral" ? {} : { lighting: choices.light }),
    ...(choices.finish === "none" ? {} : { finish: choices.finish }),
  };
}

export type Render3DJob = {
  id: string;
  state: string;
  progress?: number;
  error?: string | null;
  artifact?: string | null;
};

export type Render3DView =
  | { kind: "working"; percent: number }
  | { kind: "done"; assetId: string }
  // The service's own message, or null when it gave none (the page says it in its language).
  | { kind: "failed"; message: string | null; noVideo?: true }
  | { kind: "cancelled" };

/** What the page shows for a render job. A finished one names the asset it made. */
export function render3dView(job: Render3DJob): Render3DView {
  if (job.state === "COMPLETED") {
    const assetId = /^asset:([0-9a-f-]{36})$/.exec(job.artifact ?? "")?.[1];
    return assetId
      ? { kind: "done", assetId }
      : { kind: "failed", message: null, noVideo: true };
  }
  if (job.state === "FAILED")
    return { kind: "failed", message: job.error || null };
  if (job.state === "CANCELLED") return { kind: "cancelled" };
  return {
    kind: "working",
    percent: Math.max(0, Math.min(99, Math.round((job.progress ?? 0) * 100))),
  };
}
