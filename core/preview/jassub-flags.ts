/**
 * W12 / M15 live title preview gate (the browser preview runs JASSUB, credited in NOTICE).
 * Stays false until Q11 measurements pass and H1 native Arabic review signs off.
 * Server libass reference stills remain the primary preview path.
 */
export const JASSUB_ENABLED = false;

export function jassubCapability(): {
  id: string;
  available: boolean;
  reason?: string;
  unsupported?: readonly string[];
} {
  if (!JASSUB_ENABLED) {
    return {
      id: "live-title-preview",
      available: false,
      reason:
        "Live title preview in the browser is off until the Q11 measurements pass and a native Arabic review (H1) signs off. Titles are previewed as reference stills from the Yamakan Media Engine.",
      unsupported: [
        "live-title-preview-browser",
        "wasm-unsafe-eval-csp",
        "threaded-title-preview-coop-coep",
      ],
    };
  }
  return {
    id: "live-title-preview",
    available: true,
    reason:
      "Live title preview in the browser, without threads, now that the Q11 measurements passed and the native Arabic review (H1) signed off.",
  };
}
