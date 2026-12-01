import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProjectStore, agentTokenExpired, shownLabel } from "../core/store.ts";
import {
  authorize,
  catalogFor,
  commands,
  execute,
  HumanOnlyScopes,
  Scopes,
  type Operation,
} from "../core/command/registry.ts";
import crypto from "node:crypto";
import type { Scope } from "../core/command/registry.ts";
import { CommandError, toCommandError } from "../core/command/errors.ts";
import { JobSupervisor } from "../core/jobs.ts";

const bases: string[] = [];
after(() =>
  Promise.all(bases.map((b) => rm(b, { recursive: true, force: true }))),
);

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "yamakan-agent-life-"));
  bases.push(root);
  const store = new ProjectStore(root);
  await store.initialize();
  const queue = new JobSupervisor(store);
  const browser = {
    store,
    queue,
    principal: {
      id: "browser-ui" as const,
      scopes: new Set(Scopes) as ReadonlySet<Scope>,
    },
  };
  return { root, store, queue, browser };
}

test("a token made to end stops working at its end, and is listed as ended", async () => {
  const { store, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", {
      label: "nightly",
      scopes: ["project:read"],
      expiresInDays: 7,
    })
  ).result as { agentId: string; token: string; expiresAt: string };
  const madeAt = Date.now();
  const end = Date.parse(made.expiresAt);
  assert.ok(Math.abs(end - (madeAt + 7 * 86_400_000)) < 60_000);
  assert.ok(store.principalForAgentToken(made.token));
  assert.ok(store.principalForAgentToken(made.token, new Date(end - 1)));
  assert.equal(store.principalForAgentToken(made.token, new Date(end)), null);
  const later = store.listAgentTokens(new Date(end + 1)).tokens[0];
  assert.equal(later.expired, true);
  assert.equal(later.active, false);
  assert.equal(later.revoked, false);
  store.close();
});

test("without an end a token works until revoked, as before", async () => {
  const { store, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", { scopes: ["project:read"] })
  ).result as { agentId: string; token: string; expiresAt: string | null };
  assert.equal(made.expiresAt, null);
  assert.ok(
    store.principalForAgentToken(made.token, new Date("2100-01-01T00:00:00Z")),
  );
  store.close();
});

test("the list names every token and what it may do, never the token itself", async () => {
  const { store, browser } = await workspace();
  const a = (
    await execute(browser, "yamakan.agent.create", {
      label: "editor bot",
      scopes: ["project:read", "project:write"],
    })
  ).result as { agentId: string; token: string };
  const b = (
    await execute(browser, "yamakan.agent.create", {
      scopes: ["project:read"],
      expiresInDays: 1,
    })
  ).result as { agentId: string; token: string };
  await execute(browser, "yamakan.agent.revoke", { agentId: a.agentId });
  const listed = (await execute(browser, "yamakan.agent.list", {})).result as {
    tokens: {
      agentId: string;
      label: string | null;
      scopes: string[] | null;
      revoked: boolean;
      active: boolean;
      expiresAt: string | null;
    }[];
  };
  const text = JSON.stringify(listed);
  for (const secret of [a.token, b.token]) {
    assert.ok(!text.includes(secret), "no token is listed");
  }
  assert.ok(!/[0-9a-f]{64}/.test(text), "nor any hash");
  const byId = new Map(listed.tokens.map((t) => [t.agentId, t]));
  assert.deepEqual(
    {
      label: byId.get(a.agentId)!.label,
      scopes: byId.get(a.agentId)!.scopes,
      revoked: byId.get(a.agentId)!.revoked,
      active: byId.get(a.agentId)!.active,
    },
    {
      label: "editor bot",
      scopes: ["project:read", "project:write"],
      revoked: true,
      active: false,
    },
  );
  assert.equal(byId.get(b.agentId)!.active, true);
  assert.ok(byId.get(b.agentId)!.expiresAt);
  store.close();
});

test("only a person lists tokens; an agent cannot, even one allowed to revoke", async () => {
  const { store, queue, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", { scopes: ["project:read"] })
  ).result as { token: string };
  const agent = store.principalForAgentToken(made.token)!;
  await assert.rejects(
    execute({ store, queue, principal: agent }, "yamakan.agent.list", {}),
    (e: unknown) => e instanceof CommandError && e.code === "SCOPE_DENIED",
  );
  await assert.rejects(
    execute(
      {
        store,
        queue,
        principal: {
          id: agent.id,
          scopes: new Set(Scopes) as ReadonlySet<Scope>,
        },
      },
      "yamakan.agent.list",
      {},
    ),
    (e: unknown) => e instanceof CommandError,
  );
  store.close();
});

test("an end time is bounded, and one that cannot be read ends the token", async () => {
  const { store, browser } = await workspace();
  for (const expiresInDays of [0, -1, 367, 1.5])
    await assert.rejects(
      execute(browser, "yamakan.agent.create", {
        scopes: ["project:read"],
        expiresInDays,
      }),
      // Refused by the command's input schema, before anything is made.
      (e: unknown) =>
        e instanceof Error && /expiresInDays|number|integer/i.test(String(e)),
    );
  assert.equal(store.listAgentTokens().tokens.length, 0);
  const now = new Date("2026-11-10T00:00:00.000Z");
  assert.equal(agentTokenExpired(null, now), false);
  assert.equal(agentTokenExpired("2026-11-10T00:00:00.001Z", now), false);
  assert.equal(agentTokenExpired("2026-11-10T00:00:00.000Z", now), true);
  assert.equal(agentTokenExpired("not a time at all here!!", now), true);
  store.close();
});

test("a token made before the upgrade keeps working and has no end", async () => {
  const { root, store, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", { scopes: ["project:read"] })
  ).result as { agentId: string; token: string };
  store.close();
  // Back to schema 16: the column did not exist, so the row has no end.
  const file = path.join(root, "workspace.sqlite");
  const db = new DatabaseSync(file);
  db.exec("ALTER TABLE agent_tokens DROP COLUMN expires_at");
  db.exec("PRAGMA user_version = 16");
  db.close();
  const upgraded = new ProjectStore(root);
  await upgraded.initialize();
  const listed = upgraded.listAgentTokens().tokens;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].expiresAt, null);
  assert.equal(listed[0].active, true);
  assert.ok(upgraded.principalForAgentToken(made.token));
  upgraded.close();
});

test("a restored token table without the end column is read as having no end", async () => {
  const { root, store, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", { scopes: ["project:read"] })
  ).result as { token: string };
  store.close();
  // Schema 17, but the table as an older build wrote it.
  const db = new DatabaseSync(path.join(root, "workspace.sqlite"));
  db.exec("ALTER TABLE agent_tokens DROP COLUMN expires_at");
  db.close();
  const reopened = new ProjectStore(root);
  await reopened.initialize();
  assert.ok(reopened.principalForAgentToken(made.token));
  assert.equal(reopened.listAgentTokens().tokens[0].expiresAt, null);
  reopened.close();
});

test("a database that already has the end column but an older version opens", async () => {
  const { root, store, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", { scopes: ["project:read"] })
  ).result as { token: string };
  store.close();
  const db = new DatabaseSync(path.join(root, "workspace.sqlite"));
  db.exec("PRAGMA user_version = 16");
  db.close();
  const reopened = new ProjectStore(root);
  await reopened.initialize();
  assert.ok(reopened.principalForAgentToken(made.token));
  reopened.close();
});

// MPR-303 part b: a token made to only propose changes.
test("a propose-only token is listed with its mode and refused every change but its proposals", async () => {
  const { store, queue, browser } = await workspace();
  try {
    const made = (
      await execute(browser, "yamakan.agent.create", {
        scopes: [...Scopes].filter(
          (s) => !(HumanOnlyScopes as readonly string[]).includes(s),
        ),
        mode: "proposeOnly",
      })
    ).result as { token: string; mode: string };
    assert.equal(made.mode, "proposeOnly");
    const listed = store.listAgentTokens().tokens;
    assert.equal(listed[0].mode, "proposeOnly");
    const principal = store.principalForAgentToken(made.token)!;
    assert.equal(principal.mode, "proposeOnly");
    const agent = { store, queue, principal };
    // Every command, whatever is added later: each mutation but the two is refused before it runs,
    // and so is every command that starts or stops work.
    for (const [name, c] of Object.entries(commands)) {
      const expectRefused =
        (c.mutation &&
          name !== "yamakan.proposal.create" &&
          name !== "yamakan.proposal.discard") ||
        c.scope === "render:execute";
      let error: unknown = null;
      try {
        authorize(principal, name as Operation);
      } catch (e) {
        error = e;
      }
      if (expectRefused) {
        assert.ok(error instanceof CommandError, name);
        assert.equal((error as CommandError).code, "SCOPE_DENIED", name);
        assert.equal(
          (error as CommandError).message,
          "This agent may only propose changes.",
          name,
        );
      } else if (error)
        assert.notEqual(
          (error as CommandError).message,
          "This agent may only propose changes.",
          name,
        );
    }
    // What it may see, it is told: the refused are withheld as propose-only.
    const seen = catalogFor(principal);
    assert.ok(seen.tools.some((t) => t.name === "yamakan.proposal.create"));
    assert.ok(!seen.tools.some((t) => t.name === "yamakan.project.applyBatch"));
    assert.equal(
      seen.withheld.find((w) => w.name === "yamakan.project.applyBatch")
        ?.reason,
      "propose-only",
    );
    // Through execute too: a project made by the person, a proposal filed by the agent.
    const project = (
      await execute(browser, "yamakan.project.create", { name: "Mode" })
    ).result as { id: string; revision: number };
    await assert.rejects(
      execute(agent, "yamakan.project.applyBatch", {
        projectId: project.id,
        expectedRevision: project.revision,
        operations: [
          {
            type: "track.add",
            trackId: crypto.randomUUID(),
            name: "T",
            kind: "video",
          },
        ],
      }),
      /may only propose changes/,
    );
  } finally {
    store.close();
  }
});

async function proposeOnlyAgent() {
  const w = await workspace();
  const made = (
    await execute(w.browser, "yamakan.agent.create", {
      scopes: [...Scopes].filter(
        (s) => !(HumanOnlyScopes as readonly string[]).includes(s),
      ),
      mode: "proposeOnly",
    })
  ).result as { token: string };
  const principal = w.store.principalForAgentToken(made.token)!;
  return {
    ...w,
    token: made.token,
    principal,
    agent: { store: w.store, queue: w.queue, principal },
  };
}

test("a propose-only agent is offered exactly what it is allowed to call", async () => {
  const { store, principal } = await proposeOnlyAgent();
  try {
    const seen = catalogFor(principal);
    const offered = new Set<string>(seen.tools.map((t) => t.name));
    for (const name of Object.keys(commands)) {
      let allowed = true;
      try {
        authorize(principal, name as Operation);
      } catch {
        allowed = false;
      }
      assert.equal(offered.has(name), allowed, name);
      if (!allowed)
        assert.ok(
          seen.withheld.some((w) => w.name === name),
          name,
        );
    }
  } finally {
    store.close();
  }
});

test("a propose-only agent reads, and files and discards its own proposal", async () => {
  const { store, browser, agent } = await proposeOnlyAgent();
  try {
    const project = (
      await execute(browser, "yamakan.project.create", { name: "Reads" })
    ).result as { id: string; revision: number };
    const opened = (
      await execute(agent, "yamakan.project.open", { projectId: project.id })
    ).result as { id: string; revision: number; tracks: unknown[] };
    assert.equal(opened.id, project.id);
    const proposalId = crypto.randomUUID();
    await execute(agent, "yamakan.proposal.create", {
      projectId: project.id,
      expectedRevision: opened.revision,
      proposalId,
      operations: [
        {
          type: "track.add",
          trackId: crypto.randomUUID(),
          name: "T",
          kind: "video",
        },
      ],
    });
    const listed = (
      await execute(agent, "yamakan.proposal.list", { projectId: project.id })
    ).result as { proposals: { proposalId: string }[] };
    assert.deepEqual(
      listed.proposals.map((p) => p.proposalId),
      [proposalId],
    );
    const filed = (
      await execute(agent, "yamakan.project.open", { projectId: project.id })
    ).result as { revision: number; tracks: unknown[] };
    assert.equal(filed.tracks.length, opened.tracks.length);
    // Applying it is the person's: the agent is refused before anything runs.
    await assert.rejects(
      execute(agent, "yamakan.proposal.apply", {
        projectId: project.id,
        expectedRevision: filed.revision,
        proposalId,
        proposalHash: "0".repeat(64),
      }),
      /may only propose changes/,
    );
    await execute(agent, "yamakan.proposal.discard", {
      projectId: project.id,
      expectedRevision: filed.revision,
      proposalId,
    });
    const after = (
      await execute(agent, "yamakan.proposal.list", { projectId: project.id })
    ).result as { proposals: unknown[] };
    assert.deepEqual(after.proposals, []);
  } finally {
    store.close();
  }
});

test("a database that already has the mode column but an older version keeps each mode", async () => {
  const { root, store, token } = await proposeOnlyAgent();
  store.close();
  const db = new DatabaseSync(path.join(root, "workspace.sqlite"));
  db.exec("PRAGMA user_version = 19");
  db.close();
  const reopened = new ProjectStore(root);
  try {
    await reopened.initialize();
    assert.equal(reopened.principalForAgentToken(token)?.mode, "proposeOnly");
    const check = new DatabaseSync(path.join(root, "workspace.sqlite"), {
      readOnly: true,
    });
    try {
      const v = check.prepare("PRAGMA user_version").get() as {
        user_version: number;
      };
      assert.equal(v.user_version, 21);
    } finally {
      check.close();
    }
  } finally {
    reopened.close();
  }
});

test("a token made before modes acts directly after the upgrade; a lost column or mode is refused", async () => {
  const { root, store, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", { scopes: ["project:read"] })
  ).result as { token: string; mode: string; agentId: string };
  assert.equal(made.mode, "direct");
  store.close();
  const file = path.join(root, "workspace.sqlite");
  const reopen = async () => {
    const s = new ProjectStore(root);
    await s.initialize();
    return s;
  };
  // A workspace from before modes (version 19, no column): the upgrade gives it the column and
  // its token "direct", and it acts as it always did.
  let db = new DatabaseSync(file);
  db.exec("ALTER TABLE agent_tokens DROP COLUMN mode");
  db.exec("PRAGMA user_version = 19");
  db.close();
  let s = await reopen();
  try {
    assert.equal(s.principalForAgentToken(made.token)?.mode, "direct");
    assert.equal(s.listAgentTokens().tokens[0].mode, "direct");
  } finally {
    s.close();
  }
  // The column lost on a current workspace: what the token could do is not known, so it is
  // refused and listed as invalid, never read as direct.
  db = new DatabaseSync(file);
  db.exec("ALTER TABLE agent_tokens DROP COLUMN mode");
  db.close();
  s = await reopen();
  try {
    assert.equal(s.principalForAgentToken(made.token), null);
    assert.equal(s.listAgentTokens().tokens[0].mode, "invalid");
    assert.equal(s.activeAgentTokenHashes().length, 0);
  } finally {
    s.close();
  }
  // Lost before the last step ran (version 20 without the column): the step puts the column back
  // with no mode, and the token is refused.
  db = new DatabaseSync(file);
  db.exec("PRAGMA user_version = 20");
  db.close();
  s = await reopen();
  try {
    assert.equal(s.principalForAgentToken(made.token), null);
    assert.equal(s.listAgentTokens().tokens[0].mode, "invalid");
  } finally {
    s.close();
  }
  // A mode a person sets again works; set back to none by hand, it is refused.
  db = new DatabaseSync(file);
  db.prepare("UPDATE agent_tokens SET mode = 'direct' WHERE agent_id = ?").run(
    made.agentId,
  );
  db.close();
  s = await reopen();
  try {
    assert.equal(s.principalForAgentToken(made.token)?.mode, "direct");
  } finally {
    s.close();
  }
  db = new DatabaseSync(file);
  db.prepare("UPDATE agent_tokens SET mode = NULL WHERE agent_id = ?").run(
    made.agentId,
  );
  db.close();
  s = await reopen();
  try {
    assert.equal(s.principalForAgentToken(made.token), null);
  } finally {
    s.close();
  }
});

// MPR-303 hardening: a mode this build does not know fails closed at every layer.
test("a mode this build does not know is refused: by the column's check, by reading, by authorize and by input", async () => {
  const { root, store, queue, browser } = await workspace();
  const made = (
    await execute(browser, "yamakan.agent.create", {
      scopes: ["project:read", "project:write"],
      label: "drifted",
    })
  ).result as { token: string; agentId: string };
  // The column's CHECK refuses any other value outright.
  const db = new DatabaseSync(path.join(root, "workspace.sqlite"));
  assert.throws(
    () =>
      db
        .prepare("UPDATE agent_tokens SET mode = 'admin' WHERE agent_id = ?")
        .run(made.agentId),
    /CHECK/,
  );
  db.close();
  // The input refuses it too.
  for (const mode of ["admin", "", "PROPOSEONLY", "direct "])
    await assert.rejects(
      execute(browser, "yamakan.agent.create", {
        scopes: ["project:read"],
        mode,
      } as never),
      // The input schema refuses it; every transport answers that as VALIDATION.
      (e: unknown) => toCommandError(e).code === "VALIDATION",
      mode,
    );
  store.close();
  // A table that lost its CHECK (restored or made by hand) holding an unknown mode: the token is
  // refused, not read as direct, and listed as invalid so a person can revoke it.
  const raw = new DatabaseSync(path.join(root, "workspace.sqlite"));
  raw.exec("ALTER TABLE agent_tokens DROP COLUMN mode");
  raw.exec("ALTER TABLE agent_tokens ADD COLUMN mode TEXT");
  for (const value of ["admin", "proposeonly", " direct", "1"]) {
    raw
      .prepare("UPDATE agent_tokens SET mode = ? WHERE agent_id = ?")
      .run(value, made.agentId);
    const reopened = new ProjectStore(root);
    await reopened.initialize();
    try {
      assert.equal(reopened.principalForAgentToken(made.token), null, value);
      const row = reopened
        .listAgentTokens()
        .tokens.find((t) => t.agentId === made.agentId)!;
      assert.equal(row.mode, "invalid", value);
      assert.equal(row.active, false, value);
    } finally {
      reopened.close();
    }
  }
  // No value at all, after the upgrade, is refused as well.
  raw
    .prepare("UPDATE agent_tokens SET mode = NULL WHERE agent_id = ?")
    .run(made.agentId);
  raw.close();
  const none = new ProjectStore(root);
  await none.initialize();
  try {
    assert.equal(none.principalForAgentToken(made.token), null);
  } finally {
    none.close();
  }
});

test("a principal carrying an unknown mode may call nothing and is offered nothing", async () => {
  const { store } = await workspace();
  try {
    const forged = {
      id: "agent:forged" as const,
      scopes: new Set(Scopes) as ReadonlySet<Scope>,
      mode: "root" as unknown as "direct",
    };
    for (const name of Object.keys(commands)) {
      let error: unknown = null;
      try {
        authorize(forged, name as Operation);
      } catch (e) {
        error = e;
      }
      assert.ok(error instanceof CommandError, name);
      assert.equal((error as CommandError).code, "SCOPE_DENIED", name);
      assert.match(
        (error as CommandError).message,
        /mode is not one this version knows/,
        name,
      );
    }
    const seen = catalogFor(forged);
    assert.equal(seen.tools.length, 0);
    assert.ok(seen.withheld.every((w) => w.reason === "invalid-mode"));
  } finally {
    store.close();
  }
});

test("a proposal names its author's token label beside its id; a person's has none", async () => {
  const { store, queue, browser } = await workspace();
  try {
    const made = (
      await execute(browser, "yamakan.agent.create", {
        scopes: ["project:read", "project:write"],
        label: "Edit assistant",
        mode: "proposeOnly",
      })
    ).result as { token: string; agentId: string };
    const agent = {
      store,
      queue,
      principal: store.principalForAgentToken(made.token)!,
    };
    const project = (
      await execute(browser, "yamakan.project.create", { name: "Labels" })
    ).result as {
      id: string;
      revision: number;
    };
    const proposalId = crypto.randomUUID();
    await execute(agent, "yamakan.proposal.create", {
      projectId: project.id,
      expectedRevision: project.revision,
      proposalId,
      operations: [
        {
          type: "track.add",
          trackId: crypto.randomUUID(),
          name: "T",
          kind: "video",
        },
      ],
    });
    const listed = (
      await execute(browser, "yamakan.proposal.list", { projectId: project.id })
    ).result as {
      proposals: { author: string; authorLabel: string | null }[];
    };
    assert.equal(listed.proposals[0].author, made.agentId);
    assert.equal(listed.proposals[0].authorLabel, "Edit assistant");
    const read = (
      await execute(browser, "yamakan.proposal.read", {
        projectId: project.id,
        proposalId,
      })
    ).result as { authorLabel: string | null };
    assert.equal(read.authorLabel, "Edit assistant");
    assert.equal(store.agentLabel("browser-ui"), null);
    assert.equal(store.agentLabel("agent:nobody"), null);
    // The token itself is never what is shown.
    assert.ok(!JSON.stringify(listed).includes(made.token));
  } finally {
    store.close();
  }
});

test("a token's label is shown as text: no controls or direction marks, joiners kept, never cut mid-character", () => {
  assert.equal(shownLabel("Edit‮assistant\u0007"), "Editassistant");
  assert.equal(shownLabel("  ⁦bot⁩  "), "bot");
  // A joiner stays: a family emoji and Persian spelling need it.
  assert.equal(shownLabel("👨‍👩‍👧"), "👨‍👩‍👧");
  assert.equal(shownLabel("می‌خواهم"), "می‌خواهم");
  // 81 emoji: cut at 80 whole characters, no half of one left.
  const cut = shownLabel("😀".repeat(81))!;
  assert.equal(Array.from(cut).length, 80);
  assert.ok(!/[\ud800-\udbff]$/.test(cut));
  assert.equal(shownLabel(42), null);
  assert.equal(shownLabel("‮\u0000"), null);
});
