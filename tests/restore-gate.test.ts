// A restore waits until nothing the person made would be lost with it.
import test from "node:test";
import assert from "node:assert/strict";
import { restoreAllowed } from "../src/restore-gate.ts";

const present = { id: "draft" };
const kept = { id: "kept aside" };
const base = {
  busy: false,
  verified: true,
  history: null,
  downloadedDraft: null,
  unapplied: null,
  downloadedUnapplied: null,
};

test("a clean editor may restore a verified revision, and not while busy or unverified", () => {
  assert.equal(restoreAllowed(base), true);
  assert.equal(restoreAllowed({ ...base, busy: true }), false);
  assert.equal(restoreAllowed({ ...base, verified: false }), false);
});

test("an unsaved draft must be downloaded as it stands", () => {
  const history = { past: [{ id: "before" }], present };
  assert.equal(restoreAllowed({ ...base, history }), false);
  assert.equal(
    restoreAllowed({ ...base, history, downloadedDraft: { id: "older" } }),
    false,
  );
  assert.equal(
    restoreAllowed({ ...base, history, downloadedDraft: present }),
    true,
  );
  // No undo history: nothing unsaved, whatever was downloaded.
  assert.equal(
    restoreAllowed({ ...base, history: { past: [], present } }),
    true,
  );
});

test("a change kept aside after a conflict must be downloaded, even with no undo history", () => {
  assert.equal(restoreAllowed({ ...base, unapplied: kept }), false);
  assert.equal(
    restoreAllowed({
      ...base,
      unapplied: kept,
      downloadedUnapplied: { id: "an earlier one" },
    }),
    false,
  );
  assert.equal(
    restoreAllowed({ ...base, unapplied: kept, downloadedUnapplied: kept }),
    true,
  );
  // Both must hold when there are both.
  const history = { past: [{ id: "before" }], present };
  assert.equal(
    restoreAllowed({
      ...base,
      history,
      downloadedDraft: present,
      unapplied: kept,
    }),
    false,
  );
});

test("each condition holds on its own, and everything downloaded allows it", () => {
  const history = { past: [{ id: "before" }], present };
  const all = {
    ...base,
    history,
    downloadedDraft: present,
    unapplied: kept,
    downloadedUnapplied: kept,
  };
  assert.equal(restoreAllowed(all), true);
  // The kept-aside change downloaded, the draft not.
  assert.equal(restoreAllowed({ ...all, downloadedDraft: null }), false);
  // Busy or unverified, whatever was downloaded.
  assert.equal(restoreAllowed({ ...all, busy: true }), false);
  assert.equal(restoreAllowed({ ...all, verified: false }), false);
});
