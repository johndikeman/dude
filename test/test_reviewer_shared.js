/**
 * reviewer shared helpers — gesture math, formatting, juice opt-out.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  formatUsd,
  formatDuration,
  formatCentralDateTime,
  ratingLabel,
  ratingAnchors,
  itemTitle,
  truncatePreview,
  swipeDecision,
  annotationSheetOffset,
  groupByParent,
  juiceEnabled,
  progressPercent,
  progressLabel,
  resumeIndex,
  shortHash,
  sessionVersions,
  versionTimeline,
  resolveVersionHash,
  filterByHash,
} from "../src/dude2/reviewer/shared.js";

test("formatUsd: zero, cents, sub-cent, micro-cent", () => {
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.42), "$0.42");
  assert.equal(formatUsd(0.0042), "$0.0042");
  assert.equal(formatUsd(0.0000042), "$0.000004");
  assert.equal(formatUsd(0.000000042), "<$0.000001");
  assert.equal(formatUsd(null), "$0.00");
});

test("formatCentralDateTime: central timezone, invalid input", () => {
  assert.match(formatCentralDateTime("2026-12-03T16:03:29Z"), /^Dec 3, 2026, 10:03\s?AM\s?CST$/);
  assert.match(formatCentralDateTime("2026-06-01T17:00:00Z"), /^Jun 1, 2026, 12:00\s?PM\s?CDT$/);
  assert.equal(formatCentralDateTime(null), "");
  assert.equal(formatCentralDateTime(""), "");
  assert.equal(formatCentralDateTime("not a date"), "");
});

test("formatDuration: seconds, minutes, hours", () => {
  assert.equal(formatDuration(42_000), "42s");
  assert.equal(formatDuration(5 * 60_000), "5m");
  assert.equal(formatDuration(2.5 * 3_600_000), "2.5h");
  assert.equal(formatDuration(-1), "0s");
});

test("rating anchors are exactly 1..10 and labels match", () => {
  const anchors = ratingAnchors();
  assert.equal(anchors.length, 10);
  for (let i = 1; i <= 10; i++) assert.equal(ratingLabel(i), anchors[i - 1]);
  assert.equal(ratingLabel(0), null);
  assert.equal(ratingLabel(11), null);
  assert.match(ratingLabel(1), /doesn't work/);
  assert.match(ratingLabel(10), /perfect/);
});

test("itemTitle + truncatePreview exact boundary", () => {
  assert.equal(itemTitle({ kind: "toolCall", toolName: "bash" }), "tool · bash");
  assert.equal(itemTitle(null), "item");
  assert.equal(truncatePreview("abc", 3), "abc");
  assert.equal(truncatePreview("abcd", 3), "ab…");
});

test("swipeDecision: right annotate, left back, vertical scroll, below none", () => {
  assert.equal(swipeDecision({ dx: 80, dy: 2 }), "annotate");
  assert.equal(swipeDecision({ dx: -80, dy: 2 }), "back");
  assert.equal(swipeDecision({ dx: 5, dy: 80 }), "scroll");
  assert.equal(swipeDecision({ dx: 30, dy: 2 }), "none");
  assert.equal(swipeDecision({ dx: 80, dy: 80 }), "scroll");
});

test("annotationSheetOffset: right swipe pulls the sheet in from the left edge", () => {
  const viewport = 430;
  // right swipe: hidden a full viewport to the left, tracks right, rests at 0
  assert.equal(annotationSheetOffset(0, { direction: "right", viewport }), -430);
  assert.equal(annotationSheetOffset(0.5, { direction: "right", viewport }), -215);
  assert.equal(annotationSheetOffset(1, { direction: "right", viewport }), 0);
  // left swipe mirrors it from the right edge
  assert.equal(annotationSheetOffset(0, { direction: "left", viewport }), 430);
  assert.equal(annotationSheetOffset(1, { direction: "left", viewport }), 0);
  // clamped progress + missing viewport
  assert.equal(annotationSheetOffset(2, { direction: "right", viewport }), 0);
  assert.equal(annotationSheetOffset(-2, { direction: "right", viewport }), -430);
  assert.equal(annotationSheetOffset(0.5), 0);
});

test("groupByParent nests stable children and keeps orphans as roots", () => {
  const list = [
    { sessionId: "parent", parentSessionId: null },
    { sessionId: "child", parentSessionId: "parent" },
    { sessionId: "other", parentSessionId: null },
  ];
  const grouped = groupByParent(list);
  assert.deepEqual(grouped.map((g) => g.session.sessionId), ["parent", "other"]);
  assert.deepEqual(grouped[0].children.map((c) => c.sessionId), ["child"]);
});

test("juiceEnabled honors reduced-motion and ?juice=off", () => {
  assert.equal(juiceEnabled({ reducedMotion: true, juiceParam: null }), false);
  assert.equal(juiceEnabled({ reducedMotion: false, juiceParam: "off" }), false);
  assert.equal(juiceEnabled({ reducedMotion: false, juiceParam: null }), true);
  assert.equal(juiceEnabled({}), true);
});

test("version helpers: short hash, timeline order, prefix resolution", () => {
  assert.equal(shortHash("abcdef1234567890"), "abcdef12");
  assert.equal(shortHash(null), "");

  const sessions = [
    { sessionId: "old", startedAt: "2026-12-01T10:00:00Z", dudeVersions: ["aaa111"] },
    { sessionId: "spans", startedAt: "2026-12-01T10:30:00Z", dudeVersions: ["aaa111", "ccc333"] },
    { sessionId: "new", startedAt: "2026-12-01T11:00:00Z", dudeVersions: ["bbb222"] },
    { sessionId: "none", startedAt: "2026-12-01T12:00:00Z", dudeVersions: [] },
  ];
  assert.deepEqual(sessionVersions(sessions[1]), ["aaa111", "ccc333"]);
  assert.deepEqual(sessionVersions({ dudeVersion: "x, y,x" }), ["x", "y"]);

  const timeline = versionTimeline(sessions);
  assert.deepEqual(timeline.map((v) => v.hash), ["aaa111", "ccc333", "bbb222"]);
  assert.equal(timeline[0].count, 2);
  assert.equal(timeline[0].firstSeen, "2026-12-01T10:00:00.000Z");
  assert.equal(resolveVersionHash("ccc", timeline), "ccc333");
  assert.equal(resolveVersionHash("ccc333", timeline), "ccc333");
  assert.equal(resolveVersionHash("nope", timeline), null);
});

test("filterByHash: before/after/only span boundaries and prefix search", () => {
  const sessions = [
    { sessionId: "old", startedAt: "2026-12-01T10:00:00Z", dudeVersions: ["aaa111"] },
    { sessionId: "spans", startedAt: "2026-12-01T10:30:00Z", dudeVersions: ["aaa111", "ccc333"] },
    { sessionId: "new", startedAt: "2026-12-01T11:00:00Z", dudeVersions: ["bbb222"] },
    { sessionId: "none", startedAt: "2026-12-01T12:00:00Z", dudeVersions: [] },
  ];
  const ids = (list) => list.map((s) => s.sessionId);
  assert.deepEqual(ids(filterByHash(sessions, { before: "ccc" })), ["old", "spans"]);
  assert.deepEqual(ids(filterByHash(sessions, { after: "ccc" })), ["new"]);
  assert.deepEqual(ids(filterByHash(sessions, { after: "aaa111" })), ["spans", "new"]);
  assert.deepEqual(ids(filterByHash(sessions, { only: "ccc333" })), ["spans"]);
  assert.deepEqual(ids(filterByHash(sessions, { contains: "bbb" })), ["new"]);
  assert.deepEqual(ids(filterByHash(sessions, { before: "nope" })), []);
  assert.deepEqual(ids(filterByHash(sessions, {})), ids(sessions));
});

test("progress: percent, label, and resume index clamp to current items", () => {
  assert.equal(progressPercent({ total: 0 }), 0);
  assert.equal(progressPercent({ maxIndex: 0, total: 10 }), 10);
  assert.equal(progressPercent({ maxIndex: 4, total: 10 }), 50);
  assert.equal(progressPercent({ maxIndex: 9, total: 10 }), 100);
  assert.equal(progressPercent({ maxIndex: 99, total: 10 }), 100);

  assert.equal(progressLabel({ total: 0 }), "no cards");
  assert.equal(progressLabel({ total: 10, maxIndex: null }), "not started");
  assert.equal(progressLabel({ total: 10, maxIndex: 4 }), "50% · 5/10");
  assert.equal(progressLabel({ total: 10, maxIndex: 9 }), "all read");

  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.equal(resumeIndex(items, { index: 2, itemId: "c" }), 2);
  assert.equal(resumeIndex(items, { index: 2, itemId: "gone" }), 2);
  assert.equal(resumeIndex(items, { index: 99 }), 2);
  assert.equal(resumeIndex(items, { index: -4 }), 0);
  assert.equal(resumeIndex([], { index: 2 }), 0);
});

test("itemTitle labels the persisted system prompt", () => {
  assert.equal(itemTitle({ kind: "systemPrompt", hash: "abc123" }), "pi system prompt · abc123");
  assert.equal(itemTitle({ kind: "systemPrompt" }), "pi system prompt");
});
