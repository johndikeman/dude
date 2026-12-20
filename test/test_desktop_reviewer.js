import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openReviewDb, syncSessions, generateMissingTitles, listSessions, annotateSession } from "../src/dude2/reviewer/store.js";
import { fallbackTitle, firstUserPrompt, parseSession } from "../src/dude2/reviewer/parse.js";

const fixtures = new URL("./fixtures/desktop/", import.meta.url);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-reviewer-"));
  const sessionDir = path.join(dir, "sessions");
  const runDir = path.join(sessionDir, "run-1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.copyFileSync(new URL("reviewer-session.jsonl", fixtures), path.join(runDir, "2026_sess-1.jsonl"));
  fs.copyFileSync(new URL("reviewer-session-empty.jsonl", fixtures), path.join(runDir, "2026_sess-empty.jsonl"));
  const cfg = { configDir: dir, sessionDir, reviewDb: path.join(dir, "review.db") };
  return { dir, cfg };
}

test("parse derives lastUsedAt ordering fields and fallback title text", () => {
  const parsed = parseSession(fs.readFileSync(new URL("reviewer-session.jsonl", fixtures), "utf8"));
  assert.equal(firstUserPrompt(parsed), "fix the flaky desktop bridge test");
  assert.equal(fallbackTitle(parsed, { runId: "run-1" }), "fix the flaky desktop bridge test");
  assert.equal(fallbackTitle(parseSession(fs.readFileSync(new URL("reviewer-session-empty.jsonl", fixtures), "utf8")), { runId: "run-empty" }), "run-empty");
});

test("sync adds title/lastUsedAt, keeps payload keys, and is read-only", async () => {
  const { dir, cfg } = setup();
  try {
    const file = path.join(cfg.sessionDir, "run-1", "2026_sess-1.jsonl");
    const before = fs.statSync(file);
    const db = openReviewDb(cfg);
    const result = syncSessions(cfg, db);
    assert.ok(result.parsed >= 2);
    const sessions = listSessions(db, {});
    const s = sessions.find((row) => row.sessionId === "sess-1");
    assert.equal(s.title, "fix the flaky desktop bridge test");
    assert.equal(s.lastUsedAt, "2026-12-19T10:00:02.000Z");
    for (const key of ["sessionId", "runId", "startedAt", "endedAt", "models", "costUsd", "turns", "toolCalls", "errors", "rating", "reviewed", "progress"]) {
      assert.ok(key in s, `missing legacy key ${key}`);
    }
    // annotation does not move lastUsedAt
    annotateSession(db, "sess-1", { rating: 9 });
    const after = listSessions(db, {}).find((row) => row.sessionId === "sess-1");
    assert.equal(after.lastUsedAt, s.lastUsedAt);
    assert.equal(after.rating, 9);
    const stat = fs.statSync(file);
    assert.equal(stat.size, before.size);
    assert.equal(stat.mtimeMs, before.mtimeMs);
    // unchanged files are never re-parsed
    const again = syncSessions(cfg, db);
    assert.equal(again.parsed, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generateMissingTitles calls the injected cheap model once and caches", async () => {
  const { dir, cfg } = setup();
  try {
    const db = openReviewDb(cfg);
    syncSessions(cfg, db);
    const calls = [];
    const first = await generateMissingTitles(db, {
      model: "cheap",
      callModel: async (req) => { calls.push(req); return "Flaky Bridge Test"; },
    });
    assert.equal(first.generated, 2);
    assert.equal(calls.length, 2);
    const row = listSessions(db, {}).find((s) => s.sessionId === "sess-1");
    assert.equal(row.title, "Flaky Bridge Test");
    const second = await generateMissingTitles(db, { model: "cheap", callModel: async () => "again" });
    assert.equal(second.generated, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generateMissingTitles falls back when the cheap model fails", async () => {
  const { dir, cfg } = setup();
  try {
    const db = openReviewDb(cfg);
    syncSessions(cfg, db);
    await generateMissingTitles(db, { model: "cheap", callModel: async () => { throw new Error("offline"); } });
    const row = listSessions(db, {}).find((s) => s.sessionId === "sess-1");
    assert.equal(row.title, "fix the flaky desktop bridge test");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
