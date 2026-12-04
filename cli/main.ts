import { openAsBlob } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { YamakanError } from "../sdk/client.ts";
import type { Operation } from "../sdk/client.ts";
import {
  CredentialError,
  clientFromEnvironment,
  localServiceUrl,
  resolveCredential,
} from "../sdk/credentials.ts";
import type { Credential } from "../sdk/credentials.ts";
import { waitForJob } from "../sdk/wait.ts";
import { renderHelp, renderOperationHelp, usage } from "./help.ts";
const [name = "help", args = "{}", ...rest] = process.argv.slice(2);
// Ids may hold a hyphen, but an option typed here must not silently become one.
const checkedRequestId = (id: string | undefined) => {
  if (id?.startsWith("-"))
    throw new Error("A request id on the command line cannot start with '-'.");
  return id;
};
localServiceUrl(process.env, "CLI connects only to the local Yamakan server.");
const isHelp = ["help", "--help", "-h"].includes(name);
const hasAgentVariable = () =>
  ["AGENT_TOKEN", "AGENT_TOKEN_FILE"].some(
    (key) =>
      process.env[`YAMAKAN_${key}`] !== undefined ||
      process.env[`DARZAIN_${key}`] !== undefined,
  );
// The credential stopped working after the start (a token file removed): nothing was sent.
const credentialLost = (e: CredentialError) => {
  console.error(e.message);
  process.exitCode = 2;
};
const refused = (e: YamakanError) => {
  console.error(
    JSON.stringify({
      code: e.code,
      message: e.message,
      retryable: e.retryable,
      requestId: e.requestId,
    }),
  );
  process.exitCode = 1;
};
// The credential (MPR-503), by the rule MCP and the SDK share: an agent's token from
// YAMAKAN_AGENT_TOKEN or YAMAKAN_AGENT_TOKEN_FILE, else the workspace token. It is read once here,
// so a credential that cannot be used ends the CLI before anything is sent, and again for each
// request.
let credential: Credential | null = null;
try {
  credential = resolveCredential(process.env, { allowLocalClient: true });
  await credential.read();
} catch (e) {
  if (!(e instanceof CredentialError)) throw e;
  credential = null;
  if (isHelp && e.reason === "file" && !hasAgentVariable()) {
    // No workspace token: the service has not run here. The verbs need no service.
    console.log(usage());
    console.error(
      `\n${e.message} The list of operations needs the running Yamakan service.`,
    );
    process.exitCode = 1;
  } else {
    console.error(e.message);
    process.exitCode = 2;
  }
}
if (credential) {
  const client = clientFromEnvironment({ credential });
  if (isHelp) {
    // One catalog request, the caller's own: what this credential may call.
    try {
      const catalog = await client.catalog();
      const operation = name === "help" ? process.argv[3] : undefined;
      if (operation === undefined)
        console.log(
          renderHelp(catalog, credential.principalKind, credential.source),
        );
      else {
        const entry = catalog.tools.find(
          (t) =>
            t.name === operation || t.deprecatedAliases?.includes(operation),
        );
        const withheld = catalog.withheld.find(
          (w) =>
            w.name === operation || w.deprecatedAliases?.includes(operation),
        );
        if (entry) console.log(renderOperationHelp(entry));
        else {
          console.error(
            withheld
              ? `${withheld.name} is withheld from this credential (${withheld.reason}).`
              : `Unknown operation: ${operation}. Run "npm run cli -- help" for the list.`,
          );
          process.exitCode = 1;
        }
      }
    } catch (e) {
      // Not reached, or not proved to be this workspace's Yamakan: the verbs need no service.
      if (e instanceof CredentialError) credentialLost(e);
      else if (e instanceof YamakanError && e.code !== "UNAVAILABLE")
        refused(e);
      else {
        console.log(usage());
        console.error(
          "\nThe list of operations needs the running Yamakan service, which could not be reached.",
        );
        process.exitCode = 1;
      }
    }
  } else if (name === "wait") {
    // wait (MPR-502): follows a job until it finishes and prints its last status. Each request
    // reads the credential again, so a wait outlives a restart of the service (which makes a new
    // workspace token). Exit 0 when the job succeeded, 1 when it failed or was cancelled or the call
    // was refused, 2 when time ran out.
    const jobId = args === "{}" ? "" : args;
    const seconds = rest[0] === undefined ? 600 : Number(rest[0]);
    if (!jobId || !Number.isFinite(seconds) || seconds <= 0)
      throw new Error("Usage: npm run cli -- wait <jobId> [timeoutSeconds]");
    try {
      const { job, finished } = await waitForJob(() => client, jobId, {
        timeoutMs: seconds * 1000,
      });
      console.log(JSON.stringify(job, null, 2));
      // Set, not exit(): ending at once with sockets open can abort the process on Windows.
      process.exitCode = !finished ? 2 : job?.detail === "succeeded" ? 0 : 1;
    } catch (e) {
      if (e instanceof CredentialError) credentialLost(e);
      else if (e instanceof YamakanError) refused(e);
      else throw e;
    }
  } else
    try {
      // stage-document reads a local file here; the server only ever sees its
      // bytes, never the path. Commit the receipt with yamakan.document.commit.
      const stageDocument = async () => {
        const [projectId, kind, version, file, requestId] = [args, ...rest];
        if (
          !projectId ||
          !file ||
          (kind !== "studio" && kind !== "cinemaScene")
        )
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
      // import (MPR-503) reads a local media file here and sends its bytes and a name, never the
      // path. The upload keeps no receipt, so it is not retried: a second import adds a second asset.
      const importMedia = async () => {
        const [projectId, file, given] = [args, ...rest];
        if (projectId === "{}" || !file)
          throw new Error(
            "Usage: npm run cli -- import <projectId> <file> [name]",
          );
        // Sent from the file as it is read, not loaded into memory first.
        return client.importAsset(
          projectId,
          await openAsBlob(file),
          given ?? path.basename(file),
        );
      };
      const result =
        name === "tools"
          ? await client.catalog()
          : name === "stage-document"
            ? await stageDocument()
            : name === "import"
              ? await importMedia()
              : // The same request id after a lost response replays the original.
                // A command that keeps no receipt refuses an id.
                await client.call(
                  name as Operation,
                  JSON.parse(args),
                  checkedRequestId(rest[0]),
                );
      console.log(JSON.stringify(result, null, 2));
    } catch (e) {
      if (e instanceof CredentialError) credentialLost(e);
      else if (e instanceof YamakanError) refused(e);
      else throw e;
    }
}
