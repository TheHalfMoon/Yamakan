// The production pipeline (MPR-301): a project taken from brief to export through nine named
// stages, where nothing passes the script, the storyboard, the shot list or the final cut without
// a person's approval of exactly what the project holds at that moment. A stage is bound to a
// section of the project (recomputed from its head) or to a record; it names no tool, starts no
// generation, export, download or network request, and the approvals gate the run only.
import { parsePipelineManifest, registerBuiltinManifest } from "./manifest.ts";

export const PRODUCTION_PIPELINE = "production";

export const PRODUCTION_MANIFEST = parsePipelineManifest({
  name: PRODUCTION_PIPELINE,
  version: "1.0",
  description:
    "From brief to export in nine stages; a person approves the script, the storyboard, the shot list and the final cut as the project holds them.",
  category: "hybrid",
  stability: "beta",
  default_checkpoint_policy: "guided",
  stages: [
    {
      name: "brief",
      produces: ["research_brief"],
      output_kind: "storyBrief",
      checkpoint_required: true,
      human_approval_default: false,
      success_criteria: ["The story has a brief."],
    },
    {
      name: "script",
      required_artifacts_in: ["research_brief"],
      produces: ["script"],
      output_kind: "storyScript",
      checkpoint_required: true,
      human_approval_default: true,
      success_criteria: ["Every scene has its script, approved by a person."],
    },
    {
      name: "storyboard",
      required_artifacts_in: ["script"],
      produces: ["storyboard"],
      output_kind: "storyBoard",
      checkpoint_required: true,
      human_approval_default: true,
      success_criteria: [
        "Every scene has shots and every shot says what it is meant to show, approved by a person.",
      ],
    },
    {
      name: "shot_list",
      required_artifacts_in: ["storyboard"],
      produces: ["shot_list", "budget_envelope"],
      output_kind: "shotList",
      checkpoint_required: true,
      human_approval_default: true,
      success_criteria: [
        "The shots, their durations and the total, approved by a person.",
      ],
    },
    {
      name: "model_selection",
      required_artifacts_in: ["shot_list"],
      produces: ["route_plan"],
      output_kind: "routePlan",
      checkpoint_required: true,
      human_approval_default: false,
      success_criteria: [
        "Which routes could make each shot, and why the others cannot: a record, not a choice.",
      ],
    },
    {
      name: "generation",
      required_artifacts_in: ["route_plan"],
      produces: ["takes"],
      output_kind: "shotTakes",
      checkpoint_required: true,
      human_approval_default: false,
      success_criteria: ["Every shot has a selected take with ready media."],
    },
    {
      name: "editing",
      required_artifacts_in: ["takes"],
      produces: ["picture_edit"],
      output_kind: "timelinePicture",
      checkpoint_required: true,
      human_approval_default: false,
      success_criteria: ["The picture is edited on the timeline."],
    },
    {
      name: "sound",
      required_artifacts_in: ["picture_edit"],
      produces: ["final_cut"],
      output_kind: "finalCut",
      checkpoint_required: true,
      human_approval_default: true,
      success_criteria: [
        "The final cut, sound and captions included, approved by a person before it is exported.",
      ],
    },
    {
      name: "export",
      required_artifacts_in: ["final_cut"],
      produces: ["export_manifest"],
      output_kind: "exportManifest",
      checkpoint_required: true,
      human_approval_default: false,
      success_criteria: [
        "An export of the approved cut, with its provenance manifest.",
      ],
    },
  ],
});

registerBuiltinManifest(PRODUCTION_MANIFEST);

type StageNote = {
  // What Yamakan itself does at this stage.
  deterministic: string;
  // What a person, or the agent they authorise, supplies.
  supplied: string;
  // The commands that act at this stage.
  commands: readonly string[];
};

export const PRODUCTION_STAGE_NOTES: Readonly<Record<string, StageNote>> =
  Object.freeze({
    brief: {
      deterministic:
        "Checks the brief's bounds and binds the stage to its hash.",
      supplied:
        "The brief, written by a person in the Story page or by an agent through yamakan.story.save and yamakan.pack.save.",
      commands: [
        "yamakan.story.save",
        "yamakan.pack.save",
        "yamakan.director.stageOutput",
      ],
    },
    script: {
      deterministic:
        "Checks each scene's script, hashes them in order, and binds the person's approval to that hash.",
      supplied: "Each scene's script, by a person or an agent.",
      commands: [
        "yamakan.story.save",
        "yamakan.director.stageOutput",
        "yamakan.director.approve",
      ],
    },
    storyboard: {
      deterministic:
        "Checks every shot says what it is meant to show and binds the approval to the shots, their intent and reference packs.",
      supplied:
        "Shots, their intent and reference packs, by a person or an agent (yamakan.story.save, yamakan.pack.save).",
      commands: [
        "yamakan.story.save",
        "yamakan.pack.save",
        "yamakan.director.approve",
      ],
    },
    shot_list: {
      deterministic:
        "Computes each shot's duration and the total, and binds the approval to them.",
      supplied: "Shot durations, by a person or an agent.",
      commands: ["yamakan.story.save", "yamakan.director.approve"],
    },
    model_selection: {
      deterministic:
        "Records, from the router's explanation, which routes could make each shot and why the others cannot. It records what is available; it chooses nothing.",
      supplied: "Nothing.",
      commands: ["yamakan.router.explain", "yamakan.director.advance"],
    },
    generation: {
      deterministic:
        "Records takes and checks every shot has a selected take whose media is ready.",
      supplied:
        "Media, by a person through yamakan.generation.start (human-only), by import, or by yamakan.director.renderShot.",
      commands: [
        "yamakan.generation.start",
        "yamakan.director.renderShot",
        "yamakan.story.save",
      ],
    },
    editing: {
      deterministic:
        "Assembles the story onto the timeline, validates every edit and keeps undo; binds the stage to the picture.",
      supplied:
        "Editing decisions, as typed timeline operations or proposals a person applies.",
      commands: [
        "yamakan.story.assemble",
        "yamakan.project.applyBatch",
        "yamakan.proposal.create",
        "yamakan.proposal.apply",
      ],
    },
    sound: {
      deterministic:
        "Applies clip sound operations and caption commands, and binds the person's approval to the final cut (timeline, media and captions).",
      supplied:
        "Sound media and caption text; yamakan.audio.transcribe still refuses, so captions are written, not transcribed.",
      commands: [
        "yamakan.project.applyBatch",
        "yamakan.captions.save",
        "yamakan.director.approve",
      ],
    },
    export: {
      deterministic:
        "Exports at the person's request and records the export's provenance manifest; the stage completes only with the manifest of the approved cut.",
      supplied: "The request to export.",
      commands: [
        "yamakan.export.video",
        "yamakan.export.manifest",
        "yamakan.director.advance",
      ],
    },
  });
