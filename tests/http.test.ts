import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fork, execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, access, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { mediaTools } from "../core/process/workers.ts";
import { ProjectStore } from "../core/store.ts";
import { YamakanClient } from "../sdk/client.ts";
import {
  describeAccess,
  readableByOtherAccounts,
} from "../core/process/access.ts";
import { writeLaunchLink } from "../core/launch.ts";
// A free loopback port for a child server (tests run concurrently, so no
// two may share a fixed one).
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

// Every test folder is removed when the file's tests finish; each test
// waits for its server to exit first.
const bases: string[] = [];
after(() =>
  Promise.all(bases.map((b) => rm(b, { recursive: true, force: true }))),
);

test("loopback API rejects unauthenticated and cross-site access; restart preserves edits", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-http-"));
  bases.push(root);
  const port = 24318;
  const origin = `http://127.0.0.1:${port}`;
  const script = fileURLToPath(new URL("../server/main.ts", import.meta.url));
  let child: ReturnType<typeof fork> | undefined;
  async function start() {
    child = fork(script, [], {
      env: {
        ...process.env,
        YAMAKAN_WORKSPACE: root,
        YAMAKAN_PORT: String(port),
      },
      silent: true,
      windowsHide: true,
    });
    let errors = "";
    child.stderr?.on("data", (chunk) => (errors += String(chunk)));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Server startup timeout: ${errors}`)),
        10000,
      );
      child!.stdout?.on("data", (chunk) => {
        if (String(chunk).includes("Yamakan is running")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child!.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited ${code}: ${errors}`));
      });
    });
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const done = once(child, "exit");
    child.send("shutdown");
    await done;
  }
  try {
    await start();
    await writeLaunchLink(root, origin);
    assert.equal((await fetch(`${origin}/api/v1/tools`)).status, 401);
    const token = await readFile(path.join(root, "token"), "utf8");
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    assert.equal(
      (
        await fetch(`${origin}/api/v1/tools`, {
          headers: { ...headers, Origin: "https://evil.invalid" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${origin}/api/v1/tools`, {
          headers: { ...headers, "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
      403,
    );
    // The document staging route authenticates, then refuses an upload
    // without its headers before reserving or reading anything.
    const stageUrl = `${origin}/api/v1/projects/${crypto.randomUUID()}/documents/stage`;
    assert.equal(
      (await fetch(stageUrl, { method: "POST", body: "{}" })).status,
      401,
    );
    const staged = await fetch(stageUrl, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(
      ((await staged.json()) as { error: { code: string } }).error.code,
      "VALIDATION",
    );
    // Its refusal names the caller's request, as /call does; a malformed id
    // is not echoed back.
    const stageRefusal = async (id: string) =>
      (await (
        await fetch(stageUrl, {
          method: "POST",
          headers: { ...headers, "X-Request-Id": id },
          body: "{}",
        })
      ).json()) as { requestId: string };
    assert.equal(
      (await stageRefusal("stage-named.1")).requestId,
      "stage-named.1",
    );
    assert.notEqual((await stageRefusal("bad id!")).requestId, "bad id!");
    const call = async (name: string, args: unknown) =>
      fetch(`${origin}/api/v1/call`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name, arguments: args }),
      });
    assert.equal(
      (await call("darzain.project.open", { projectId: "../../outside" }))
        .status,
      400,
    );
    const unknown = await call("__proto__", {});
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).error.code, "VALIDATION");

    // Browser session and local-client credentials are separate authentication
    // paths. Opening the page grants nothing: the session comes only from the
    // launch secret, exchanged by the Yamakan page itself.
    const page = await fetch(`${origin}/`);
    // (200 with a built interface, 404 without; never a cookie either way)
    assert.equal(
      page.headers.get("set-cookie"),
      null,
      "no cookie for a page load",
    );
    const launchUrl = (await readFile(path.join(root, "launch"), "utf8"))
      .split("\n")[0]
      .trim();
    const launch = /#launch=([a-f0-9]{64})$/.exec(launchUrl)?.[1];
    assert.ok(launch, "the launch file holds the launch link");
    assert.ok(launchUrl.startsWith(`${origin}/#launch=`));
    const session = (secret: string, extra: Record<string, string> = {}) =>
      fetch(`${origin}/api/v1/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          ...extra,
        },
        body: JSON.stringify({ launch: secret }),
      });
    assert.equal((await session("0".repeat(64))).status, 401);
    assert.equal(
      (await session(token.trim())).status,
      401,
      "the client token is not a launch secret",
    );
    // Another loopback port (or any other origin) cannot exchange it.
    assert.equal(
      (await session(launch!, { Origin: "http://127.0.0.1:1" })).status,
      403,
    );
    const noOrigin = await fetch(`${origin}/api/v1/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ launch }),
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.headers.get("set-cookie"), null);
    const launchPath = path.join(root, "launch");
    const tokenPath = path.join(root, "token");
    if (process.platform === "win32") {
      for (const file of [root, tokenPath, launchPath])
        assert.equal(await readableByOtherAccounts(file), false, file);
    } else {
      assert.equal((await stat(tokenPath)).mode & 0o777, 0o600, tokenPath);
      assert.equal((await stat(launchPath)).mode & 0o777, 0o600, launchPath);
    }
    const granted = await session(launch!);
    assert.equal(granted.status, 200);
    // No cookie: browsers would send it to every port of 127.0.0.1.
    assert.equal(granted.headers.get("set-cookie"), null);
    const { session: sessionKey, media } = await granted.json();
    assert.match(sessionKey, /^[a-f0-9]{64}$/);
    assert.match(media, /^[a-f0-9]{64}$/);
    for (const other of [token.trim(), launch])
      for (const key of [sessionKey, media]) assert.notEqual(key, other);
    assert.notEqual(sessionKey, media);
    // Single-use exchange removes the launch file; the token and database stay
    // private to this account.
    await assert.rejects(() => stat(launchPath), { code: "ENOENT" });
    const secrets = ["token", "workspace.sqlite"].map((name) =>
      path.join(root, name),
    );
    if (process.platform === "win32") {
      const acl = await describeAccess(root);
      assert.equal(acl.protected, true);
      assert.deepEqual(
        acl.aces
          .map((a) => a.sid)
          .filter((sid) => !sid.startsWith("S-1-5-21-"))
          .sort(),
        ["S-1-5-18", "S-1-5-32-544"],
      );
      assert.equal(acl.aces.length, 3);
      assert.ok(acl.owner.startsWith("S-1-5-21-"), "owned by this user");
      for (const file of [root, ...secrets])
        assert.equal(await readableByOtherAccounts(file), false, file);
    } else {
      assert.equal((await stat(root)).mode & 0o777, 0o700);
      assert.equal((await stat(tokenPath)).mode & 0o777, 0o600, tokenPath);
    }
    const envelope = JSON.stringify({
      apiVersion: 1,
      operation: "yamakan.project.list",
      requestId: "auth-check-1",
      parameters: {},
    });
    const viaSession = (extra: Record<string, string>) =>
      fetch(`${origin}/api/v1/call`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Yamakan-Session": sessionKey,
          ...extra,
        },
        body: envelope,
      });
    assert.equal(
      (await viaSession({})).status,
      401,
      "a session state change requires the page's exact Origin",
    );
    const fromPage = await viaSession({ Origin: origin });
    assert.equal(fromPage.status, 200);
    assert.equal((await fromPage.json()).requestId, "auth-check-1");
    assert.equal(
      (await viaSession({ "Sec-Fetch-Site": "same-origin" })).status,
      401,
    );
    const crossCredential = async (h: Record<string, string>) =>
      (await fetch(`${origin}/api/v1/tools`, { headers: h })).status;
    assert.equal(
      await crossCredential({ "X-Yamakan-Session": sessionKey }),
      200,
    );
    assert.equal(
      await crossCredential({
        "X-Yamakan-Session": sessionKey,
        "Sec-Fetch-Site": "same-site",
      }),
      401,
      "another loopback port is same-site but not same-origin",
    );
    // A cookie is no credential at all now.
    assert.equal(
      await crossCredential({ Cookie: `yamakan=${sessionKey}` }),
      401,
    );
    // The media key opens media reads only, from the page itself.
    const mediaRead = async (key: string, pathname: string, extra = {}) =>
      (await fetch(`${origin}${pathname}?media=${key}`, { headers: extra }))
        .status;
    const assetPath = `/api/v1/projects/${crypto.randomUUID()}/assets/${crypto.randomUUID()}`;
    assert.notEqual(
      await mediaRead(media, assetPath),
      401,
      "media key reads media",
    );
    // Waveform peak tiles are media reads of the same asset (YU-016).
    assert.notEqual(
      await mediaRead(media, `${assetPath}/peaks`),
      401,
      "media key reads waveform peaks",
    );
    assert.equal(
      await mediaRead(media, `${assetPath}/peaks/more`),
      401,
      "only the peaks route itself",
    );
    assert.equal(await mediaRead("0".repeat(64), `${assetPath}/peaks`), 401);
    // Edit proxies and thumbnails are media reads too (YU-017).
    for (const route of ["proxy", "thumbnail"]) {
      assert.notEqual(
        await mediaRead(media, `${assetPath}/${route}`),
        401,
        `media key reads ${route}`,
      );
      assert.equal(
        await mediaRead("0".repeat(64), `${assetPath}/${route}`),
        401,
      );
      assert.equal(await mediaRead(media, `${assetPath}/${route}/more`), 401);
    }
    assert.equal(await mediaRead("0".repeat(64), assetPath), 401);
    assert.equal(
      await mediaRead(sessionKey, assetPath),
      401,
      "the session is not a media key",
    );
    assert.equal(
      await mediaRead(media, assetPath, { "Sec-Fetch-Site": "same-site" }),
      401,
    );
    assert.equal(
      await mediaRead(media, "/api/v1/tools"),
      401,
      "media key reads only media",
    );
    const badOrigin = await fetch(`${origin}/api/v1/tools`, {
      headers: { ...headers, Origin: "http://127.0.0.1:1" },
    });
    assert.equal((await badOrigin.json()).error.code, "FORBIDDEN_ORIGIN");
    // DNS rebinding: a request naming any other host is refused, even with
    // a valid credential; only the exact 127.0.0.1:<port> is served.
    const withHost = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: "/api/v1/tools",
            headers: { Host: host, Authorization: headers.Authorization },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
    assert.equal(await withHost(`evil.test:${port}`), 403);
    assert.equal(await withHost(`localhost:${port}`), 403);
    assert.equal(await withHost(`127.0.0.1:${port}`), 200);
    const malformedName = await fetch(
      `${origin}/api/v1/projects/${crypto.randomUUID()}/assets`,
      {
        method: "POST",
        headers: {
          Authorization: headers.Authorization,
          "X-Asset-Name": "%E0%A4%A",
        },
        body: "x",
      },
    );
    assert.equal(malformedName.status, 400);
    assert.equal((await malformedName.json()).error.code, "VALIDATION");
    assert.equal(
      await crossCredential({ "X-Yamakan-Session": token.trim() }),
      401,
    );
    assert.equal(
      await crossCredential({ Authorization: `Bearer ${sessionKey}` }),
      401,
    );
    assert.equal(
      await crossCredential({ Authorization: `Basic ${token}` }),
      401,
    );
    const catalog = await (
      await fetch(`${origin}/api/v1/tools`, { headers })
    ).json();
    // The local CLI authenticates with the owner-only token file.
    const listed = JSON.parse(
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL("../cli/main.ts", import.meta.url)),
          "yamakan.project.list",
          "{}",
        ],
        {
          env: { ...process.env, YAMAKAN_URL: origin, YAMAKAN_WORKSPACE: root },
          windowsHide: true,
        },
      ).toString(),
    );
    assert.ok(Array.isArray(listed));
    // The CLI can name a request, replay it after a lost response, and report
    // a refusal with what a caller needs to act on it.
    const cli = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../cli/main.ts", import.meta.url)), ...args],
        {
          env: { ...process.env, YAMAKAN_URL: origin, YAMAKAN_WORKSPACE: root },
          windowsHide: true,
          encoding: "utf8",
        },
      );
    const input = JSON.stringify({ name: "From the CLI" });
    const made = JSON.parse(
      cli("yamakan.project.create", input, "cli-replay.1").stdout,
    );
    const replayed = JSON.parse(
      cli("yamakan.project.create", input, "cli-replay.1").stdout,
    );
    assert.equal(replayed.id, made.id);
    // An option typed in that place does not become an id and replay.
    const option = cli("yamakan.project.create", input, "--verbose");
    assert.notEqual(option.status, 0);
    assert.match(option.stderr, /cannot start with '-'/);
    // A mutation with no receipt refuses an id rather than ignoring it.
    const unreplayable = cli(
      "yamakan.job.cancel",
      JSON.stringify({ jobId: made.id }),
      "cli-cancel.1",
    );
    assert.equal(unreplayable.status, 1);
    assert.match(unreplayable.stderr, /cannot replay a request ID/);
    for (const args of [
      ["yamakan.project.create", input, "-v"],
      ["stage-document", "p", "studio", "1", "unread-file", "-v"],
    ]) {
      const short = cli(...args);
      assert.notEqual(short.status, 0);
      assert.match(short.stderr, /cannot start with '-'/);
    }
    const refusedByCli = cli(
      "yamakan.project.create",
      JSON.stringify({ name: "From the CLI", shell: "whoami" }),
      "cli-refused.1",
    );
    assert.equal(refusedByCli.status, 1);
    assert.deepEqual(
      (({ code, retryable, requestId }) => ({ code, retryable, requestId }))(
        JSON.parse(refusedByCli.stderr),
      ),
      { code: "VALIDATION", retryable: false, requestId: "cli-refused.1" },
    );
    assert.equal(catalog.service, "yamakan");
    assert.match(catalog.resourcePolicy.hash, /^[a-f0-9]{64}$/);
    assert.ok(
      catalog.tools.every(
        (t: { name: string; scope: string }) =>
          t.name.startsWith("yamakan.") && t.scope,
      ),
    );

    const created = await (
      await call("darzain.project.create", { name: "Restart evidence" })
    ).json();
    created.result.name = "Saved before shutdown";
    const saved = await (
      await call("darzain.project.save", {
        project: created.result,
        expectedRevision: 0,
      })
    ).json();
    assert.equal(saved.result.revision, 1);
    const stale = await call("yamakan.project.save", {
      project: created.result,
      expectedRevision: 0,
    });
    assert.equal(stale.status, 409);
    assert.deepEqual((await stale.json()).error, {
      code: "REVISION_CONFLICT",
      message: "Revision conflict; reopen before saving.",
      retryable: false,
    });
    const mediaProject = await (
      await call("darzain.project.create", { name: "Range fixture" })
    ).json();
    const wav = path.join(root, "range.wav");
    execFileSync(
      process.env.YAMAKAN_FFMPEG || process.env.DARZAIN_FFMPEG || "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-threads",
        "1",
        wav,
      ],
      { windowsHide: true },
    );
    const wavBytes = await readFile(wav);
    const uploaded = await (
      await fetch(
        `${origin}/api/v1/projects/${mediaProject.result.id}/assets`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Asset-Name": "range.wav",
          },
          body: wavBytes,
        },
      )
    ).json();
    assert.ok(uploaded.asset);
    const assetUrl = `${origin}/api/v1/projects/${mediaProject.result.id}/assets/${uploaded.asset.id}`;
    const part = await fetch(assetUrl, {
      headers: { Authorization: `Bearer ${token}`, Range: "bytes=0-15" },
    });
    assert.equal(part.status, 206);
    assert.equal(
      part.headers.get("content-range"),
      `bytes 0-15/${wavBytes.length}`,
    );
    assert.deepEqual(
      Buffer.from(await part.arrayBuffer()),
      wavBytes.subarray(0, 16),
    );
    const suffix = await fetch(assetUrl, {
      headers: { Authorization: `Bearer ${token}`, Range: "bytes=-16" },
    });
    assert.equal(suffix.status, 206);
    assert.deepEqual(
      Buffer.from(await suffix.arrayBuffer()),
      wavBytes.subarray(-16),
    );
    assert.equal(
      (
        await fetch(assetUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
            Range: `bytes=${wavBytes.length}-`,
          },
        })
      ).status,
      416,
    );
    assert.equal(
      (
        await fetch(assetUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
            Range: "bytes=0-15,20-30",
          },
        })
      ).status,
      416,
    );
    // A second service on the same workspace is refused while the first lives.
    const rival = fork(script, [], {
      env: {
        ...process.env,
        YAMAKAN_WORKSPACE: root,
        YAMAKAN_PORT: String(port + 1),
      },
      silent: true,
      windowsHide: true,
    });
    let rivalErrors = "";
    rival.stderr?.on("data", (chunk) => (rivalErrors += String(chunk)));
    const [rivalCode] = await once(rival, "exit");
    assert.notEqual(rivalCode, 0);
    assert.match(rivalErrors, /already owns this workspace/);
    // A hard kill leaves no lock that needs manual deletion before restart.
    const killed = once(child!, "exit");
    child!.kill("SIGKILL");
    await killed;
    await access(path.join(root, "service.lock"));
    await start();
    assert.equal(
      (await fetch(`${origin}/api/v1/tools`, { headers })).status,
      401,
      "Session credentials rotate on restart",
    );
    const nextToken = await readFile(path.join(root, "token"), "utf8");
    const reopened = await fetch(`${origin}/api/v1/call`, {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${nextToken}` },
      body: JSON.stringify({
        name: "darzain.project.open",
        arguments: { projectId: created.result.id },
      }),
    });
    assert.deepEqual((await reopened.json()).result, saved.result);
  } finally {
    await stop();
  }
});

test("a VFR upload returns 202 with a conversion job; the converted asset joins the project", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-http-vfr-"));
  bases.push(root);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const script = fileURLToPath(new URL("../server/main.ts", import.meta.url));
  const child = fork(script, [], {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: root,
      YAMAKAN_PORT: String(port),
    },
    silent: true,
    windowsHide: true,
  });
  try {
    let errors = "";
    child.stderr?.on("data", (chunk) => (errors += String(chunk)));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Server startup timeout: ${errors}`)),
        10000,
      );
      child.stdout?.on("data", (chunk) => {
        if (String(chunk).includes("Yamakan is running")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const token = await readFile(path.join(root, "token"), "utf8");
    const call = async (name: string, args: unknown) =>
      (
        await (
          await fetch(`${origin}/api/v1/call`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name, arguments: args }),
          })
        ).json()
      ).result;
    const project = await call("yamakan.project.create", { name: "VFR" });
    const vfr = path.join(root, "vfr.mp4");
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
        "testsrc=size=320x240:rate=30:duration=2",
        "-vf",
        "select='not(mod(n\\,3))+eq(n\\,1)'",
        "-fps_mode",
        "vfr",
        "-pix_fmt",
        "yuv420p",
        vfr,
      ],
      { windowsHide: true },
    );
    const bytes = await readFile(vfr);
    const upload = await fetch(
      `${origin}/api/v1/projects/${project.id}/assets`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Asset-Name": "vfr.mp4",
          "Content-Length": String(bytes.length),
        },
        body: bytes,
      },
    );
    assert.equal(upload.status, 202);
    const accepted = await upload.json();
    assert.equal(accepted.asset, null);
    assert.equal(accepted.project.assets.length, 0);
    let job = accepted.job;
    for (
      let t = 0;
      t < 60000 && ["QUEUED", "RUNNING"].includes(job.state);
      t += 100
    ) {
      await new Promise((r) => setTimeout(r, 100));
      job = await call("yamakan.job.status", { jobId: job.id });
    }
    assert.equal(job.state, "COMPLETED", job.error ?? "");
    const opened = await call("yamakan.project.open", {
      projectId: project.id,
    });
    assert.equal(opened.assets.length, 1);
    assert.equal(job.artifact, `asset:${opened.assets[0].id}`);
    // A conversion job has no downloadable file.
    const artifact = await fetch(`${origin}/api/v1/jobs/${job.id}/artifact`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(artifact.status, 404);
  } finally {
    if (child.exitCode === null) {
      const done = once(child, "exit");
      child.send("shutdown");
      await done;
    }
  }
});

test("the preview route serves plan-compiled frames and segments to authenticated clients only", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-http-preview-"));
  bases.push(root);
  const port = 24321;
  const origin = `http://127.0.0.1:${port}`;
  const script = fileURLToPath(new URL("../server/main.ts", import.meta.url));
  const child = fork(script, [], {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: root,
      YAMAKAN_PORT: String(port),
    },
    silent: true,
    windowsHide: true,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Server startup timeout")),
        10000,
      );
      child.stdout?.on("data", (chunk) => {
        if (String(chunk).includes("Yamakan is running")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const token = await readFile(path.join(root, "token"), "utf8");
    const auth = { Authorization: `Bearer ${token}` };
    const call = async (name: string, args: unknown) =>
      (
        await (
          await fetch(`${origin}/api/v1/call`, {
            method: "POST",
            headers: { ...auth, "Content-Type": "application/json" },
            body: JSON.stringify({ name, arguments: args }),
          })
        ).json()
      ).result;
    const created = await call("yamakan.project.create", { name: "Preview" });
    const saved = await call("yamakan.project.save", {
      project: {
        ...created,
        width: 320,
        height: 180,
        clips: [
          {
            id: crypto.randomUUID(),
            trackId: created.tracks[0].id,
            assetId: null,
            startFrame: 0,
            durationFrames: 60,
            sourceFrame: 0,
            title: "Preview",
          },
        ],
      },
      expectedRevision: created.revision,
    });
    const at = (query: string) =>
      `${origin}/api/v1/projects/${saved.id}/preview?revision=${saved.revision}&${query}`;
    assert.equal((await fetch(at("start=10"))).status, 401);
    const frame = await fetch(at("start=10"), { headers: auth });
    assert.equal(frame.status, 200);
    assert.equal(frame.headers.get("content-type"), "image/png");
    assert.match(frame.headers.get("x-plan-hash") ?? "", /^[a-f0-9]{64}$/);
    assert.equal(frame.headers.get("x-preview-cache"), "miss");
    const bytes = Buffer.from(await frame.arrayBuffer());
    assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG");
    assert.equal(
      (await fetch(at("start=10"), { headers: auth })).headers.get(
        "x-preview-cache",
      ),
      "hit",
    );
    // Past the saved timeline: its last frame, said in a header.
    const past = await fetch(at("start=600"), { headers: auth });
    assert.equal(past.status, 200);
    assert.equal(past.headers.get("x-preview-start"), "59");
    await past.arrayBuffer();
    const segment = await fetch(at("kind=segment&start=0&frames=30"), {
      headers: auth,
    });
    assert.equal(segment.status, 200);
    assert.equal(segment.headers.get("content-type"), "video/mp4");
    for (const bad of [
      "start=-1",
      "start=x",
      "kind=gif&start=1",
      "kind=segment&start=0&frames=151",
    ])
      assert.equal((await fetch(at(bad), { headers: auth })).status, 400, bad);
  } finally {
    if (child.exitCode === null) {
      const done = once(child, "exit");
      child.send("shutdown");
      await done;
    }
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test("importAsset, with an agent token, returns the asset for a constant-rate clip and the conversion job for a VFR one (MPR-503)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-http-import-"));
  bases.push(root);
  const store = new ProjectStore(root);
  await store.initialize();
  const agent = store.createAgentToken(
    new Set([
      "project:read",
      "project:write",
      "render:execute",
      "job:read",
    ]) as never,
  );
  store.close();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = fork(
    fileURLToPath(new URL("../server/main.ts", import.meta.url)),
    [],
    {
      env: {
        ...process.env,
        YAMAKAN_WORKSPACE: root,
        YAMAKAN_PORT: String(port),
      },
      silent: true,
      windowsHide: true,
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Server startup timeout")),
        30000,
      );
      child.stdout?.on("data", (chunk) => {
        if (String(chunk).includes("Yamakan is running")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const client = new YamakanClient({ baseUrl: origin, token: agent.token });
    const project = await client.call("yamakan.project.create", {
      name: "Imported",
    });
    const make = (file: string, extra: string[]) =>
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
          "testsrc=size=320x240:rate=30:duration=2",
          ...extra,
          "-pix_fmt",
          "yuv420p",
          file,
        ],
        { windowsHide: true },
      );
    const cfr = path.join(root, "cfr.mp4");
    make(cfr, ["-c:v", "libx264", "-preset", "ultrafast"]);
    const vfr = path.join(root, "vfr.mp4");
    make(vfr, [
      "-vf",
      "select='not(mod(n\\,3))+eq(n\\,1)'",
      "-fps_mode",
      "vfr",
    ]);

    // A constant-rate clip: the asset, at once. A Uint8Array body.
    const constant = await client.importAsset(
      project.id,
      await readFile(cfr),
      "cfr.mp4",
    );
    assert.ok(constant.asset);
    assert.equal(constant.project.assets.length, 1);

    // A variable-rate clip, sent from the file: no asset yet, a conversion job.
    const { openAsBlob } = await import("node:fs");
    const variable = await client.importAsset(
      project.id,
      await openAsBlob(vfr),
      "vfr.mp4",
    );
    assert.equal(variable.asset, null);
    assert.ok("job" in variable && variable.job.id);
    let job = (
      variable as { job: { id: string; state: string; error: string | null } }
    ).job;
    for (
      let t = 0;
      t < 60000 && ["QUEUED", "RUNNING"].includes(job.state);
      t += 100
    ) {
      await new Promise((r) => setTimeout(r, 100));
      job = await client.call("yamakan.job.status", { jobId: job.id });
    }
    assert.equal(job.state, "COMPLETED", job.error ?? "");
    const opened = await client.call("yamakan.project.open", {
      projectId: project.id,
    });
    assert.equal(opened.assets.length, 2);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.send("shutdown");
      await done;
    }
  }
});
