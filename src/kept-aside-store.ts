// A change kept aside after a conflict survives a reload or a restart: it is written to this
// browser's storage until the person closes its notice, and it is shown again when its project is
// opened. Each kept change has its own record (its project and a random id), so two tabs on one
// project never overwrite or forget each other's; a page checks its own record is still there
// before it trusts it. Storage can be full, blocked or missing (a private window, a policy); then
// the change lives only in the page, which says so and warns before it is left.
export type KeptAsideStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

const PREFIX = "yamakan.keptAside.";
const FORMAT = "yamakan.kept-aside";

export type KeptAside<P> = { change: P; keptAtMs: number; id: string };

const keyOf = (projectId: string, id: string) => `${PREFIX}${projectId}.${id}`;

/** Writes the change under its own id; false when storage refused it (too big, blocked, missing). */
export function keepAside<P extends { id: string }>(
  storage: KeptAsideStorage | null,
  change: P,
  id: string,
  nowMs: number,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(
      keyOf(change.id, id),
      JSON.stringify({
        format: FORMAT,
        formatVersion: 1,
        keptAtMs: nowMs,
        change,
      }),
    );
    return true;
  } catch {
    // Nothing half-written is left: a record either holds the whole change or is not there.
    try {
      storage.removeItem(keyOf(change.id, id));
    } catch {
      // Storage refused that too; there was nothing of this change in it.
    }
    return false;
  }
}

const parse = <P extends { id: string }>(
  text: string | null,
  projectId: string,
): { change: P; keptAtMs: number } | null => {
  if (!text) return null;
  try {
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
};

/** Every change this browser keeps for a project, newest first; none when it cannot be read. */
export function readKeptAside<P extends { id: string }>(
  storage: KeptAsideStorage | null,
  projectId: string,
): KeptAside<P>[] {
  if (!storage) return [];
  try {
    const prefix = `${PREFIX}${projectId}.`;
    const found: KeptAside<P>[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const record = parse<P>(storage.getItem(key), projectId);
      if (record) found.push({ ...record, id: key.slice(prefix.length) });
    }
    return found.sort((a, b) => b.keptAtMs - a.keptAtMs);
  } catch {
    return [];
  }
}

/** Whether this change's own record is still in storage (another tab may have closed it). */
export function isKeptAside(
  storage: KeptAsideStorage | null,
  projectId: string,
  id: string,
): boolean {
  try {
    return (
      parse(storage?.getItem(keyOf(projectId, id)) ?? null, projectId) !== null
    );
  } catch {
    return false;
  }
}

/** Forgets one kept change (its notice was closed); another tab's are left. */
export function forgetKeptAside(
  storage: KeptAsideStorage | null,
  projectId: string,
  id: string,
): void {
  try {
    storage?.removeItem(keyOf(projectId, id));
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
