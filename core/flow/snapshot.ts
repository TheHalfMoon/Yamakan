// W18: read-only Flow projection of a Director run over a pipeline manifest.
// Flow never issues commands; it only describes stage state. Version 2 (MPR-302) adds what each
// stage needs and promises, its output as the project holds it now, and whether its approval
// stands, has expired or no longer matches the project, and why.
import type { PipelineManifest } from "../director/manifest.ts";
import type {
  DirectorRun,
  NextStageResult,
  StageStatus,
} from "../director/stages.ts";
import { stageRequiresApproval } from "../director/manifest.ts";
import type { StageOutputProblem } from "../director/outputs.ts";
import type {
  DroppedApproval,
  DroppedApprovalReason,
} from "../director/runtime.ts";

export const FLOW_ENABLED = true;

export type ApprovalState =
  "notRequired" | "none" | "awaiting" | "approved" | "expired" | "stale";

export type FlowApproval = {
  state: ApprovalState;
  approvedOutputHash: string | null;
  expiresAtMs: number | null;
  staleReason: DroppedApprovalReason | null;
};

/** A section stage's output as the project holds it now (MPR-301 stageOutput). */
export type FlowStageCurrent = {
  ready: boolean;
  outputHash: string | null;
  problems: StageOutputProblem[];
};

export type FlowStageView = {
  name: string;
  status: StageStatus | "not_started";
  requiresApproval: boolean;
  humanApproved: boolean;
  outputHash: string | null;
  produces: string[];
  requiredArtifactsIn: string[];
  successCriteria: string[];
  outputKind: string | null;
  current: FlowStageCurrent | null;
  summary: { shots: number; totalDurationTicks: number } | null;
  approval: FlowApproval;
};

export type FlowSnapshot = {
  format: "yamakan.flow-snapshot";
  formatVersion: 2;
  enabled: true;
  pipelineName: string;
  pipelineVersion: string;
  runId: string | null;
  projectId: string | null;
  runVersion: number | null;
  generatedAtMs: number;
  next: NextStageResult | null;
  stages: FlowStageView[];
  /** True: this view never mutates; callers must not treat it as a command. */
  readOnly: true;
};

/** What the caller read for the view: the time, the next stage, outputs and dropped approvals. */
export type FlowReading = {
  nowMs: number;
  // The project asked about, said even when it has no run yet.
  projectId?: string | null;
  next: NextStageResult | null;
  outputs?: Record<
    string,
    FlowStageCurrent & {
      summary?: { shots: number; totalDurationTicks: number } | null;
    }
  >;
  approvals?: Record<string, DroppedApproval>;
};

export function flowSnapshot(
  manifest: PipelineManifest,
  run: (DirectorRun & { version?: number }) | null,
  view?: FlowReading,
): FlowSnapshot {
  const byStage = new Map(
    (run?.receipts ?? []).map((r) => [r.stage, r] as const),
  );
  const nowMs = view?.nowMs ?? Date.now();
  return {
    format: "yamakan.flow-snapshot",
    formatVersion: 2,
    enabled: true,
    pipelineName: manifest.name,
    pipelineVersion: manifest.version,
    runId: run?.id ?? null,
    projectId: run?.projectId ?? view?.projectId ?? null,
    runVersion: run?.version ?? null,
    generatedAtMs: nowMs,
    next: view?.next ?? null,
    readOnly: true,
    stages: manifest.stages.map((s) => {
      const receipt = byStage.get(s.name);
      const requiresApproval = stageRequiresApproval(manifest, s.name);
      const dropped = view?.approvals?.[s.name];
      const output = view?.outputs?.[s.name];
      const status = receipt?.status ?? "not_started";
      // First match wins (MPR-302): an approval that stands, then one that expired, then one a
      // restore dropped, then a request for one, then one an upstream change or a changed output
      // dropped.
      const approval: FlowApproval = !requiresApproval
        ? approvalOf("notRequired")
        : receipt?.humanApproved
          ? receipt.approvalExpiresAtMs === null ||
            receipt.approvalExpiresAtMs > nowMs
            ? approvalOf(
                "approved",
                receipt.approvedOutputHash,
                receipt.approvalExpiresAtMs,
              )
            : approvalOf(
                "expired",
                receipt.approvedOutputHash,
                receipt.approvalExpiresAtMs,
              )
          : dropped?.reason === "restored"
            ? staleOf(dropped)
            : status === "awaiting_human"
              ? approvalOf("awaiting")
              : dropped
                ? staleOf(dropped)
                : approvalOf("none");
      return {
        name: s.name,
        status,
        requiresApproval,
        humanApproved: receipt?.humanApproved ?? false,
        outputHash: receipt?.outputHash ?? null,
        produces: s.produces ?? [],
        requiredArtifactsIn: s.required_artifacts_in ?? [],
        successCriteria: s.success_criteria ?? [],
        outputKind: s.output_kind ?? null,
        current: output
          ? {
              ready: output.ready,
              outputHash: output.outputHash,
              problems: output.problems,
            }
          : null,
        summary: output?.summary ?? null,
        approval,
      };
    }),
  };
}

const approvalOf = (
  state: ApprovalState,
  approvedOutputHash: string | null = null,
  expiresAtMs: number | null = null,
): FlowApproval => ({
  state,
  approvedOutputHash,
  expiresAtMs,
  staleReason: null,
});

const staleOf = (dropped: DroppedApproval): FlowApproval => ({
  state: "stale",
  approvedOutputHash: dropped.approvedOutputHash,
  expiresAtMs: dropped.expiresAtMs,
  staleReason: dropped.reason,
});
