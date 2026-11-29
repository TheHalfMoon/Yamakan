// MPR-209: the notices Yamakan carries, read into a closed index at the service's start, and the
// source offer for its AGPL-3.0 modules; the command that serves them; the files themselves.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMBINED_LICENCE,
  NOTICE_LIMITS,
  loadNotices,
  readNotice,
} from "../core/notices.ts";
import { ProjectStore } from "../core/store.ts";
import { JobSupervisor } from "../core/jobs.ts";
import { Scopes, execute } from "../core/command/registry.ts";
import { toCommandError } from "../core/command/errors.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// The notice of the AGPL modules' upstream, named from the source offer, as notices/ names it.
const agplLicence = (offer: { modules: { upstream: string }[] }) =>
  `notices/${offer.modules[0]!.upstream.split("/")[1]}-LICENSE`;
const bases: string[] = [];
after(() =>
  Promise.all(
    bases.map((b) =>
      rm(b, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
    ),
  ),
);

// A tree like the checkout's, with what each case puts in it.
async function fixture(
  change: (root: string) => Promise<void> = async () => {},
  pkg: object = {
    name: "yamakan",
    version: "1.2.3",
    license: "GPL-3.0-or-later",
  },
) {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-notices-"));
  bases.push(root);
  await mkdir(path.join(root, "notices"));
  await mkdir(path.join(root, "docs", "provenance"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify(pkg));
  await writeFile(
    path.join(root, "docs", "provenance", "imports.json"),
    JSON.stringify([
      {
        source: "a/agpl",
        sha: "1".repeat(40),
        imported: "core/x.ts",
        license: "AGPL-3.0",
      },
      {
        source: "b/mit",
        sha: "2".repeat(40),
        imported: "core/y.ts",
        license: "MIT",
      },
    ]),
  );
  await writeFile(path.join(root, "NOTICE"), "Notice — §13\n");
  await writeFile(path.join(root, "LICENSE"), "GPL text\n");
  await writeFile(path.join(root, "notices", "One-LICENSE"), "one\n");
  await change(root);
  return root;
}

test("the checkout's notices: every file, in UTF-8, by its own hash, and the AGPL modules", async () => {
  const index = await loadNotices(ROOT);
  const names = (await readdir(path.join(ROOT, "notices"))).sort();
  assert.deepEqual(
    index.documents.map((d) => d.id),
    ["NOTICE", "LICENSE", ...names.map((n) => `notices/${n}`)],
  );
  for (const d of index.documents) {
    const bytes = await readFile(path.join(ROOT, d.id));
    assert.equal(
      d.sha256,
      createHash("sha256").update(bytes).digest("hex"),
      d.id,
    );
    assert.equal(d.bytes, bytes.length);
    const text = readNotice(index, d.id)!.text;
    assert.ok(
      !text.includes("\uFFFD"),
      `${d.id} holds a replacement character`,
    );
  }
  // NOTICE's own words are kept, now in UTF-8.
  const notice = readNotice(index, "NOTICE")!.text;
  assert.ok(notice.includes(" \u2014 see notices/"), "a dash, as it was meant");
  assert.match(notice, /GPL-3\.0 §13/);
  const imports = JSON.parse(
    await readFile(
      path.join(ROOT, "docs", "provenance", "imports.json"),
      "utf8",
    ),
  ) as { source: string; sha: string; imported: string; license?: string }[];
  assert.deepEqual(
    index.sourceOffer.modules,
    imports
      .filter((i) => i.license?.startsWith("AGPL"))
      .map((i) => ({
        path: i.imported,
        upstream: i.source,
        commit: i.sha,
        licence: i.license,
      })),
  );
  assert.ok(index.sourceOffer.modules.length >= 4);
  assert.ok(
    index.sourceOffer.modules.every(
      (m) =>
        m.upstream === index.sourceOffer.modules[0]!.upstream &&
        m.commit === "9327439db69021ab4b0e2776729bf3b58fdb5a87",
    ),
  );
  assert.equal(index.sourceOffer.combinedLicence, COMBINED_LICENCE);
  // One upstream at one commit, whose licence is carried.
  assert.ok(readNotice(index, agplLicence(index.sourceOffer)));
});

test("an index of a tree: the documents, the product and the source offer", async () => {
  const index = await loadNotices(await fixture());
  assert.deepEqual(index.product, {
    name: "yamakan",
    version: "1.2.3",
    licence: "GPL-3.0-or-later",
  });
  assert.deepEqual(
    index.documents.map((d) => [d.id, d.title, d.bytes]),
    [
      ["NOTICE", "NOTICE", Buffer.byteLength("Notice — §13\n")],
      ["LICENSE", "LICENSE", 9],
      ["notices/One-LICENSE", "One-LICENSE", 4],
    ],
  );
  assert.deepEqual(index.sourceOffer.modules, [
    {
      path: "core/x.ts",
      upstream: "a/agpl",
      commit: "1".repeat(40),
      licence: "AGPL-3.0",
    },
  ]);
  assert.equal(readNotice(index, "NOTICE")!.text, "Notice — §13\n");
});

test("no repository is no source location, and a plain https one is named", async () => {
  const unset = await loadNotices(await fixture());
  assert.deepEqual(unset.sourceOffer.yamakanSource, { kind: "unset" });
  for (const [repository, url] of [
    ["https://github.com/owner/name", "https://github.com/owner/name"],
    [
      { type: "git", url: "git+https://github.com/owner/name.git" },
      "https://github.com/owner/name",
    ],
  ] as const) {
    const named = await loadNotices(
      await fixture(undefined, {
        name: "y",
        version: "1",
        license: "x",
        repository,
      }),
    );
    assert.deepEqual(named.sourceOffer.yamakanSource, { kind: "url", url });
  }
  // Nothing that is not a plain https address is invented into one.
  for (const repository of [
    "github:owner/name",
    "http://example.com/a",
    "https://example.com/a?b",
    "javascript:alert(1)",
    { url: 7 },
  ]) {
    const odd = await loadNotices(
      await fixture(undefined, {
        name: "y",
        version: "1",
        license: "x",
        repository,
      }),
    );
    assert.deepEqual(
      odd.sourceOffer.yamakanSource,
      { kind: "unset" },
      JSON.stringify(repository),
    );
  }
});

test("a folder or a link under notices is neither listed nor served", async () => {
  const root = await fixture(async (r) => {
    await mkdir(path.join(r, "notices", "deeper"));
    await writeFile(path.join(r, "notices", "deeper", "Hidden"), "no\n");
    try {
      await symlink(path.join(r, "LICENSE"), path.join(r, "notices", "Linked"));
    } catch {
      // A host that lets no one make a link has none to leave out.
    }
  });
  const index = await loadNotices(root);
  assert.deepEqual(
    index.documents.map((d) => d.id),
    ["NOTICE", "LICENSE", "notices/One-LICENSE"],
  );
  for (const id of [
    "notices/deeper",
    "notices/deeper/Hidden",
    "notices/Linked",
  ])
    assert.equal(readNotice(index, id), null, id);
});

test("a NOTICE or LICENSE that is no plain file, or a notices that is no plain folder, stops the index", async () => {
  await assert.rejects(
    loadNotices(
      await fixture(async (r) => {
        await rm(path.join(r, "LICENSE"));
        await mkdir(path.join(r, "LICENSE"));
      }),
    ),
    /LICENSE is not a plain file/,
  );
  await assert.rejects(
    loadNotices(
      await fixture(async (r) => {
        await rm(path.join(r, "notices"), { recursive: true });
        await writeFile(path.join(r, "notices"), "not a folder\n");
      }),
    ),
    /notices is not a plain folder/,
  );
});

test("a notice over the bound, or not UTF-8, stops the index and is named", async () => {
  await assert.rejects(
    loadNotices(
      await fixture((r) =>
        writeFile(
          path.join(r, "notices", "Big"),
          "x".repeat(NOTICE_LIMITS.bytes + 1),
        ),
      ),
    ),
    /notices[\\/]Big is 262145 bytes/,
  );
  await assert.rejects(
    loadNotices(
      await fixture((r) =>
        writeFile(
          path.join(r, "notices", "Latin1"),
          Buffer.from([0x41, 0x97, 0x42]),
        ),
      ),
    ),
    /notices[\\/]Latin1 is not valid UTF-8/,
  );
  // At the bound it is listed.
  const at = await loadNotices(
    await fixture((r) =>
      writeFile(
        path.join(r, "notices", "Edge"),
        "x".repeat(NOTICE_LIMITS.bytes),
      ),
    ),
  );
  assert.ok(at.documents.some((d) => d.id === "notices/Edge"));
});

test("the command lists and reads only what the index holds, to a reader of projects", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-notices-cmd-"));
  bases.push(root);
  const store = new ProjectStore(root);
  await store.initialize();
  const queue = new JobSupervisor(store);
  t.after(async () => {
    await queue.close();
    await store.close();
  });
  const notices = await loadNotices(await fixture());
  const ask = async (
    parameters: object,
    scopes: readonly string[] = Scopes,
  ) => {
    try {
      return (
        await execute(
          {
            store,
            queue,
            principal: { id: "agent", scopes: new Set(scopes) },
            notices,
          } as never,
          "yamakan.about.notices",
          parameters,
        )
      ).result as any;
    } catch (e) {
      return toCommandError(e).code;
    }
  };
  const listed = await ask({});
  assert.deepEqual(Object.keys(listed).sort(), [
    "documents",
    "product",
    "sourceOffer",
  ]);
  assert.equal(listed.documents.length, 3);
  assert.deepEqual(await ask({ document: "LICENSE" }), {
    id: "LICENSE",
    title: "LICENSE",
    text: "GPL text\n",
  });
  for (const document of [
    "../package.json",
    "notices/../LICENSE",
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "notices\\One-LICENSE",
    "package.json",
    "docs/provenance/imports.json",
  ])
    assert.equal(await ask({ document }), "NOT_FOUND", document);
  assert.equal(await ask({ document: "" }), "VALIDATION");
  assert.equal(await ask({ document: "x".repeat(201) }), "VALIDATION");
  assert.equal(await ask({ document: "LICENSE", more: 1 }), "VALIDATION");
  assert.equal(await ask({}, []), "SCOPE_DENIED");
  // A reader of projects is enough: an agent may read notices.
  assert.equal(
    (await ask({ document: "NOTICE" }, ["project:read"])).id,
    "NOTICE",
  );
  // With none given, the checkout's own.
  const own = (
    await execute(
      {
        store,
        queue,
        principal: { id: "agent", scopes: new Set(Scopes) },
      } as never,
      "yamakan.about.notices",
      {},
    )
  ).result as any;
  assert.ok(
    own.documents.some(
      (d: { id: string }) => d.id === agplLicence(own.sourceOffer),
    ),
  );
});
