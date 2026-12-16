/**
 * reviewer parser unit tests — fixtures with known totals, defensive jsonl.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  parseSession,
  parseEntries,
  buildItems,
  sessionSummary,
  costOf,
  modelsOf,
  truncatePreview,
  sessionIdFromPath,
} from "../src/dude2/reviewer/parse.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, "fixtures/reviewer", name), "utf8");

test("parseSession(happy): header, totals, models, counts", () => {
  const p = parseSession(fixture("happy-session.jsonl"));
  assert.equal(p.sessionId, "sess-happy");
  assert.equal(p.cwd, "/tmp/workspace");
  assert.equal(p.parentSessionPath, null);
  assert.equal(p.startedAt, "2026-11-30T10:00:00.000Z");
  assert.equal(p.endedAt, "2026-11-30T10:00:06.000Z");
  assert.deepEqual(p.models, ["test/model-a"]);
  assert.ok(Math.abs(p.costUsd - 0.02) < 1e-9, `cost ${p.costUsd}`);
  assert.equal(p.inputTokens, 150);
  assert.equal(p.outputTokens, 30);
  assert.equal(p.turns, 1);
  assert.equal(p.toolCalls, 1);
  assert.equal(p.errors, 0);
});

test("buildItems(happy): file order, stable unique ids, paired tool result", () => {
  const p = parseSession(fixture("happy-session.jsonl"));
  assert.deepEqual(p.items.map((i) => i.id), ["u1", "a1", "a1:2", "a2"]);
  assert.equal(new Set(p.items.map((i) => i.id)).size, p.items.length);
  const assistant = p.items.find((i) => i.id === "a1");
  assert.match(assistant.thinking, /plan it/);
  assert.match(assistant.text, /doing it/);
  assert.equal(assistant.costUsd, 0.0123);
  const tool = p.items.find((i) => i.id === "a1:2");
  assert.equal(tool.toolName, "bash");
  assert.equal(tool.result.isError, false);
  assert.match(tool.result.preview, /hi/);
  assert.equal(tool.result.durationMs, 2000);
  assert.equal(tool.model, "test/model-a");
});

test("defensive: unknown types ignored, truncated final line tolerated", () => {
  const entries = parseEntries(fixture("happy-session.jsonl"));
  // the trailing unterminated line is dropped, not fatal
  assert.ok(entries.length >= 7);
  assert.equal(entries[entries.length - 1].id, "a2");
  assert.ok(!entries.some((e) => e.id === "u2"));
  const p = parseSession("garbage\n{\"type\":\"session\",\"id\":\"x");
  assert.equal(p.sessionId, null);
  assert.equal(p.items.length, 0);
  assert.equal(p.turns, 0);
});

test("error fixture: fallback model, zero cost with no usage, errored + orphan results", () => {
  const p = parseSession(fixture("error-session.jsonl"));
  assert.deepEqual(p.models, ["test/model-b", "test/model-c"]);
  assert.equal(p.costUsd, 0);
  assert.equal(p.errors, 1);
  assert.equal(p.toolCalls, 1);
  const assistant = p.items.find((i) => i.id === "e-a1");
  assert.equal(assistant.model, "test/model-c"); // last model_change fallback
  assert.equal(assistant.costUsd, 0);
  const tool = p.items.find((i) => i.id === "e-a2:0");
  assert.equal(tool.isError, true);
  assert.equal(tool.result.durationMs, 1000);
  const orphan = p.items.find((i) => i.kind === "toolResult");
  assert.equal(orphan.id, "e-tr2");
  assert.equal(orphan.orphan, true);
});

test("dude version: header hash plus resume custom entries are collected", () => {
  const p = parseSession([
    { type: "session", version: 3, id: "sess-v", timestamp: "2026-12-01T10:00:00Z", cwd: "/tmp", dudeVersion: "abc123" },
    { type: "custom", id: "c1", parentId: null, timestamp: "2026-12-01T10:00:01Z", customType: "dude_version", data: { hash: "def456" } },
    { type: "custom", id: "c2", parentId: "c1", timestamp: "2026-12-01T10:00:02Z", customType: "dude_version", data: { hash: "abc123" } },
  ]);
  assert.equal(p.dudeVersion, "abc123");
  assert.deepEqual(p.dudeVersions, ["abc123", "def456"]);
  assert.equal(sessionSummary(p).dudeVersion, "abc123");
});

test("child fixture: parentSession path becomes parent session id", () => {
  const p = parseSession(fixture("child-session.jsonl"));
  assert.match(p.parentSessionPath, /_sess-parent\.jsonl$/);
  assert.equal(p.parentSessionId, "sess-parent");
  assert.equal(sessionIdFromPath("/a/b/2026-01-01_x_sess-1.jsonl"), "sess-1");
});

test("sessionSummary and helpers", () => {
  const summary = sessionSummary(parseSession(fixture("happy-session.jsonl")));
  assert.equal(summary.model, "test/model-a");
  assert.equal(summary.turns, 1);
  assert.equal(summary.durationMs, 6000);
  assert.equal(costOf({ usage: { cost: { total: 0.5 } } }), 0.5);
  assert.equal(costOf({}), 0);
  // realistic per-token cost is left alone
  assert.equal(costOf({ usage: { input: 10, output: 10, cost: { total: 0.000003 } } }), 0.000003);
  // legacy deepseek recordings used per-token rates, so pi made them 1e6x too small
  assert.equal(costOf({ usage: { input: 1000, cost: { total: 1e-10 } } }), 0.0001);
  // free models stay free
  assert.equal(costOf({ usage: { input: 1000, cost: { total: 0 } } }), 0);
  assert.deepEqual(modelsOf([]), ["unknown"]);
  assert.equal(truncatePreview("abc", 3), "abc");
  assert.equal(truncatePreview("abcd", 3), "ab…");
});

test("giant user prompt is flagged truncated but full text stays available", () => {
  const huge = "x".repeat(9000);
  const items = buildItems([
    { type: "message", id: "u-big", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: huge }] } },
  ]);
  assert.equal(items[0].truncated, true);
  assert.equal(items[0].fullText.length, 9000);
  assert.ok(items[0].text.length <= 8192);
});

test("system prompt: persisted custom entry becomes a reviewable card", () => {
  const p = parseSession([
    { type: "session", id: "s-sys", timestamp: "2026-12-10T10:00:00.000Z", cwd: "/tmp/w" },
    {
      type: "custom",
      id: "sp1",
      customType: "dude_system_prompt",
      timestamp: "2026-12-10T10:00:01.000Z",
      data: { text: "pi base prompt\n\ndude prompt", hash: "abc123def456" },
    },
    {
      type: "message",
      id: "u1",
      timestamp: "2026-12-10T10:00:02.000Z",
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
    },
  ]);
  const sp = p.items.find((i) => i.kind === "systemPrompt");
  assert.ok(sp, "system prompt item present");
  assert.equal(sp.id, "sp1");
  assert.equal(sp.hash, "abc123def456");
  assert.match(sp.text, /pi base prompt/);
  assert.match(sp.text, /dude prompt/);
  assert.equal(sp.truncated, false);
  assert.equal(p.turns, 1, "system prompt is not a user turn");
});

test("system prompt: large prompt (skills manifest past 8 KB) is not truncated", () => {
  const big = "x".repeat(12000) + "\n\n<available_skills></available_skills>";
  const p = parseSession([
    { type: "session", id: "s-big", timestamp: "2026-12-10T10:00:00.000Z", cwd: "/tmp/w" },
    {
      type: "custom",
      id: "sp1",
      customType: "dude_system_prompt",
      timestamp: "2026-12-10T10:00:01.000Z",
      data: { text: big, hash: "abc123def456" },
    },
  ]);
  const sp = p.items.find((i) => i.kind === "systemPrompt");
  assert.equal(sp.text, big);
  assert.equal(sp.truncated, false);
});
