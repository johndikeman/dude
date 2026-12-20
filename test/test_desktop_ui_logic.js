import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  sortSessions,
  sessionLastUsed,
  activeIndexFor,
  snapTarget,
  virtualizationWindow,
  animated,
} from "../desktop/ui/views/carousel.js";
import { filterSessions } from "../desktop/ui/views/search.js";
import { DEFAULT_KEYMAP, mergeKeymap, dispatchAction, actionFor } from "../desktop/ui/keymap.js";
import { scatterQtPics } from "../desktop/ui/qt.js";

const fixtures = JSON.parse(fs.readFileSync(new URL("./fixtures/desktop/sessions.json", import.meta.url), "utf8"));

test("sortSessions orders oldest -> newest with deterministic ties", () => {
  const sorted = sortSessions(fixtures).map((s) => s.sessionId);
  assert.deepEqual(sorted, ["s-mtime", "s-old", "s-mid", "s-tie-b", "s-new"]);
  assert.equal(sorted.at(-1), "s-new");
});

test("lastUsedAt prefers endedAt then mtime; annotation writes do not reorder", () => {
  assert.equal(sessionLastUsed({ endedAt: "2026-01-01T00:00:00Z", mtime: 1 }), Date.parse("2026-01-01T00:00:00Z"));
  const before = sortSessions(fixtures).map((s) => s.sessionId);
  const annotated = fixtures.map((s) => ({ ...s, rating: 10, progress: { percent: 50 } }));
  assert.deepEqual(sortSessions(annotated).map((s) => s.sessionId), before);
});

test("entry/clamp/window/reduced motion", () => {
  assert.equal(activeIndexFor(fixtures), 4);
  assert.equal(snapTarget(-5, 5), 0);
  assert.equal(snapTarget(99, 5), 4);
  assert.equal(snapTarget(2, 0), 0);
  assert.deepEqual(virtualizationWindow(0, 10, 2), [0, 1, 2]);
  assert.deepEqual(virtualizationWindow(9, 10, 2), [7, 8, 9]);
  assert.equal(animated({ reducedMotion: true }), false);
  assert.equal(animated({ appDisabled: true }), false);
  assert.equal(animated({}), true);
});

test("filterSessions matches id/run/model/hash and empty query", () => {
  assert.equal(filterSessions(fixtures, "").length, fixtures.length);
  assert.deepEqual(filterSessions(fixtures, "RUN-TIE").map((s) => s.sessionId), ["s-tie-b"]);
  assert.deepEqual(filterSessions(fixtures, "m3").map((s) => s.sessionId), ["s-tie-b"]);
  assert.deepEqual(filterSessions(fixtures, "nope"), []);
  assert.equal(filterSessions([{ sessionId: "x", dudeVersions: ["abc123"] }], "abc12").length, 1);
});

test("keymap merges nix overrides, ignores unknown, skips focused inputs", () => {
  const merged = mergeKeymap({ next: ["n"], quick: "Q" });
  assert.deepEqual(merged.next, ["n"]);
  assert.deepEqual(merged.quick, ["Q"]);
  assert.deepEqual(merged.prev, DEFAULT_KEYMAP.prev);
  assert.equal(dispatchAction("bogus", merged, { next: () => { throw new Error("should not run unknown"); } }), null);
  let hit = null;
  assert.equal(dispatchAction({ key: "n", target: { tagName: "BODY" } }, merged, { next: () => { hit = "next"; } }), "next");
  assert.equal(hit, "next");
  assert.equal(actionFor({ key: "n", target: { tagName: "INPUT" } }, merged), null);
  assert.equal(dispatchAction({ key: "?", target: { tagName: "BODY" } }, merged, {}), null);
});

test("scatterQtPics is stable, capped, and disabled with no images", () => {
  const a = scatterQtPics({ seed: 42, images: ["a.png", "b.png"], count: 5 });
  const b = scatterQtPics({ seed: 42, images: ["a.png", "b.png"], count: 5 });
  assert.deepEqual(a, b);
  assert.ok(a.length <= 5);
  assert.deepEqual(scatterQtPics({ seed: 1, images: [], count: 5 }), []);
});
