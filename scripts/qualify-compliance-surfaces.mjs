/**
 * MPR-209, part a: the notices and the source offer, in a real browser against the real service,
 * by the keyboard, in English and in Arabic; the same over REST and over MCP; the SBOM as the
 * generator makes it; and a scaffolded bundle's notices. Nothing is fetched from another origin.
 * Part b: the licence terms of the model a person may start, read on Create before a run, with
 * the service told of a Kaggle CLI that is never started (the options are read only).
 *
 * Usage: node scripts/qualify-compliance-surfaces.mjs [receipt.json]
 */
import { chromium } from "playwright-core";
import { execFileSync, fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { diagnostic } from "../core/engines/contract-v2.ts";
import { loadNotices } from "../core/notices.ts";
import { YamakanClient } from "../sdk/client.ts";
import { translate } from "../src/i18n.ts";
import { scaffoldDevBundle } from "./bundle.ts";
import { readHost } from "./qualify-host.mjs";

// Before anything runs.
const host = readHost();
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const head = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const where = fileURLToPath(new URL("..", import.meta.url));
const out =
  process.argv[2] ??
  fileURLToPath(
    new URL(
      "../docs/evidence/qualification/mpr-209-compliance-surfaces.json",
      import.meta.url,
    ),
  );
const steps = [];
const measured = {};
const items = {};
execFileSync("npm", ["run", "build"], {
  stdio: "inherit",
  windowsHide: true,
  shell: true,
});

// The card's budget: the page's initial bundle (index-*.js and index-*.css, gzip level 6) grows by
// no more than 5 KB from main before MPR-209 (792e791, the parent of PR #321's merge), measured
// there the same way. The About panel's code is a chunk of its own, loaded when it is opened.
const BEFORE_MPR_209 = { commit: "792e791", js: 367_441, css: 13_037 };
const BUNDLE_GROWTH_BYTES = 5 * 1024;
// Measured inside the run below, so a failure is in its receipt.
const measureBundle = () => {
  const assets = join(where, "dist", "assets");
  const gz = (f) => gzipSync(readFileSync(join(assets, f))).length;
  const one = (re) => {
    const found = readdirSync(assets).filter((f) => re.test(f));
    assert.equal(
      found.length,
      1,
      `one ${re} in dist/assets, not ${found.length}`,
    );
    return found[0];
  };
  const js = one(/^index-.*\.js$/);
  const css = one(/^index-.*\.css$/);
  const panel = one(/^AboutPanel-.*\.js$/);
  const now = { js: gz(js), css: gz(css) };
  const growth = now.js + now.css - (BEFORE_MPR_209.js + BEFORE_MPR_209.css);
  measured.initialBundle = {
    before: BEFORE_MPR_209,
    now: { ...now, files: [js, css] },
    growthBytes: growth,
    budgetBytes: BUNDLE_GROWTH_BYTES,
  };
  measured.aboutPanelChunk = {
    file: panel,
    bytes: statSync(join(assets, panel)).size,
    gzipBytes: gz(panel),
  };
  assert.ok(
    growth <= BUNDLE_GROWTH_BYTES,
    `the initial bundle grew ${growth} bytes gzipped, past ${BUNDLE_GROWTH_BYTES}`,
  );
};

// With YAMAKAN_QUALIFY_OFFLINE=1 this runs with no network but loopback (a network namespace on
// GitHub's Linux machine): proven before the service starts by a request to a host by name and one
// to an address by number both failing, each with why.
const offline = process.env.YAMAKAN_QUALIFY_OFFLINE === "1";
if (offline) {
  const probe = async (url) => {
    try {
      await fetch(url, { signal: AbortSignal.timeout(5000) });
      return { url, answered: true };
    } catch (e) {
      return {
        url,
        answered: false,
        why: e?.cause?.code ?? e?.name ?? "error",
      };
    }
  };
  const probes = [
    await probe("https://example.com/"),
    await probe("https://1.1.1.1/"),
  ];
  items.network = probes.some((p) => p.answered)
    ? {
        outcome: "FAIL",
        reason: "Another host answered: the network is not off.",
        probes,
      }
    : { outcome: "OFFLINE", probes };
}

const root = mkdtempSync(join(tmpdir(), "yamakan-compliance-"));

const step = (name, detail = {}) => {
  steps.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
const port = 24396;
const origin = `http://127.0.0.1:${port}`;
let service;
let browser;
let failure = null;
const external = [];
const pageErrors = [];

try {
  measureBundle();
  // The index, as the service builds it at its start.
  const began = process.hrtime.bigint();
  const index = await loadNotices(where);
  measured.indexMs = Number(process.hrtime.bigint() - began) / 1e6;
  assert.ok(
    measured.indexMs < 100,
    `${measured.indexMs} ms to build the index`,
  );

  const workspace = join(root, "workspace");
  service = fork(join(where, "server", "main.ts"), [], {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: workspace,
      YAMAKAN_PORT: String(port),
      // A program that is there and is never run: the options alone are read.
      YAMAKAN_KAGGLE_CLI: process.execPath,
      YAMAKAN_KAGGLE_USERNAME: "someone",
    },
    silent: true,
    windowsHide: true,
  });
  let said = "";
  service.stderr.on("data", (c) => (said += String(c)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The service did not start.")),
      120_000,
    );
    service.stdout.on("data", (chunk) => {
      if (!String(chunk).includes("Yamakan is running")) return;
      clearTimeout(timer);
      resolve();
    });
    service.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`The service exited ${code}. ${said.slice(-500)}`));
    });
  });

  // REST and MCP give the same index and texts, by the files' own hashes.
  const client = new YamakanClient({
    baseUrl: origin,
    token: readFileSync(join(workspace, "token"), "utf8").trim(),
  });
  const rest = await client.call("yamakan.about.notices", {});
  // The notice of the AGPL modules' upstream, named from the source offer.
  const agplLicence = `notices/${rest.sourceOffer.modules[0].upstream.split("/")[1]}-LICENSE`;
  assert.deepEqual(
    rest.documents.map((d) => [d.id, d.sha256]),
    index.documents.map((d) => [d.id, d.sha256]),
  );
  // Each document is the file on disk, hashed here and not only by the service, and the receipt
  // keeps every hash, so a later reader can check them against the files at its commit.
  for (const d of rest.documents)
    assert.equal(
      d.sha256,
      createHash("sha256")
        .update(readFileSync(join(where, ...d.id.split("/"))))
        .digest("hex"),
      `${d.id} is not the file on disk`,
    );
  measured.documents = Object.fromEntries(
    rest.documents.map((d) => [d.id, d.sha256]),
  );
  const largest = [...rest.documents].sort((a, b) => b.bytes - a.bytes)[0];
  const times = [];
  for (let n = 0; n < 50; n++) {
    const t0 = process.hrtime.bigint();
    await client.call("yamakan.about.notices", { document: largest.id });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  measured.largestDocument = largest.id;
  measured.p95Ms = times[Math.floor(times.length * 0.95) - 1];
  assert.ok(
    measured.p95Ms < 100,
    `${measured.p95Ms} ms at the 95th percentile`,
  );
  const mcp = spawn(process.execPath, [join(where, "mcp", "main.ts")], {
    env: {
      ...process.env,
      YAMAKAN_WORKSPACE: workspace,
      YAMAKAN_MCP_LOCAL_CLIENT: "1",
      YAMAKAN_URL: origin,
    },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let buffer = "";
  const waiting = new Map();
  mcp.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const answer = JSON.parse(line);
      waiting.get(answer.id)?.(JSON.parse(answer.result.content[0].text));
    }
  });
  let id = 0;
  const overMcp = (args) =>
    new Promise((resolve, reject) => {
      const mine = ++id;
      const timer = setTimeout(
        () => reject(new Error("MCP did not answer.")),
        30_000,
      );
      waiting.set(mine, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      mcp.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: mine, method: "tools/call", params: { name: "yamakan_about_notices", arguments: args } })}\n`,
      );
    });
  try {
    assert.deepEqual(await overMcp({}), rest);
    const doc = agplLicence;
    assert.deepEqual(
      await overMcp({ document: doc }),
      await client.call("yamakan.about.notices", { document: doc }),
    );
  } finally {
    mcp.kill();
  }
  step("REST and MCP give the same notices, each by its file's own hash", {
    documents: rest.documents.length,
  });
  items.sourceLocation =
    rest.sourceOffer.yamakanSource.kind === "url"
      ? { outcome: "PASS", url: rest.sourceOffer.yamakanSource.url }
      : {
          outcome: "BLOCKED",
          reason: "No public source location for Yamakan is configured.",
        };

  // The page, by the keyboard.
  try {
    browser = await chromium.launch({
      channel: process.env.YAMAKAN_BROWSER_CHANNEL || "msedge",
      headless: true,
    });
  } catch {
    items.browser = {
      outcome: "BLOCKED",
      reason: "The browser this check drives does not start on this host.",
    };
    throw new Error(items.browser.reason);
  }
  const { writeLaunchLink } = await import("../core/launch.ts");
  for (const lang of ["en", "ar"]) {
    const t = (key, vars) => translate(lang, key, vars);
    await writeLaunchLink(workspace, origin);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    context.setDefaultTimeout(120_000);
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.on("request", (r) => {
      if (!r.url().startsWith(origin) && !/^(data|blob):/.test(r.url()))
        external.push(r.url());
    });
    await page.addInitScript(
      (l) => localStorage.setItem("yamakan.lang", l),
      lang,
    );
    await page.goto(
      readFileSync(join(workspace, "launch"), "utf8").split("\n")[0].trim(),
    );
    await page.waitForFunction(() => location.hash === "");
    await page.waitForFunction(() => sessionStorage.getItem("yamakan.session"));
    const press = async (locator, key = "Enter") => {
      await locator.focus();
      await page.keyboard.press(key);
    };
    const opener = page.getByTestId("about-open");
    await press(opener);
    const panel = page.getByTestId("about-panel");
    await page.waitForFunction(
      () => document.activeElement?.id === "about-title",
    );
    const modules = panel.getByTestId("about-offer-module");
    await modules.first().waitFor();
    const said = await modules.allInnerTexts();
    assert.equal(said.length, rest.sourceOffer.modules.length);
    for (const m of rest.sourceOffer.modules)
      assert.ok(
        said.some((s) => s.includes(m.path) && s.includes(m.commit)),
        m.path,
      );
    // The offer's own words, in this language.
    const offerText = (await panel.textContent()) ?? "";
    for (const key of ["about.offerTitle", "about.offerCombined"])
      assert.ok(offerText.includes(t(key)), `${lang}: ${key}`);
    const source = await panel.getByTestId("about-offer-source").innerText();
    if (rest.sourceOffer.yamakanSource.kind === "url")
      assert.ok(
        source.includes(t("about.offerSource")),
        `${lang}: offerSource`,
      );
    assert.ok(
      source.includes(
        rest.sourceOffer.yamakanSource.kind === "url"
          ? rest.sourceOffer.yamakanSource.url
          : t("about.offerUnset"),
      ),
    );
    for (const doc of ["NOTICE", "LICENSE", agplLicence]) {
      await press(
        panel.locator(`[data-testid="about-document"][data-id="${doc}"]`),
      );
      const text = panel.getByTestId("about-text");
      await page.waitForFunction(
        (d) =>
          document.querySelector('[data-testid="about-text"]')?.dataset.id ===
          d,
        doc,
      );
      const shown = await text.textContent();
      const file = readFileSync(join(where, doc), "utf8");
      assert.equal(shown, file, doc);
      assert.equal(await text.getAttribute("dir"), "ltr");
    }
    assert.equal(
      await page.evaluate(() => document.documentElement.dir),
      lang === "ar" ? "rtl" : "ltr",
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute("data-testid") === "about-open",
    );
    assert.equal(await panel.count(), 0);
    step(
      `${lang}: About opens from the footer, shows the source offer and three notices in full, and Escape goes back`,
    );

    // Part b: the terms of the model a person may start, before a run.
    const { models } = await client.call("yamakan.generation.options", {});
    const offered = models[0];
    assert.ok(offered?.licenceTerms, "a model with its licence terms");
    await page.getByRole("button", { name: t("projects.create") }).focus();
    await page.keyboard.press("Enter");
    await press(page.locator("#workspace-tab-create"));
    await page.getByTestId("create-model").selectOption(offered.model);
    const terms = page.getByTestId("create-licence-terms");
    await terms.waitFor();
    const read = await terms.innerText();
    for (const words of [
      offered.licenceTerms.weights,
      offered.licenceTerms.sourceUrl,
      offered.licenceTerms.verifiedAt,
      t(`create.terms.commercial.${offered.licenceTerms.commercialUse}`),
      t(`create.terms.watermark.${offered.licenceTerms.watermark.kind}`),
      offered.licenceTerms.attribution.kind === "required"
        ? t("create.terms.credit")
        : t(`create.terms.credit.${offered.licenceTerms.attribution.kind}`),
    ])
      assert.ok(read.includes(words), `${words} in ${read}`);
    // Above the agreement that a start needs.
    assert.ok(
      await page.evaluate(() => {
        const a = document.querySelector(
          '[data-testid="create-licence-terms"]',
        );
        const b = document.querySelector('[data-testid="create-agree"]');
        return Boolean(
          a &&
          b &&
          a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
      }),
    );
    step(
      `${lang}: Create shows the model's licence terms before its agreement`,
      {
        model: offered.recipeId,
      },
    );
    await context.close();
  }
  assert.deepEqual(external, []);
  assert.deepEqual(pageErrors, []);
  step("no request left the page's origin, and no page error");

  // The SBOM as the generator makes it, and a bundle's notices.
  execFileSync(
    process.execPath,
    [join(where, "scripts", "sbom.mjs"), "--check"],
    {
      windowsHide: true,
      stdio: "ignore",
    },
  );
  const bom = JSON.parse(
    readFileSync(
      join(where, "docs", "evidence", "sbom", "yamakan-runtime.cdx.json"),
      "utf8",
    ),
  );
  const named = ["ffmpeg", "libass", "blender", "yamakan-procd"].map((ref) => {
    const c = bom.components.find((x) => x["bom-ref"] === ref);
    assert.ok(c?.licenses?.length, ref);
    return `${c.name} ${c.version}`;
  });
  const bundle = join(root, "bundle");
  await scaffoldDevBundle(bundle, "qualify");
  const shipped = readdirSync(join(bundle, "notices")).sort();
  assert.deepEqual(shipped, readdirSync(join(where, "notices")).sort());
  for (const f of ["NOTICE", "LICENSE", "sbom.cdx.json"])
    readFileSync(join(bundle, f));
  step(
    "the SBOM is what the generator makes, and a bundle carries every notice",
    {
      components: named,
      bundleNotices: shipped.length,
    },
  );
} catch (e) {
  // The receipt is committed, and an error can hold a local path naming the user.
  failure = diagnostic(String(e?.message ?? e)) ?? "It failed.";
  console.error(e);
} finally {
  await browser?.close().catch(() => {});
  if (service && service.exitCode === null) {
    const gone = once(service, "exit");
    service.kill();
    await gone.catch(() => {});
  }
}
// What the Arabic of these screens is held to here: its strings and direction, by machine. No
// person and no lawyer has reviewed it.
if (steps.filter((x) => x.name.startsWith("ar:")).length === 2)
  items.arabic = {
    checked:
      "The About panel's offer strings, Create's licence-terms strings and the page's direction (rtl), by machine",
    reviewed: "no human or legal review",
  };
const passed =
  failure === null && steps.length === 7 && items.network?.outcome !== "FAIL";
const outcome = passed
  ? items.sourceLocation?.outcome === "BLOCKED"
    ? "PASS_EXCEPT_BLOCKED_ITEMS"
    : "PASS"
  : items.browser?.outcome === "BLOCKED"
    ? "BLOCKED"
    : "FAIL";
writeFileSync(
  out,
  `${JSON.stringify({ task: "MPR-209", parts: ["a", "b"], head, dirty, host, outcome, passed, failure, measured, items, steps }, null, 2)}\n`,
);
rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
console.log(`COMPLIANCE SURFACES ${outcome}`);
process.exit(passed ? 0 : 1);
