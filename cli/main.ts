import { readFile } from "node:fs/promises";
import path from "node:path";
import { YamakanClient, YamakanError } from "../sdk/client.ts";
import type { Operation } from "../sdk/client.ts";
import { waitForJob } from "../sdk/wait.ts";
const [name, args = "{}", ...rest] = process.argv.slice(2);
if (!name)
  throw new Error(
    "Usage: npm run cli -- yamakan.project.list {} [requestId]\n" +
      "       npm run cli -- stage-document <projectId> <studio|cinemaScene> <schemaVersion> <file> [requestId]\n" +
      "       npm run cli -- wait <jobId> [timeoutSeconds]",
  );
// Ids may hold a hyphen, but an option typed here must not silently become one.
const checkedRequestId = (id: string | undefined) => {
  if (id?.startsWith("-"))
    throw new Error("A request id on the command line cannot start with '-'.");
  return id;
};
const env = (key: string) =>
  process.env[`YAMAKAN_${key}`] || process.env[`DARZAIN_${key}`];
const url = env("URL") || "http://127.0.0.1:4318";
if (new URL(url).hostname !== "127.0.0.1")
  throw new Error("CLI connects only to the local Yamakan server.");
const root = path.resolve(env("WORKSPACE") || ".yamakan");
const readToken = async () =>
  (await readFile(path.join(root, "token"), "utf8")).trim();
const client = new YamakanClient({ baseUrl: url, token: await readToken() });
// wait (MPR-502): follows a job until it finishes and prints its last status. Each call reads the
// token again, so a wait outlives a restart of the service (which makes a new one). Exit 0 when the
// job succeeded, 1 when it failed or was cancelled or the call was refused, 2 when time ran out.
if (name === "wait") {
  const jobId = args === "{}" ? "" : args;
  const seconds = rest[0] === undefined ? 600 : Number(rest[0]);
  if (!jobId || !Number.isFinite(seconds) || seconds <= 0)
    throw new Error("Usage: npm run cli -- wait <jobId> [timeoutSeconds]");
  try {
    const { job, finished } = await waitForJob(
      async () => new YamakanClient({ baseUrl: url, token: await readToken() }),
      jobId,
      { timeoutMs: seconds * 1000 },
    );
    console.log(JSON.stringify(job, null, 2));
    // Set, not exit(): ending at once with sockets open can abort the process on Windows.
    process.exitCode = !finished ? 2 : job?.detail === "succeeded" ? 0 : 1;
  } catch (e) {
    if (!(e instanceof YamakanError)) throw e;
    console.error(
      JSON.stringify({
        code: e.code,
        message: e.message,
        retryable: e.retryable,
        requestId: e.requestId,
      }),
    );
    process.exitCode = 1;
  }
}
if (name !== "wait")
  try {
    // stage-document reads a local file here; the server only ever sees its
    // bytes, never the path. Commit the receipt with yamakan.document.commit.
    const stageDocument = async () => {
      const [projectId, kind, version, file, requestId] = [args, ...rest];
      if (!projectId || !file || (kind !== "studio" && kind !== "cinemaScene"))
        throw new Error(
          "Usage: npm run cli -- stage-document <projectId> <studio|cinemaScene> <schemaVersion> <file> [requestId]",
        );
      // The request id is printed so a lost response can be retried safely.
      const id = checkedRequestId(requestId) ?? crypto.randomUUID();
      return {
        requestId: id,
        ...(await client.stageDocument(projectId, await readFile(file), {
          kind,
          schemaVersion: Number(version),
          requestId: id,
        })),
      };
    };
    const result =
      name === "tools"
        ? await client.catalog()
        : name === "stage-document"
          ? await stageDocument()
          : // The same request id after a lost response replays the original.
            // A command that keeps no receipt refuses an id.
            await client.call(
              name as Operation,
              JSON.parse(args),
              checkedRequestId(rest[0]),
            );
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    if (!(e instanceof YamakanError)) throw e;
    console.error(
      JSON.stringify({
        code: e.code,
        message: e.message,
        retryable: e.retryable,
        requestId: e.requestId,
      }),
    );
    process.exitCode = 1;
  }
