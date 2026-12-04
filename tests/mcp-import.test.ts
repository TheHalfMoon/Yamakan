// MPR-503: the import folder an agent's media comes from (mcp/import.ts), and MCP's two media
// tools over stdio. The agent names entries, never paths, and nothing it is told holds the
// folder's path.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { mediaTools } from "../core/process/workers.ts";
import { ProjectStore } from "../core/store.ts";
import {
  IMPORT_LIMITS,
  ImportRefused,
  checkEntry,
  listEntries,
  openImportFolder,
  resolveEntry,
} from "../mcp/import.ts";

const bases: string[] = [];
after(() =>
  Promise.all(bases.map((b) => rm(b, { recursive: true, force: true }))),
);
const temp = async (name: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), `yamakan-import-${name}-`));
  bases.push(dir);
  return dir;
};
const at = (file: string) =>
  fileURLToPath(new URL(`../${file}`, import.meta.url));
const refusedAs = (code: string, folder?: string) => (e: unknown) =>
  e instanceof ImportRefused &&
  e.code === code &&
  (folder === undefined || !e.message.includes(folder));

test("an entry that is not one bare file name is refused before any file system call on it", async () => {
  // A folder that does not exist: any file system call would answer NOT_FOUND, not VALIDATION.
  const folder = { real: path.join(tmpdir(), "yamakan-no-such-folder") };
  for (const entry of [
    "..",
    ".",
    "a/b",
    "a\\b",
    "C:x",
    "",
    "x".repeat(256),
    "clip.",
    " clip.mp4",
    "clip.mp4 ",
    "NUL",
    "con.mp4",
    "a\u0001b",
    "a*b",
    42,
    null,
  ])
    await assert.rejects(
      resolveEntry(folder, entry, 1000),
      refusedAs("VALIDATION"),
      JSON.stringify(entry),
    );
  assert.equal(checkEntry("x".repeat(255)), "x".repeat(255));
});

test("links, junctions, folders, empty and oversized files are refused, and errors never hold the folder's path", async () => {
  const dir = await temp("rules");
  const outside = await temp("outside");
  await writeFile(path.join(outside, "secret.mp4"), "outside bytes");
  await writeFile(path.join(dir, "clip.mp4"), "0123456789");
  await writeFile(path.join(dir, "big.mp4"), "x".repeat(64));
  await writeFile(path.join(dir, "empty.mp4"), "");
  await mkdir(path.join(dir, "sub"));
  // A junction needs no privilege on Windows; a file link may.
  await symlink(outside, path.join(dir, "away"), "junction");
  let fileLink = false;
  try {
    await symlink(
      path.join(outside, "secret.mp4"),
      path.join(dir, "linked.mp4"),
      "file",
    );
    fileLink = true;
  } catch {}
  const folder = await openImportFolder(dir);
  const ok = await resolveEntry(folder, "clip.mp4", 32);
  assert.equal(ok.bytes, 10);
  // Another file of the same size put in its place after the checks is never read: the bytes come
  // from the handle that was checked. (If Windows refuses the rename, no swap can happen at all.)
  await writeFile(path.join(dir, "other.mp4"), "abcdefghij");
  try {
    await rename(path.join(dir, "other.mp4"), path.join(dir, "clip.mp4"));
  } catch {}
  assert.equal(await ok.handle.readFile("utf8"), "0123456789");
  await ok.handle.close();
  await rm(path.join(dir, "other.mp4"), { force: true });
  await writeFile(path.join(dir, "clip.mp4"), "0123456789");
  await assert.rejects(
    resolveEntry(folder, "big.mp4", 32),
    refusedAs("LIMIT_EXCEEDED", folder.real),
  );
  await assert.rejects(
    resolveEntry(folder, "empty.mp4", 32),
    refusedAs("VALIDATION", folder.real),
  );
  await assert.rejects(
    resolveEntry(folder, "sub", 32),
    refusedAs("VALIDATION", folder.real),
  );
  await assert.rejects(
    resolveEntry(folder, "away", 32),
    refusedAs("VALIDATION", folder.real),
  );
  if (fileLink)
    await assert.rejects(
      resolveEntry(folder, "linked.mp4", 32),
      refusedAs("VALIDATION", folder.real),
    );
  await assert.rejects(
    resolveEntry(folder, "absent.mp4", 32),
    refusedAs("NOT_FOUND", folder.real),
  );

  // The listing: regular files of an acceptable size, the rest counted.
  const listed = await listEntries(folder, 32);
  assert.deepEqual(listed.entries, [{ entry: "clip.mp4", bytes: 10 }]);
  assert.equal(listed.skipped, fileLink ? 5 : 4);
  assert.equal(listed.more, false);

  // A folder that is a file is refused at start.
  await assert.rejects(openImportFolder(path.join(dir, "clip.mp4")));
});

test("the listing reads at most 200 entries and says there are more", async () => {
  const dir = await temp("many");
  for (let i = 0; i < IMPORT_LIMITS.entries + 5; i++)
    await writeFile(path.join(dir, `f${String(i).padStart(3, "0")}.mp4`), "x");
  const listed = await listEntries(await openImportFolder(dir), 10);
  assert.equal(listed.entries.length + listed.skipped, IMPORT_LIMITS.entries);
  assert.equal(listed.more, true);
});

// ---- MCP over stdio, against a real service.

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
const clean = (extra: Record<string, string>) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(YAMAKAN|DARZAIN)_/.test(key)) delete env[key];
  return { ...env, ...extra };
};

// An MCP process and a JSON-RPC client over its stdio; everything it writes is kept.
function mcpClient(env: NodeJS.ProcessEnv) {
  const mcp = spawn(process.execPath, [at("mcp/main.ts")], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  mcp.stderr!.on("data", (c) => (stderr += String(c)));
  const responses = new Map<number, (value: any) => void>();
  createInterface({ input: mcp.stdout! }).on("line", (line) => {
    stdout += `${line}\n`;
    const message = JSON.parse(line);
    responses.get(message.id)?.(message);
  });
  let nextId = 1;
  const request = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const id = nextId++;
      responses.set(id, resolve);
      mcp.stdin!.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  const call = async (name: string, args: unknown) =>
    (await request("tools/call", { name, arguments: args })) as {
      result?: { isError?: boolean; content: { text: string }[] };
      error?: { code: number };
    };
  return {
    mcp,
    request,
    call,
    output: () => stdout + stderr,
    init: () =>
      request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "yamakan-test", version: "1" },
      }),
  };
}

test("with an import folder, an agent that may save lists it and imports an entry; without the scope or the folder it has neither tool", async () => {
  const root = await temp("service");
  const store = new ProjectStore(root);
  await store.initialize();
  const writer = store.createAgentToken(
    new Set(["project:read", "project:write", "job:read"]) as never,
  );
  const reader = store.createAgentToken(new Set(["project:read"]) as never);
  store.close();
  const tokens = await temp("tokens");
  const writerFile = path.join(tokens, "writer.token");
  const readerFile = path.join(tokens, "reader.token");
  await writeFile(writerFile, writer.token);
  await writeFile(readerFile, reader.token);

  // The folder: one clip, a junction pointing outside it, and a subfolder.
  const folder = await temp("folder");
  const outside = await temp("elsewhere");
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
      path.join(folder, "clip.mp4"),
    ],
    { windowsHide: true },
  );
  await symlink(outside, path.join(folder, "away"), "junction");
  await mkdir(path.join(folder, "sub"));

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = fork(at("server/main.ts"), [], {
    env: clean({ YAMAKAN_WORKSPACE: root, YAMAKAN_PORT: String(port) }),
    silent: true,
    windowsHide: true,
  });
  server.stderr?.resume();
  const clients: ReturnType<typeof mcpClient>[] = [];
  try {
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
    const base = { YAMAKAN_URL: url, YAMAKAN_WORKSPACE: root };
    const open = async (extra: Record<string, string>) => {
      const client = mcpClient(clean({ ...base, ...extra }));
      clients.push(client);
      await client.init();
      return client;
    };

    // The writer, with the folder.
    const w = await open({
      YAMAKAN_AGENT_TOKEN_FILE: writerFile,
      YAMAKAN_MCP_IMPORT_DIR: folder,
    });
    const names = (await w.request("tools/list")).result.tools.map(
      (t: { name: string }) => t.name,
    );
    assert.ok(names.includes("yamakan_media_importList"));
    assert.ok(names.includes("yamakan_media_import"));
    const list = await w.call("yamakan_media_importList", {});
    assert.notEqual(list.result!.isError, true);
    const listed = JSON.parse(list.result!.content[0]!.text);
    assert.deepEqual(
      listed.entries.map((e: { entry: string }) => e.entry),
      ["clip.mp4"],
    );
    assert.equal(listed.skipped, 2);

    const created = await w.call("yamakan_project_create", { name: "Media" });
    const project = JSON.parse(created.result!.content[0]!.text);
    const imported = await w.call("yamakan_media_import", {
      projectId: project.id,
      entry: "clip.mp4",
    });
    assert.notEqual(
      imported.result!.isError,
      true,
      imported.result!.content[0]!.text,
    );
    const answer = JSON.parse(imported.result!.content[0]!.text);
    assert.equal(answer.asset.name, "clip.mp4");
    assert.equal(answer.project.assets.length, 1);

    // Refused as invalid input: a request id, a path or file property, an entry that is a path.
    for (const args of [
      { projectId: project.id, entry: "clip.mp4", requestId: "r1" },
      { projectId: project.id, entry: "clip.mp4", path: folder },
      { projectId: project.id, entry: "clip.mp4", file: "clip.mp4" },
      { projectId: project.id, entry: "..\\clip.mp4" },
      { projectId: project.id, entry: "away" },
      { projectId: project.id, entry: "sub" },
    ]) {
      const refused = await w.call("yamakan_media_import", args);
      assert.equal(refused.result!.isError, true, JSON.stringify(args));
      assert.equal(
        JSON.parse(refused.result!.content[0]!.text).code,
        "VALIDATION",
        JSON.stringify(args),
      );
    }

    // A reader, with the folder: neither tool listed; a direct import is refused by the upload
    // route itself, and the listing is refused too.
    const r = await open({
      YAMAKAN_AGENT_TOKEN_FILE: readerFile,
      YAMAKAN_MCP_IMPORT_DIR: folder,
    });
    const readerNames = (await r.request("tools/list")).result.tools.map(
      (t: { name: string }) => t.name,
    );
    assert.ok(!readerNames.some((n: string) => n.startsWith("yamakan_media")));
    for (const [tool, args] of [
      ["yamakan_media_import", { projectId: project.id, entry: "clip.mp4" }],
      ["yamakan_media_importList", {}],
    ] as const) {
      const denied = await r.call(tool, args);
      assert.equal(denied.result!.isError, true);
      assert.equal(
        JSON.parse(denied.result!.content[0]!.text).code,
        "SCOPE_DENIED",
      );
    }

    // The writer without the folder: neither tool, and a call is an unknown tool.
    const plain = await open({ YAMAKAN_AGENT_TOKEN_FILE: writerFile });
    const plainNames = (await plain.request("tools/list")).result.tools.map(
      (t: { name: string }) => t.name,
    );
    assert.ok(!plainNames.some((n: string) => n.startsWith("yamakan_media")));
    const unknown = await plain.call("yamakan_media_import", {
      projectId: project.id,
      entry: "clip.mp4",
    });
    assert.equal(unknown.error?.code, -32602);

    // Nothing any of them wrote holds the folder's path, in any escaping: the folder's own random
    // name appears in every form of it.
    const unique = path.basename(folder);
    for (const client of clients)
      assert.ok(!client.output().includes(unique), client.output());
  } finally {
    for (const client of clients) client.mcp.kill();
    if (server.exitCode === null && server.signalCode === null) {
      const done = once(server, "exit");
      server.kill();
      await done;
    }
  }
});

test("an import folder that cannot be opened stops MCP with exit 2, without its path", async () => {
  const dir = await temp("missing");
  const named = path.join(dir, "not-here");
  const mcp = spawn(process.execPath, [at("mcp/main.ts")], {
    env: clean({
      YAMAKAN_AGENT_TOKEN: "agent-token",
      YAMAKAN_MCP_IMPORT_DIR: named,
      YAMAKAN_WORKSPACE: dir,
    }),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  mcp.stdout!.on("data", (c) => (output += String(c)));
  mcp.stderr!.on("data", (c) => (output += String(c)));
  const [code] = (await once(mcp, "exit")) as [number];
  assert.equal(code, 2);
  assert.match(output, /YAMAKAN_MCP_IMPORT_DIR does not name a folder/);
  assert.ok(!output.includes(named) && !output.includes("not-here"));
});
