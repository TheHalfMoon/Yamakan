// A change kept aside after a conflict survives a reload or a restart: it is written to this
// browser's storage under its project until the person downloads it or closes its notice, and it
// is shown again when that project is opened. Storage can be full, blocked or missing (a private
// window, a policy); then the change lives only in the page, as before, and leaving it is warned.
export type KeptAsideStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

const PREFIX = "yamakan.keptAside.";
const FORMAT = "yamakan.kept-aside";

export type KeptAside<P> = { change: P; keptAtMs: number };

/** Writes the change; false when storage refused it (too big, blocked or missing). */
export function keepAside<P extends { id: string }>(
  storage: KeptAsideStorage | null,
  change: P,
  nowMs: number,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(
      PREFIX + change.id,
      JSON.stringify({
        format: FORMAT,
        formatVersion: 1,
        keptAtMs: nowMs,
        change,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/** The change kept for a project, or null when there is none or it cannot be read. */
export function readKeptAside<P extends { id: string }>(
  storage: KeptAsideStorage | null,
  projectId: string,
): KeptAside<P> | null {
  if (!storage) return null;
  try {
    const text = storage.getItem(PREFIX + projectId);
    if (!text) return null;
    const value = JSON.parse(text) as {
      format?: unknown;
      formatVersion?: unknown;
      keptAtMs?: unknown;
      change?: { id?: unknown };
    };
    if (
      value.format !== FORMAT ||
      value.formatVersion !== 1 ||
      typeof value.keptAtMs !== "number" ||
      value.change?.id !== projectId
    )
      return null;
    return { change: value.change as P, keptAtMs: value.keptAtMs };
  } catch {
    return null;
  }
}

/** Forgets a project's kept change (it was downloaded and closed, or closed). */
export function forgetKeptAside(
  storage: KeptAsideStorage | null,
  projectId: string,
): void {
  try {
    storage?.removeItem(PREFIX + projectId);
  } catch {
    // Nothing to forget where nothing could be kept.
  }
}

/** This page's storage, or null where the browser refuses it. */
export function pageStorage(): KeptAsideStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
