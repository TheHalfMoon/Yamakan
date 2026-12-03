// MPR-502: one page of the revision cursor returns at most page events and scans at most scan
// rows. A module of its own, with no imports, so the registry's schemas can read it while the
// store (which imports the registry) is still loading; core/store.ts re-exports it.
export const EVENT_LIMITS = Object.freeze({ page: 200, scan: 5_000 });
