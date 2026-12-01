// A change kept aside after a conflict is kept in this browser's storage until it is handled.
import test from "node:test";
import assert from "node:assert/strict";
import {
  forgetKeptAside,
  keepAside,
  readKeptAside,
  type KeptAsideStorage,
} from "../src/kept-aside-store.ts";

const memory = (): KeptAsideStorage & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};
const change = { id: "p1", scenes: [{ name: "Mine" }] };

test("a kept change is read back for its project only, until it is forgotten", () => {
  const s = memory();
  assert.equal(keepAside(s, change, 1000), true);
  assert.deepEqual(readKeptAside(s, "p1"), { change, keptAtMs: 1000 });
  assert.equal(readKeptAside(s, "p2"), null);
  forgetKeptAside(s, "p1");
  assert.equal(readKeptAside(s, "p1"), null);
});

test("a later change for the same project replaces the earlier one", () => {
  const s = memory();
  keepAside(s, change, 1);
  const later = { id: "p1", scenes: [{ name: "Later" }] };
  keepAside(s, later, 2);
  assert.deepEqual(readKeptAside(s, "p1")?.change, later);
});

test("storage that refuses, is missing or holds something else gives nothing, never an error", () => {
  const full: KeptAsideStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
  };
  assert.equal(keepAside(full, change, 1), false);
  assert.equal(readKeptAside(full, "p1"), null);
  forgetKeptAside(full, "p1");
  assert.equal(keepAside(null, change, 1), false);
  assert.equal(readKeptAside(null, "p1"), null);
  const s = memory();
  s.map.set("yamakan.keptAside.p1", "not json");
  assert.equal(readKeptAside(s, "p1"), null);
  s.map.set(
    "yamakan.keptAside.p1",
    JSON.stringify({ format: "other", formatVersion: 1, keptAtMs: 1, change }),
  );
  assert.equal(readKeptAside(s, "p1"), null);
  // A record whose change names another project is not that project's.
  s.map.set(
    "yamakan.keptAside.p1",
    JSON.stringify({
      format: "yamakan.kept-aside",
      formatVersion: 1,
      keptAtMs: 1,
      change: { id: "p2" },
    }),
  );
  assert.equal(readKeptAside(s, "p1"), null);
});
