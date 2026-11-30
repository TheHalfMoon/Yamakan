import test from "node:test";
import assert from "node:assert/strict";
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
} from "../src/cinema/render3d.ts";
import {
  BlenderRenderSettingsSchema,
  FINISHES,
  blenderSceneFromCinema,
} from "../core/blender/scene.ts";
import { MESSAGES } from "../src/i18n.ts";
import { CAMERA_MOVES, planCinemaShot } from "../core/director/cinema-shot.ts";
import { DIRECTIONS } from "../core/prompts/directions.ts";

test("every choice the Cinema page offers is settings the service accepts", () => {
  for (const size of Object.keys(RENDER3D_SIZES) as Render3DChoices["size"][])
    for (const seconds of RENDER3D_SECONDS)
      for (const fps of RENDER3D_FPS)
        for (const quality of Object.keys(
          RENDER3D_QUALITY,
        ) as Render3DChoices["quality"][])
          for (const move of RENDER3D_MOVES)
            for (const light of RENDER3D_LIGHTS)
              for (const finish of RENDER3D_FINISHES) {
                const settings = render3dSettings({
                  size,
                  seconds,
                  fps,
                  quality,
                  move,
                  light,
                  finish,
                });
                assert.ok(settings.frames <= 120);
                BlenderRenderSettingsSchema.parse(settings);
              }
});

test("the default render is the small, quick one, the orbit under the neutral light it always was", () => {
  assert.deepEqual(render3dSettings(DEFAULT_RENDER3D_CHOICES), {
    width: 320,
    height: 180,
    fps: 30,
    frames: 30,
    samples: 8,
    orbitDegrees: 90,
  });
});

test("a finished render names the asset it made; anything else is not a video", () => {
  const id = "0b7a1c64-4a39-4e5e-9a3f-2f1f0f7d6c11";
  assert.deepEqual(
    render3dView({ id: "j", state: "COMPLETED", artifact: `asset:${id}` }),
    { kind: "done", assetId: id },
  );
  for (const artifact of [null, "", "asset:../x", `file:${id}`, `asset:${id}x`])
    assert.equal(
      render3dView({ id: "j", state: "COMPLETED", artifact }).kind,
      "failed",
    );
});

test("a running render shows its progress, never 100% before it is done", () => {
  assert.deepEqual(render3dView({ id: "j", state: "QUEUED" }), {
    kind: "working",
    percent: 0,
  });
  assert.deepEqual(
    render3dView({ id: "j", state: "RUNNING", progress: 0.42 }),
    {
      kind: "working",
      percent: 42,
    },
  );
  assert.equal(
    (render3dView({ id: "j", state: "RUNNING", progress: 1 }) as any).percent,
    99,
  );
});

test("a failed or cancelled render says so", () => {
  assert.deepEqual(
    render3dView({ id: "j", state: "FAILED", error: "Blender stopped." }),
    { kind: "failed", message: "Blender stopped." },
  );
  assert.deepEqual(render3dView({ id: "j", state: "FAILED" }), {
    kind: "failed",
    message: null,
  });
  assert.deepEqual(render3dView({ id: "j", state: "CANCELLED" }), {
    kind: "cancelled",
  });
});

test("the panel's words are in English and Arabic", () => {
  const { en, ar } = MESSAGES;
  const keys = Object.keys(en).filter((k) => k.startsWith("render3d."));
  assert.ok(keys.length >= 20);
  for (const k of keys) assert.ok(ar[k as keyof typeof ar], k);
  assert.match(en["render3d.done"], /Rendered with Blender/);
});

test("a move and a light are the Director's own: the same settings from the page", () => {
  const settings = (
    move: Render3DChoices["move"],
    light: Render3DChoices["light"],
  ) => render3dSettings({ ...DEFAULT_RENDER3D_CHOICES, move, light });
  assert.deepEqual(
    RENDER3D_MOVES.map((m) => {
      const { orbitDegrees, dolly, panDegrees, shake } = settings(m, "neutral");
      return [m, orbitDegrees, dolly, panDegrees, shake];
    }),
    [
      ["still", 0, undefined, undefined, undefined],
      ["pan", 0, undefined, 30, undefined],
      ["push", 0, 0.35, undefined, undefined],
      ["pull", 0, -0.35, undefined, undefined],
      ["handheld", 0, undefined, undefined, 0.03],
      ["orbit", 90, undefined, undefined, undefined],
    ],
  );
  assert.equal(settings("still", "neutral").lighting, undefined);
  assert.equal(settings("still", "golden").lighting, "golden");
  // The planner gives a Director shot the same settings for the same words.
  for (const move of RENDER3D_MOVES)
    for (const light of RENDER3D_LIGHTS) {
      const fromPage = settings(move, light);
      const fromDirector = planCinemaShot({
        shotId: "1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b",
        direction:
          light === "neutral" ? { movement: move } : { movement: move, light },
        seconds: 1,
        fps: 30,
      }).settings;
      for (const key of [
        "orbitDegrees",
        "dolly",
        "panDegrees",
        "shake",
        "lighting",
      ] as const)
        assert.equal(
          fromPage[key],
          fromDirector[key],
          `${move} ${light} ${key}`,
        );
    }
});

test("every movement word has its camera move, and the panel offers each", () => {
  // A word added without a move would render as a still shot without saying so.
  assert.deepEqual(
    Object.keys(CAMERA_MOVES).sort(),
    Object.keys(DIRECTIONS.movement).sort(),
  );
  assert.deepEqual(
    [...RENDER3D_MOVES].sort(),
    Object.keys(DIRECTIONS.movement).sort(),
  );
  assert.ok(
    Object.isFrozen(CAMERA_MOVES) && Object.isFrozen(CAMERA_MOVES.push),
  );
});

test("a finish reaches the render as the compositor's settings; none is no compositing at all", () => {
  const scene = (finish: Render3DChoices["finish"]) =>
    blenderSceneFromCinema(
      planCinemaShot({
        shotId: "2c3d4e5f-6071-4829-9abc-1d2e3f405162",
        direction: {},
        seconds: 1,
        fps: 30,
      }).scene,
      render3dSettings({ ...DEFAULT_RENDER3D_CHOICES, finish }),
    );
  assert.equal(render3dSettings(DEFAULT_RENDER3D_CHOICES).finish, undefined);
  assert.deepEqual(scene("none").finish, {
    glow: 0,
    vignette: 0,
    dispersion: 0,
  });
  for (const finish of ["glow", "vignette", "film"] as const)
    assert.deepEqual(scene(finish).finish, FINISHES[finish]);
});
