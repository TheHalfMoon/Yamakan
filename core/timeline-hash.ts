// What a timeline is, as one hash (MPR-303): the canonical project less what is not the timeline
// (its format and version, which depend on whether it holds documents; its revision, name,
// language, assets and documents). A document-only commit leaves it as it
// was; any change to a track, clip, scene, shot or the output does not.
import type { CanonicalProject } from "./canonical.ts";
import { canonicalJson, sha256Hex } from "./hash/canonical.ts";

export function timelineHash(project: CanonicalProject): string {
  const {
    format: _format,
    formatVersion: _formatVersion,
    revision: _revision,
    name: _name,
    language: _language,
    assets: _assets,
    documents: _documents,
    ...timeline
  } = project as CanonicalProject & { documents?: unknown };
  return sha256Hex(canonicalJson(timeline));
}
