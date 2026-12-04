// Which credential a client outside the browser sends (MPR-503): one rule for MCP, the CLI and
// code. Node-only: sdk/client.ts and the browser never import it.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { YamakanClient } from "./client.ts";
import { nodeFetch } from "./node-fetch.ts";

export type Environment = Record<string, string | undefined>;

// YAMAKAN_ names, with the older DARZAIN_ prefix still read. An empty value counts as unset.
const variable = (env: Environment, key: string) =>
  env[`YAMAKAN_${key}`] || env[`DARZAIN_${key}`];
// An agent variable that is present at all is set: one holding nothing, or only spaces, is a
// blank credential and is refused, never taken as absent (which would mean the stronger token).
const present = (env: Environment, key: string) =>
  env[`YAMAKAN_${key}`] !== undefined
    ? env[`YAMAKAN_${key}`]
    : env[`DARZAIN_${key}`];

/** Why no credential could be used. Nothing was sent to the service. */
export class CredentialError extends Error {
  // none: neither agent variable is set and the workspace token is not allowed here. blank: the
  // variable in use is empty or holds only spaces. file: the agent's token file cannot be read or
  // is empty. workspace: the workspace token cannot be read or is empty, which is also what a
  // reader sees for a moment while the service starts and writes a new one: worth trying again.
  readonly reason: "none" | "blank" | "file" | "workspace";
  constructor(
    reason: "none" | "blank" | "file" | "workspace",
    message: string,
  ) {
    super(message);
    this.name = "CredentialError";
    this.reason = reason;
  }
}

export type Credential = {
  principalKind: "agent" | "local-client";
  // Where it comes from, said without its value or any path.
  source:
    "YAMAKAN_AGENT_TOKEN" | "YAMAKAN_AGENT_TOKEN_FILE" | "the workspace token";
  // Read for every request: a token file can be replaced, and the service makes a new workspace
  // token each time it starts.
  read(): Promise<string>;
};

/**
 * A non-blank YAMAKAN_AGENT_TOKEN wins; else YAMAKAN_AGENT_TOKEN_FILE, read and trimmed for every
 * request. The variable in use being empty or only spaces, or a token file that is missing,
 * unreadable or empty, is refused: there is never a fallback to the stronger workspace token. That token is
 * used only when neither variable is set and allowLocalClient is true.
 */
export function resolveCredential(
  env: Environment,
  options: { allowLocalClient: boolean },
): Credential {
  const token = present(env, "AGENT_TOKEN");
  const file = present(env, "AGENT_TOKEN_FILE");
  if (token?.trim()) {
    const value = token.trim();
    return {
      principalKind: "agent",
      source: "YAMAKAN_AGENT_TOKEN",
      read: async () => value,
    };
  }
  if (file !== undefined) {
    if (!file.trim())
      throw new CredentialError(
        "blank",
        "YAMAKAN_AGENT_TOKEN_FILE is set but blank.",
      );
    const named = path.resolve(file);
    return {
      principalKind: "agent",
      source: "YAMAKAN_AGENT_TOKEN_FILE",
      read: async () => {
        let value: string;
        try {
          value = (await readFile(named, "utf8")).trim();
        } catch {
          throw new CredentialError(
            "file",
            "The file YAMAKAN_AGENT_TOKEN_FILE names cannot be read.",
          );
        }
        if (!value)
          throw new CredentialError(
            "file",
            "The file YAMAKAN_AGENT_TOKEN_FILE names is empty.",
          );
        return value;
      },
    };
  }
  if (token !== undefined)
    throw new CredentialError("blank", "YAMAKAN_AGENT_TOKEN is set but blank.");
  if (!options.allowLocalClient)
    throw new CredentialError(
      "none",
      "Neither YAMAKAN_AGENT_TOKEN nor YAMAKAN_AGENT_TOKEN_FILE is set.",
    );
  const workspace = path.resolve(variable(env, "WORKSPACE") || ".yamakan");
  return {
    principalKind: "local-client",
    source: "the workspace token",
    read: async () => {
      let value: string;
      try {
        value = (await readFile(path.join(workspace, "token"), "utf8")).trim();
      } catch {
        value = "";
      }
      // The service writes it when it starts, and writes a new one on each start.
      if (!value)
        throw new CredentialError(
          "workspace",
          "The workspace token cannot be read: is Yamakan running in this workspace?",
        );
      return value;
    },
  };
}

/** The service's address: only the local Yamakan server, on the loopback address. */
export function localServiceUrl(
  env: Environment,
  refusal = "Yamakan clients connect only to the local Yamakan server.",
) {
  const url = (variable(env, "URL") || "http://127.0.0.1:4318").replace(
    /\/+$/,
    "",
  );
  if (new URL(url).hostname !== "127.0.0.1") throw new Error(refusal);
  return url;
}

/**
 * A client for the local service, sending the credential of resolveCredential (pass one already
 * resolved to know its kind first). A credential failure is thrown before anything is sent.
 */
export function clientFromEnvironment(
  options: {
    env?: Environment;
    allowLocalClient?: boolean;
    credential?: Credential;
    fetch?: typeof fetch;
  } = {},
) {
  const env = options.env ?? process.env;
  const credential =
    options.credential ??
    resolveCredential(env, {
      allowLocalClient: options.allowLocalClient ?? false,
    });
  return new YamakanClient({
    baseUrl: localServiceUrl(env),
    token: credential.read,
    // A media import is sent from its file, not read into memory first (sdk/node-fetch.ts).
    fetch: options.fetch ?? nodeFetch,
  });
}
