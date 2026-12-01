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
  if (state.unapplied && state.downloadedUnapplied !== state.unapplied)
    return false;
  return true;
}
