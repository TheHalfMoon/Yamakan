// MPR-502: following a job, and committed project revisions, without tight polling. waitForJob
// loops yamakan.job.wait, passing back what it last saw, so the service answers only when the job
// changes; followEvents pages yamakan.events.read and sleeps only when a page is empty. Both take
// a client, or a function that makes one for each call (a service restart gives the workspace a
// new token, which such a function reads again).
import { YamakanClient, YamakanError } from "./client.ts";
import type { OperationResult } from "./client.ts";

export type JobView = OperationResult<"yamakan.job.status">;
export type EventsPage = Pick<
  OperationResult<"yamakan.events.read">,
  "events" | "next" | "epoch" | "reset"
>;
type Clients = YamakanClient | (() => YamakanClient | Promise<YamakanClient>);

const FINISHED = ["succeeded", "failed", "cancelled", "reconciliationRequired"];
// One wait is at most this long; the service caps it there too.
const WAIT_MS = 25_000;
// A refused credential is retried this many times in a row, then given up: a restart's new token
// is read by the next call, but a revoked one never comes back.
const CREDENTIAL_RETRIES = 10;

const clientOf = async (clients: Clients) =>
  typeof clients === "function" ? await clients() : clients;

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Follows a job until it finishes or timeoutMs (default 10 minutes) passes: { job, finished }.
 * With onUpdate it is told of each change of state and each rise in progress; without it, a wait
 * ends only on a change of state or after 25 seconds. A
 * network failure is retried with a growing pause up to 5 seconds, BUSY after 1 second; against a
 * service without yamakan.job.wait it reads yamakan.job.status once a second instead.
 */
export async function waitForJob(
  clients: Clients,
  jobId: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    onUpdate?: (job: JobView) => void;
  } = {},
): Promise<{ job: JobView | null; finished: boolean }> {
  const { signal, onUpdate } = options;
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
  const left = () => Math.max(0, deadline - Date.now());
  let last: JobView | null = null;
  let pause = 250;
  let polling = false;
  let refusedCredential = 0;
  while (left() > 0) {
    signal?.throwIfAborted();
    try {
      const client = await clientOf(clients);
      const asked = Date.now();
      const job: JobView = polling
        ? await client.call("yamakan.job.status", { jobId }, undefined, {
            signal,
          })
        : await client.call(
            "yamakan.job.wait",
            {
              jobId,
              // The first call reads the job at once (a zero wait), so the state it starts in
              // is known and every change after it is seen.
              waitMs: last ? Math.min(WAIT_MS, left()) : 0,
              // Progress is passed back only for a caller that wants each update: without
              // one, only a change of state (or the time) ends a wait, so a long job takes few calls.
              ...(last ? { knownDetail: last.detail } : {}),
              ...(last && onUpdate ? { knownProgress: last.progress } : {}),
            },
            undefined,
            { signal },
          );
      pause = 250;
      refusedCredential = 0;
      const previous = last;
      if (!last || job.detail !== last.detail || job.progress !== last.progress)
        onUpdate?.(job);
      last = job;
      if (FINISHED.includes(job.detail)) return { job, finished: true };
      const unchanged =
        previous !== null &&
        job.detail === previous.detail &&
        job.progress === previous.progress;
      if (polling || (unchanged && Date.now() - asked < 1000))
        await sleep(Math.min(1000, left()), signal);
    } catch (e) {
      // An agent's credential that cannot be used (sdk/credentials.ts, matched by name so this
      // file stays free of Node imports) sent nothing, and waiting will not change it. A workspace
      // token missing for a moment while the service restarts is tried again below.
      const credential = e as { name?: unknown; reason?: unknown } | null;
      if (
        signal?.aborted ||
        (credential?.name === "CredentialError" &&
          credential.reason !== "workspace")
      )
        throw e;
      // UNAVAILABLE is what the client says when the service did not answer its identity check
      // (stopped, or still starting): the same as not reaching it.
      if (e instanceof YamakanError && e.code !== "UNAVAILABLE") {
        if (e.code === "VALIDATION" && e.message === "Unknown operation.") {
          // An older service: read the status once a second instead.
          polling = true;
          continue;
        }
        if (e.code === "BUSY") {
          await sleep(Math.min(1000, left()), signal);
          continue;
        }
        if (
          e.code === "UNAUTHENTICATED" &&
          typeof clients === "function" &&
          ++refusedCredential <= CREDENTIAL_RETRIES
        ) {
          await sleep(Math.min(pause, left()), signal);
          pause = Math.min(pause * 2, 5000);
          continue;
        }
        throw e;
      }
      // Not reached (the service restarting, or gone): try again, more slowly each time.
      await sleep(Math.min(pause, left()), signal);
      pause = Math.min(pause * 2, 5000);
    }
  }
  return { job: last, finished: false };
}

/**
 * Pages of committed project revisions from a cursor, for as long as the caller reads them. Pass
 * the epoch back (it is in every page) so a restore's reset is seen. It sleeps intervalMs (default
 * 2000, at least 500) only when a page holds nothing and nothing more is waiting.
 */
export async function* followEvents(
  clients: Clients,
  options: {
    after?: number;
    epoch?: number;
    projectId?: string;
    intervalMs?: number;
    signal?: AbortSignal;
  } = {},
): AsyncGenerator<EventsPage> {
  const interval = Math.max(500, options.intervalMs ?? 2000);
  let after = options.after ?? 0;
  let epoch = options.epoch;
  let pause = 250;
  while (!options.signal?.aborted) {
    let page;
    try {
      page = await (
        await clientOf(clients)
      ).call(
        "yamakan.events.read",
        {
          after,
          ...(epoch !== undefined ? { epoch } : {}),
          ...(options.projectId ? { projectId: options.projectId } : {}),
        },
        undefined,
        { signal: options.signal },
      );
    } catch (e) {
      if (
        options.signal?.aborted ||
        (e instanceof YamakanError && e.code !== "UNAVAILABLE")
      )
        throw e;
      // Not reached (the service restarting, or gone): try again, more slowly each time.
      await sleep(pause, options.signal);
      pause = Math.min(pause * 2, 5000);
      continue;
    }
    pause = 250;
    after = page.next;
    epoch = page.epoch;
    yield {
      events: page.events,
      next: page.next,
      epoch: page.epoch,
      reset: page.reset,
    };
    if (!page.events.length && !page.more)
      await sleep(interval, options.signal);
  }
}
