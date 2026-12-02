// A change kept aside after a conflict is kept in this browser's storage until its notice closes.
import test from "node:test";
import assert from "node:assert/strict";
import {
  forgetKeptAside,
  isKeptAside,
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
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
};
const change = { id: "p1", scenes: [{ name: "Mine" }] };

test("a kept change is read back for its project only, until it is forgotten", () => {
  const s = memory();
  assert.equal(keepAside(s, change, "a", 1000), true);
  assert.deepEqual(readKeptAside(s, "p1"), [
    { change, keptAtMs: 1000, id: "a" },
  ]);
  assert.deepEqual(readKeptAside(s, "p2"), []);
  assert.equal(isKeptAside(s, "p1", "a"), true);
  forgetKeptAside(s, "p1", "a");
  assert.deepEqual(readKeptAside(s, "p1"), []);
  assert.equal(isKeptAside(s, "p1", "a"), false);
});

test("two tabs keep two changes for one project; each forgets only its own; the newest comes first", () => {
  const s = memory();
  const later = { id: "p1", scenes: [{ name: "Other tab" }] };
  keepAside(s, change, "tab-a", 1);
  keepAside(s, later, "tab-b", 2);
  assert.deepEqual(
    readKeptAside(s, "p1").map((r) => r.id),
    ["tab-b", "tab-a"],
  );
  forgetKeptAside(s, "p1", "tab-b");
  assert.equal(isKeptAside(s, "p1", "tab-a"), true);
  assert.deepEqual(readKeptAside(s, "p1")[0].change, change);
  // A project whose id starts like another's is not read as it.
  keepAside(s, { id: "p10", scenes: [] }, "x", 3);
  assert.equal(readKeptAside(s, "p1").length, 1);
});

test("a refused write leaves no record of that change, and reports it", () => {
  const s = memory();
  const full: KeptAsideStorage = {
    ...s,
    setItem: () => {
      throw new Error("quota");
    },
    getItem: s.getItem,
    removeItem: s.removeItem,
    key: s.key,
    get length() {
      return s.map.size;
    },
  };
  assert.equal(keepAside(full, change, "a", 1), false);
  assert.equal(isKeptAside(full, "p1", "a"), false);
  assert.deepEqual(readKeptAside(full, "p1"), []);
});

test("storage that refuses, is missing or holds something else gives nothing, never an error", () => {
  const blocked: KeptAsideStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
    key: () => {
      throw new Error("blocked");
    },
    get length(): number {
      throw new Error("blocked");
    },
  };
  assert.equal(keepAside(blocked, change, "a", 1), false);
  assert.deepEqual(readKeptAside(blocked, "p1"), []);
  assert.equal(isKeptAside(blocked, "p1", "a"), false);
  forgetKeptAside(blocked, "p1", "a");
  assert.equal(keepAside(null, change, "a", 1), false);
  assert.deepEqual(readKeptAside(null, "p1"), []);
  const s = memory();
  const record = (value: unknown) =>
    s.map.set("yamakan.keptAside.p1.x", JSON.stringify(value));
  s.map.set("yamakan.keptAside.p1.x", "not json");
  assert.deepEqual(readKeptAside(s, "p1"), []);
  for (const bad of [
    { format: "other", formatVersion: 1, keptAtMs: 1, change },
    { format: "yamakan.kept-aside", formatVersion: 2, keptAtMs: 1, change },
    { format: "yamakan.kept-aside", formatVersion: 1, keptAtMs: "1", change },
    { format: "yamakan.kept-aside", formatVersion: 1, keptAtMs: 1 },
    // A record whose change names another project is not this project's.
    {
      format: "yamakan.kept-aside",
      formatVersion: 1,
      keptAtMs: 1,
      change: { id: "p2" },
    },
  ]) {
    record(bad);
    assert.deepEqual(readKeptAside(s, "p1"), [], JSON.stringify(bad));
  }
});
