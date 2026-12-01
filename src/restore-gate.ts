// Whether a revision may be restored now. A restore replaces the editor's head, so it waits until
// nothing the person made would be lost with it: an unsaved draft must have been downloaded as it
// stands, and so must a change kept aside after a conflict (or the person dismissed that change).
export function restoreAllowed<P>(state: {
  busy: boolean;
  verified: boolean;
  // The editor's undo history, when there is one.
  history: { past: readonly unknown[]; present: P } | null;
  downloadedDraft: P | null;
  // The change kept aside after a conflict, and the one the person downloaded.
  unapplied: P | null;
  downloadedUnapplied: P | null;
}): boolean {
  if (state.busy || !state.verified) return false;
  if (
    state.history?.past.length &&
    state.downloadedDraft !== state.history.present
  )
    return false;
  return keptAsideHandled(state.unapplied, state.downloadedUnapplied);
}

/** Whether a change kept aside after a conflict has been handled: there is none, or it was downloaded. */
export function keptAsideHandled<P>(
  unapplied: P | null,
  downloadedUnapplied: P | null,
): boolean {
  return !unapplied || downloadedUnapplied === unapplied;
}

/**
 * What stays kept aside when the editor takes a new head: the change (or its download marker) stays
 * while the editor stays on its project, as a file to download; leaving the project is refused
 * until it is handled, so it is never dropped unseen.
 */
export function keptAsideAfter<P extends { id: string }>(
  kept: P | null,
  nextProjectId: string,
): P | null {
  return kept && kept.id === nextProjectId ? kept : null;
}
