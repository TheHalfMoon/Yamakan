// MPR-503: the CLI as an agent, its generated help and its import verb, and the credential rule
// it shares with MCP and the SDK (sdk/credentials.ts).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { catalog as registryCatalog } from "../core/command/registry.ts";
import { mediaTools } from "../core/process/workers.ts";
import { ProjectStore } from "../core/store.ts";
import { renderHelp, renderOperationHelp, usage } from "../cli/help.ts";
import type { Catalog } from "../cli/help.ts";
import { YamakanClient } from "../sdk/client.ts";
import { CredentialError, resolveCredential } from "../sdk/credentials.ts";
import { serviceProof, tokenKey } from "../sdk/service-proof.ts";
import { waitForJob } from "../sdk/wait.ts";

const bases: string[] = [];
after(() =>
  Promise.all(bases.map((b) => rm(b, { recursive: true, force: true }))),
);
const temp = async (name: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), `yamakan-cli-${name}-`));
  bases.push(dir);
  return dir;
};
const at = (file: string) =>
  fileURLToPath(new URL(`../${file}`, import.meta.url));

// ---- The credential rule.

test("the credential rule: the agent's token wins, its file is read for every request, and nothing falls back", async () => {
  const dir = await temp("rule");
  const file = path.join(dir, "agent.token");
  await writeFile(file, " first \n");
  const workspace = path.join(dir, "ws");

  const fromEnv = resolveCredential(
    { YAMAKAN_AGENT_TOKEN: " env-token ", YAMAKAN_AGENT_TOKEN_FILE: file },
    { allowLocalClient: true },
  );
  assert.equal(fromEnv.principalKind, "agent");
  assert.equal(await fromEnv.read(), "env-token");

  const fromFile = resolveCredential(
    { YAMAKAN_AGENT_TOKEN_FILE: file, YAMAKAN_WORKSPACE: workspace },
    { allowLocalClient: true },
  );
  assert.equal(fromFile.source, "YAMAKAN_AGENT_TOKEN_FILE");
  assert.equal(await fromFile.read(), "first");
  await writeFile(file, "second");
  assert.equal(await fromFile.read(), "second", "read again for each request");

  // The older prefix is read the same way.
  assert.equal(
    await resolveCredential(
      { DARZAIN_AGENT_TOKEN: "legacy" },
      { allowLocalClient: false },
    ).read(),
    "legacy",
  );

  const refused = (env: Record<string, string>, reason: string) =>
    assert.throws(
      () => resolveCredential(env, { allowLocalClient: true }),
      (e) => e instanceof CredentialError && e.reason === reason,
    );
  refused({ YAMAKAN_AGENT_TOKEN: "   " }, "blank");
  // Present but empty is set, not absent: never the stronger workspace token.
  refused({ YAMAKAN_AGENT_TOKEN: "" }, "blank");
  refused({ YAMAKAN_AGENT_TOKEN_FILE: "" }, "blank");
  refused({ YAMAKAN_AGENT_TOKEN: "", DARZAIN_AGENT_TOKEN: "legacy" }, "blank");
  refused({ YAMAKAN_AGENT_TOKEN_FILE: "  " }, "blank");
  assert.throws(
    () => resolveCredential({}, { allowLocalClient: false }),
    (e) => e instanceof CredentialError && e.reason === "none",
  );

  const missing = resolveCredential(
    { YAMAKAN_AGENT_TOKEN_FILE: path.join(dir, "absent") },
    { allowLocalClient: true },
  );
  await assert.rejects(
    missing.read(),
    (e) => e instanceof CredentialError && e.reason === "file",
  );
  await writeFile(file, " \n");
  await assert.rejects(
    fromFile.read(),
    (e) => e instanceof CredentialError && e.reason === "file",
  );

  // Neither variable: the workspace token, only where it is allowed. Missing, it is refused too.
  const local = resolveCredential(
    { YAMAKAN_WORKSPACE: workspace },
    { allowLocalClient: true },
  );
  assert.equal(local.principalKind, "local-client");
  await assert.rejects(
    local.read(),
    (e) => e instanceof CredentialError && e.reason === "workspace",
  );
});

test("a token function is called once for each request, and the value it gives is the one proved and sent", async () => {
  // A stand-in that proves itself for whichever token the client resolved this time.
  const proved: string[] = [];
  const sentOk: (string | null)[] = [];
  let m = 0;
  const client = new YamakanClient({
    baseUrl: "http://127.0.0.1:1",
    token: () => `token-${++m}`,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v1/hello") {
        const token = `token-${m}`;
        proved.push(token);
        const key = await tokenKey(token);
        const proof = await serviceProof(
          key,
          url.searchParams.get("nonce")!,
          url.origin,
        );
        return new Response(JSON.stringify({ proof }));
      }
      sentOk.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify({ tools: [], withheld: [] }));
    }) as typeof fetch,
  });
  await client.catalog();
  await client.catalog();
  assert.equal(m, 2, "one call of the function per request");
  assert.deepEqual(proved, ["token-1", "token-2"]);
  assert.deepEqual(sentOk, ["Bearer token-1", "Bearer token-2"]);
});

test("nodeFetch sends a Blob body through node:http with its length, and everything else to fetch", async () => {
  const { createServer: http } = await import("node:http");
  const { nodeFetch } = await import("../sdk/node-fetch.ts");
  const received: {
    length: string | undefined;
    bytes: number;
    name: unknown;
  }[] = [];
  const server = http((req, res) => {
    let bytes = 0;
    req.on("data", (c: Buffer) => (bytes += c.length));
    req.on("end", () => {
      received.push({
        length: req.headers["content-length"],
        bytes,
        name: req.headers["x-asset-name"],
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, bytes }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
  try {
    const blob = new Blob([new Uint8Array(300_000)]);
    const answer = await nodeFetch(url, {
      method: "POST",
      headers: { "X-Asset-Name": "a.mp4" },
      body: blob,
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { ok: true, bytes: 300_000 });
    assert.deepEqual(received[0], {
      length: "300000",
      bytes: 300_000,
      name: "a.mp4",
    });
    // Not a Blob: the global fetch, unchanged.
    const plain = await nodeFetch(url, { method: "POST", body: "text" });
    assert.equal(plain.status, 200);
    assert.equal(received[1]!.bytes, 4);
    // A stream with its length goes through node:http too; a length the caller set for a Blob is
    // the Blob's own.
    const streamed = await nodeFetch(url, {
      method: "POST",
      headers: { "Content-Length": "5" },
      body: new Blob([new Uint8Array(5)]).stream(),
      duplex: "half",
    } as RequestInit);
    assert.equal(streamed.status, 200);
    assert.deepEqual(received[2], { length: "5", bytes: 5, name: undefined });
    await nodeFetch(url, {
      method: "POST",
      headers: { "Content-Length": "999" },
      body: new Blob([new Uint8Array(7)]),
    });
    assert.equal(received[3]!.length, "7");
  } finally {
    server.close();
  }
});

test("nodeFetch answers a 202, a 204 and an early refusal of a small body as the service gave them", async () => {
  const { createServer: http } = await import("node:http");
  const { nodeFetch } = await import("../sdk/node-fetch.ts");
  const server = http((req, res) => {
    if (req.url === "/accepted") {
      req.resume();
      req.on("end", () => {
        res.statusCode = 202;
        res.end(JSON.stringify({ job: "j" }));
      });
    } else if (req.url === "/none") {
      req.resume();
      req.on("end", () => {
        res.statusCode = 204;
        res.end();
      });
    } else {
      // Refused before the body is read, as the upload route refuses a scope.
      res.setHeader("Connection", "close");
      res.statusCode = 403;
      res.end(JSON.stringify({ error: { code: "SCOPE_DENIED" } }));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const blob = new Blob([new Uint8Array(1000)]);
    const accepted = await nodeFetch(`${base}/accepted`, {
      method: "POST",
      body: blob,
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { job: "j" });
    const none = await nodeFetch(`${base}/none`, {
      method: "POST",
      body: blob,
    });
    assert.equal(none.status, 204);
    // A stream that ends before its declared length is ended as failed, not left waiting.
    await assert.rejects(
      nodeFetch(`${base}/accepted`, {
        method: "POST",
        headers: { "Content-Length": "10" },
        body: new Blob([new Uint8Array(4)]).stream(),
        duplex: "half",
      } as RequestInit),
    );
    const refused = await nodeFetch(`${base}/refuse`, {
      method: "POST",
      body: blob,
    });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).error.code, "SCOPE_DENIED");
  } finally {
    server.close();
  }
});

test("with a refused proof the token is never sent", async () => {
  const sent: (string | null)[] = [];
  let n = 0;
  const client = new YamakanClient({
    baseUrl: "http://127.0.0.1:1",
    token: () => `token-${++n}`,
    // The proof is refused, so nothing past it is sent: what reached the proof is recorded.
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      void input;
      return new Response(JSON.stringify({ proof: "0".repeat(64) }));
    }) as typeof fetch,
  });
  await assert.rejects(client.catalog());
  await assert.rejects(client.catalog());
  // Each request called the function once; the token never went out without a proof.
  assert.equal(n, 2);
  assert.deepEqual(sent, [null, null]);
});

test("waitForJob tries a workspace token missing mid-restart again, and stops on an agent's credential", async () => {
  let n = 0;
  const restarting = {
    call: async () => {
      if (++n === 1)
        throw new CredentialError(
          "workspace",
          "The workspace token cannot be read.",
        );
      return { id: "j", detail: "succeeded", progress: 1 };
    },
  } as unknown as YamakanClient;
  const out = await waitForJob(() => restarting, "j", { timeoutMs: 10_000 });
  assert.equal(out.finished, true);
  assert.equal(n, 2);
  for (const reason of ["file", "blank"] as const) {
    const lost = {
      call: async () => {
        throw new CredentialError(reason, "lost");
      },
    } as unknown as YamakanClient;
    await assert.rejects(
      waitForJob(() => lost, "j", { timeoutMs: 10_000 }),
      (e) => e instanceof CredentialError && e.reason === reason,
    );
  }
});

test("the browser's client imports nothing Node-only", async () => {
  for (const file of [
    "sdk/client.ts",
    "sdk/service-proof.ts",
    "sdk/progress.ts",
  ]) {
    const source = await readFile(at(file), "utf8");
    assert.doesNotMatch(source, /from "node:/, file);
    assert.doesNotMatch(source, /from "[^"]*credentials\.ts"/, file);
  }
});

// ---- Help, rendered from a catalog.

const FIXTURE: Catalog = {
  apiVersion: 1,
  service: "yamakan",
  tools: [
    {
      name: "yamakan.job.status" as never,
      scope: "job:read",
      mutation: false,
      humanOnly: false,
      destructive: false,
      requestId: "none",
      summary: "Read a render job.",
      deprecatedAliases: [],
      inputSchema: {
        type: "object",
        properties: { jobId: { type: "string", format: "uuid" } },
        required: ["jobId"],
        additionalProperties: false,
      },
    },
    {
      name: "yamakan.timeline.insert" as never,
      scope: "project:write",
      mutation: true,
      humanOnly: false,
      destructive: true,
      requestId: "replayed",
      summary: "Insert a clip.",
      deprecatedAliases: ["darzain.timeline.insert"],
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string", format: "uuid" },
          startTicks: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          title: {
            anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }],
          },
          kind: { enum: ["video", "audio"] },
          tags: { type: "array", items: { type: "string" }, maxItems: 8 },
        },
        required: ["projectId", "startTicks", "title"],
        additionalProperties: false,
      },
    },
  ],
  withheld: [{ name: "yamakan.agent.create" as never, reason: "browser-only" }],
};

test("help renders the catalog it is given, and nothing else", () => {
  assert.equal(
    renderHelp(FIXTURE, "agent", "YAMAKAN_AGENT_TOKEN_FILE"),
    [
      "Yamakan CLI, acting as an agent, with its own token (from YAMAKAN_AGENT_TOKEN_FILE).",
      "",
      usage(),
      "",
      "Operations this credential may call (2):",
      "  yamakan.job.status       Reads. Read a render job.",
      "  yamakan.timeline.insert  Changes, destructive. Insert a clip.",
      "",
      "Withheld from this credential (1):",
      "  yamakan.agent.create (browser-only)",
      "",
      'Run "npm run cli -- help <operation>" for an operation\'s input.',
    ].join("\n"),
  );
  assert.match(
    renderHelp(FIXTURE, "local-client").split("\n")[0]!,
    /as the local client, with the workspace token\.$/,
  );
  assert.equal(
    renderOperationHelp(FIXTURE.tools[1]!),
    [
      "yamakan.timeline.insert",
      "  Insert a clip.",
      "  Scope: project:write. Changes, destructive.",
      "  Request id: accepted: the same id after a lost response returns the first answer instead of acting twice.",
      "  Earlier names, still accepted: darzain.timeline.insert.",
      "  Input:",
      "    projectId   string (uuid), required",
      "    startTicks  integer 0.., required",
      "    title       string of 0..500 characters or null, required",
      '    kind        one of "video", "audio"',
      "    tags        array of string (0..8 items)",
      "  Example (a POSIX shell or PowerShell 7.3 and later):",
      `    npm run cli -- yamakan.timeline.insert '{"projectId":"<uuid>","startTicks":0,"title":"<text>"}'`,
    ].join("\n"),
  );
});

test("every command of the live catalog renders, and the list names each once", () => {
  const tools = registryCatalog() as unknown as Catalog["tools"];
  for (const entry of tools) assert.ok(renderOperationHelp(entry));
  const text = renderHelp(
    { apiVersion: 1, service: "yamakan", tools, withheld: [] },
    "local-client",
  );
  for (const { name } of tools) {
    const lines = text.split("\n").filter((l) => l.startsWith(`  ${name} `));
    assert.equal(lines.length, 1, name);
  }
});

// ---- The CLI against a real service.

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

// The CLI's environment: no agent variable inherited from the shell running the tests.
const clean = (extra: Record<string, string>) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(YAMAKAN|DARZAIN)_/.test(key)) delete env[key];
  return { ...env, ...extra };
};
const cli = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [at("cli/main.ts"), ...args], {
      env,
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("exit", (code) => resolve({ code, out, err }));
  });

test("the CLI acts as an agent by its token or token file, as the local client without one, explains its operations and imports media", async () => {
  const root = await temp("service");
  // Agent tokens are made by a person; here, in the store before the service starts.
  const store = new ProjectStore(root);
  await store.initialize();
  const writer = store.createAgentToken(
    new Set(["project:read", "project:write", "job:read"]) as never,
  );
  const jobsOnly = store.createAgentToken(new Set(["job:read"]) as never);
  const revoked = store.createAgentToken(new Set(["project:read"]) as never);
  store.revokeAgentToken(revoked.agentId);
  store.close();
  const files = await temp("tokens");
  const tokenFile = path.join(files, "agent.token");
  await writeFile(tokenFile, writer.token);

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = fork(at("server/main.ts"), [], {
    env: clean({ YAMAKAN_WORKSPACE: root, YAMAKAN_PORT: String(port) }),
    silent: true,
    windowsHide: true,
  });
  const stop = async () => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const done = once(server, "exit");
    server.kill();
    await done;
  };
  try {
    server.stderr?.resume();
    await new Promise<void>((resolve, reject) => {
      let seen = "";
      const timer = setTimeout(
        () => reject(new Error("startup timeout")),
        60000,
      );
      server.stdout?.on("data", (c) => {
        seen += String(c);
        if (seen.includes("Yamakan is running")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the service exited (${code}) while starting`));
      });
    });
    // A workspace with no token in it: an agent never reads the workspace's own.
    const elsewhere = await temp("no-workspace");
    const asAgent = (extra: Record<string, string>) =>
      clean({ YAMAKAN_URL: url, YAMAKAN_WORKSPACE: elsewhere, ...extra });

    // By the environment variable.
    const byEnv = asAgent({ YAMAKAN_AGENT_TOKEN: writer.token });
    const listed = await cli(byEnv, "yamakan.project.list", "{}");
    assert.equal(listed.code, 0, listed.err);
    const created = await cli(
      byEnv,
      "yamakan.project.create",
      '{"name":"By agent"}',
    );
    assert.equal(created.code, 0, created.err);
    const project = JSON.parse(created.out) as { id: string };
    // Outside the grant: the service's own refusal, exit 1.
    const outside = await cli(
      byEnv,
      "yamakan.export.video",
      JSON.stringify({ projectId: project.id, idempotencyKey: "k" }),
    );
    assert.equal(outside.code, 1);
    assert.equal(JSON.parse(outside.err).code, "SCOPE_DENIED");

    // By the token file, read again for each run: replaced, the next run is the other agent.
    const byFile = asAgent({ YAMAKAN_AGENT_TOKEN_FILE: tokenFile });
    assert.equal((await cli(byFile, "yamakan.project.list", "{}")).code, 0);
    await writeFile(tokenFile, jobsOnly.token);
    const replaced = await cli(byFile, "yamakan.project.list", "{}");
    assert.equal(replaced.code, 1);
    assert.equal(JSON.parse(replaced.err).code, "SCOPE_DENIED");
    await writeFile(tokenFile, writer.token);

    // A revoked token is refused by the service: the structured error, exit 1.
    const gone = await cli(
      asAgent({ YAMAKAN_AGENT_TOKEN: revoked.token }),
      "yamakan.project.list",
      "{}",
    );
    assert.equal(gone.code, 1);
    assert.equal(JSON.parse(gone.err).code, "UNAUTHENTICATED");

    // Help: the agent's own catalog, each operation once, the credential said first.
    const agentCatalog = await new YamakanClient({
      baseUrl: url,
      token: writer.token,
    }).catalog();
    const help = await cli(byFile, "help");
    assert.equal(help.code, 0, help.err);
    assert.match(
      help.out.split("\n")[0]!,
      /acting as an agent, with its own token \(from YAMAKAN_AGENT_TOKEN_FILE\)/,
    );
    for (const { name } of agentCatalog.tools)
      assert.equal(
        help.out.split("\n").filter((l) => l.startsWith(`  ${name} `)).length,
        1,
        name,
      );
    for (const flag of ["--help", "-h"])
      assert.equal((await cli(byFile, flag)).out, help.out);
    const status = await cli(byFile, "help", "yamakan.job.status");
    assert.equal(status.code, 0);
    assert.match(status.out, /Scope: job:read\. Reads\./);
    assert.match(status.out, /jobId +string \(uuid\), required/);
    const withheld = await cli(byFile, "help", "yamakan.export.video");
    assert.equal(withheld.code, 1);
    assert.match(withheld.err, /withheld from this credential \(scope\)/);
    assert.equal((await cli(byFile, "help", "yamakan.nothing")).code, 1);

    // Import: the CLI reads the file; the service receives its bytes and a name.
    const clip = path.join(files, "clip.mp4");
    execFileSync(
      mediaTools().ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=30:duration=2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        clip,
      ],
      { windowsHide: true },
    );
    const imported = await cli(
      byFile,
      "import",
      project.id,
      clip,
      "Opening.mp4",
    );
    assert.equal(imported.code, 0, imported.err);
    const answer = JSON.parse(imported.out);
    assert.equal(answer.asset.name, "Opening.mp4");
    assert.equal(answer.project.assets.length, 1);
    assert.doesNotMatch(imported.out, /clip\.mp4|yamakan-cli-tokens/);

    // Neither variable: the local client, as before; tools prints the catalog unchanged.
    const local = clean({ YAMAKAN_URL: url, YAMAKAN_WORKSPACE: root });
    const tools = await cli(local, "tools");
    assert.equal(tools.code, 0, tools.err);
    const workspaceToken = (
      await readFile(path.join(root, "token"), "utf8")
    ).trim();
    const localCatalog = await new YamakanClient({
      baseUrl: url,
      token: workspaceToken,
    }).catalog();
    assert.equal(tools.out, `${JSON.stringify(localCatalog, null, 2)}\n`);
    assert.match(
      (await cli(local, "help")).out.split("\n")[0]!,
      /as the local client, with the workspace token\.$/,
    );

    // With the service stopped, help still gives the verbs, says why the list is missing, exit 1.
    await stop();
    const offline = await cli(local, "help");
    assert.equal(offline.code, 1);
    assert.ok(offline.out.startsWith("Usage:"), offline.out);
    assert.match(offline.err, /needs the running Yamakan service/);
  } finally {
    await stop();
  }
});

test("an empty, blank, missing or unreadable agent credential ends every verb with exit 2 before anything is sent, even beside a readable workspace token", async () => {
  // A stand-in for the service that counts every request it is sent.
  let requests = 0;
  const counter = httpServer((_req, res) => {
    requests++;
    res.end("{}");
  });
  await new Promise<void>((r) => counter.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(counter.address() as AddressInfo).port}`;
  const workspace = await temp("readable-workspace");
  await writeFile(path.join(workspace, "token"), "the-stronger-credential");
  const empty = path.join(workspace, "empty.token");
  await writeFile(empty, "  \n");
  try {
    const refusals: Record<string, string>[] = [
      { YAMAKAN_AGENT_TOKEN: "" },
      { YAMAKAN_AGENT_TOKEN: "   " },
      { YAMAKAN_AGENT_TOKEN_FILE: "" },
      { YAMAKAN_AGENT_TOKEN_FILE: "   " },
      { YAMAKAN_AGENT_TOKEN_FILE: path.join(workspace, "absent.token") },
      { YAMAKAN_AGENT_TOKEN_FILE: empty },
    ];
    const id = "8b4a6b55-1f1e-4b9e-9a51-3c6a4f8d2e10";
    const verbs = [
      ["yamakan.project.list", "{}"],
      ["help"],
      ["import", id, empty],
      ["wait", id, "5"],
    ];
    for (const extra of refusals)
      for (const verb of verbs) {
        const run = await cli(
          clean({ YAMAKAN_URL: url, YAMAKAN_WORKSPACE: workspace, ...extra }),
          ...verb,
        );
        const what = `${JSON.stringify(extra)} ${verb[0]}`;
        assert.equal(run.code, 2, what);
        assert.equal(run.out, "", what);
        assert.equal(run.err.trim().split("\n").length, 1, run.err);
        assert.doesNotMatch(run.err, /stronger|absent\.token|empty\.token/);
      }
    // No agent variable and no workspace token: the service has not run here. Help still gives
    // the verbs, on stdout, and exit 1.
    const fresh = await temp("never-run");
    const help = await cli(
      clean({ YAMAKAN_URL: url, YAMAKAN_WORKSPACE: fresh }),
      "help",
    );
    assert.equal(help.code, 1);
    assert.ok(help.out.startsWith("Usage:"), help.out);
    assert.match(help.err, /needs the running Yamakan service/);
    assert.equal(requests, 0, "nothing was sent");
  } finally {
    counter.close();
  }
});
