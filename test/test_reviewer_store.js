/**
 * reviewer store tests — sqlite cache, sync skip/prune, annotations, tree,
 * v1 read-only import, best-effort run-log mirroring.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { loadConfig } from "../src/dude2/config.js";
import {
  openReviewDb,
  syncSessions,
  listSessions,
  getSession,
  annotateSession,
  annotateItem,
  saveProgress,
  buildTree,
  buildTreeRefs,
  overview,
  overviewRows,
  stats,
  mirrorToRunLogs,
} from "../src/dude2/reviewer/store.js";
import { openLogIndex, recordRunStart } from "../src/dude2/logging.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, "fixtures/reviewer", name), "utf8");

function fresh(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-review-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") };
  const cfg = loadConfig(env);
  fs.mkdirSync(cfg.sessionDir, { recursive: true });
  return { root, cfg };
}

function putSession(cfg, runId, name, text) {
  const dir = path.join(cfg.sessionDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-11-30T10-00-00-000Z_${name}.jsonl`);
  fs.writeFileSync(file, text);
  return file;
}

test("sync parses, caches, skips unchanged, updates changed, prunes deleted", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  const file = putSession(cfg, "run-1", "sess-happy", fixture("happy-session.jsonl"));

  const first = syncSessions(cfg, db);
  assert.equal(first.parsed, 1);
  assert.equal(first.skipped, 0);
  assert.equal(first.pruned, 0);
  const sessions = listSessions(db);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, "sess-happy");
  assert.equal(sessions[0].source, "dude2");
  assert.deepEqual(sessions[0].models, ["test/model-a"]);
  assert.ok(Math.abs(sessions[0].costUsd - 0.02) < 1e-9);
  assert.equal(sessions[0].itemCount, 4);
  assert.deepEqual(sessions[0].progress, {
    index: null,
    itemId: null,
    maxIndex: null,
    total: 4,
    percent: 0,
    updatedAt: null,
  });

  const second = syncSessions(cfg, db);
  assert.equal(second.parsed, 0);
  assert.equal(second.skipped, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 4);

  // parser-version bump forces a re-parse of unchanged files (cost repair)
  db.prepare("UPDATE sessions SET parser_version = 0, cost_usd = 1e-6").run();
  const versioned = syncSessions(cfg, db);
  assert.equal(versioned.parsed, 1);
  assert.ok(Math.abs(listSessions(db)[0].costUsd - 0.02) < 1e-9);

  // touch the file: re-parsed
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  assert.equal(syncSessions(cfg, db).parsed, 1);

  fs.unlinkSync(file);
  const pruned = syncSessions(cfg, db);
  assert.equal(pruned.pruned, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 0);
});

test("sync persists the dude version from header and resume entries", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  const entries = [
    { type: "session", version: 3, id: "sess-versioned", timestamp: "2026-12-01T10:00:00Z", cwd: "/tmp", dudeVersion: "abc123" },
    { type: "custom", id: "c1", parentId: null, timestamp: "2026-12-01T10:00:01Z", customType: "dude_version", data: { hash: "def456" } },
  ];
  putSession(cfg, "run-versioned", "sess-versioned", entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  syncSessions(cfg, db);
  const session = listSessions(db)[0];
  assert.equal(session.dudeVersion, "abc123,def456");
  assert.deepEqual(session.dudeVersions, ["abc123", "def456"]);
});

test("listSessions filters by revision before/after/only and hash search", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  const put = (runId, sessionId, startedAt, versions) => {
    const entries = [
      { type: "session", version: 3, id: sessionId, timestamp: startedAt, cwd: "/tmp", dudeVersion: versions[0] },
      ...versions.slice(1).map((hash, i) => ({
        type: "custom",
        id: `c${i}`,
        parentId: null,
        timestamp: startedAt,
        customType: "dude_version",
        data: { hash },
      })),
    ];
    putSession(cfg, runId, sessionId, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  put("run-old", "sess-old", "2026-12-01T09:00:00Z", ["aaa111"]);
  put("run-spans", "sess-spans", "2026-12-01T10:00:00Z", ["aaa111", "ccc333"]);
  put("run-new", "sess-new", "2026-12-01T11:00:00Z", ["bbb222"]);
  syncSessions(cfg, db);
  const ids = (opts) => listSessions(db, opts).map((s) => s.sessionId);

  assert.deepEqual(ids({ before: "ccc" }), ["sess-spans", "sess-old"]);
  assert.deepEqual(ids({ after: "ccc" }), ["sess-new"]);
  assert.deepEqual(ids({ after: "aaa" }), ["sess-new", "sess-spans"]);
  assert.deepEqual(ids({ only: "ccc333" }), ["sess-spans"]);
  assert.deepEqual(ids({ hash: "bbb" }), ["sess-new"]);
  assert.deepEqual(ids({ query: "ccc" }), ["sess-spans"]);
  assert.deepEqual(ids({ before: "nope" }), []);
});

test("missing session dir: empty sync, no throw", (t) => {
  const { cfg } = fresh(t);
  fs.rmSync(cfg.sessionDir, { recursive: true, force: true });
  const db = openReviewDb(cfg);
  const res = syncSessions(cfg, db);
  assert.equal(res.total, 0);
  assert.equal(res.parsed, 0);
});

test("annotations round-trip and survive a re-sync", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  const file = putSession(cfg, "run-1", "sess-happy", fixture("happy-session.jsonl"));
  syncSessions(cfg, db);

  const session = annotateSession(db, "sess-happy", { rating: 8, notes: "solid" });
  assert.equal(session.rating, 8);
  assert.equal(session.reviewed, true);
  const item = annotateItem(db, "sess-happy", "a1:2", { rating: 9, tags: ["good", "bogus"], note: "nice tool" });
  assert.deepEqual(item.annotation.tags, ["good"]);
  assert.equal(item.annotation.rating, 9);

  // mark-reviewed-only leaves the rating null
  const reviewedOnly = annotateSession(db, "sess-happy", { reviewed: true });
  assert.equal(reviewedOnly.rating, 8); // COALESCE keeps the earlier score

  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  syncSessions(cfg, db);
  const got = getSession(db, "sess-happy");
  assert.equal(got.session.rating, 8);
  const tool = got.items.find((i) => i.id === "a1:2");
  assert.equal(tool.annotation.rating, 9);
  assert.deepEqual(tool.annotation.tags, ["good"]);
});

test("mark-reviewed-only on an unrated session leaves rating null", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  putSession(cfg, "run-1", "sess-happy", fixture("happy-session.jsonl"));
  syncSessions(cfg, db);
  const s = annotateSession(db, "sess-happy", { reviewed: true });
  assert.equal(s.rating, null);
  assert.equal(s.reviewed, true);
  assert.equal(stats(db).needsReview, 0);
});

test("invalid ratings are rejected before writing", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  putSession(cfg, "run-1", "sess-happy", fixture("happy-session.jsonl"));
  syncSessions(cfg, db);
  assert.throws(() => annotateSession(db, "sess-happy", { rating: 0 }), RangeError);
  assert.throws(() => annotateSession(db, "sess-happy", { rating: 11 }), RangeError);
  assert.throws(() => annotateItem(db, "sess-happy", "a1", { rating: "abc" }), RangeError);
  assert.equal(annotateItem(db, "sess-happy", "nope", { rating: 1 }), null);
});

test("buildTree: header parentSession nests child; parent_run_id fallback; orphans root", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  const parentFile = putSession(cfg, "run-parent", "sess-parent", fixture("happy-session.jsonl").replace(/sess-happy/g, "sess-parent"));
  const childText = fixture("child-session.jsonl").replace(
    "/home/x/.config/dude2/sessions/run-parent/2026-11-30T09-00-00-000Z_sess-parent.jsonl",
    parentFile,
  );
  putSession(cfg, "run-child", "sess-child", childText);
  putSession(cfg, "run-other", "sess-other", fixture("happy-session.jsonl").replace(/sess-happy/g, "sess-other"));
  syncSessions(cfg, db);

  const tree = buildTree(db);
  const root = tree.find((n) => n.session.sessionId === "sess-parent");
  assert.ok(root);
  assert.deepEqual(root.children.map((c) => c.session.sessionId), ["sess-child"]);
  assert.ok(tree.some((n) => n.session.sessionId === "sess-other"));

  // parent_run_id fallback: log index says run-grandchild's parent is run-parent
  const logDb = openLogIndex(cfg);
  recordRunStart(cfg, logDb, { runId: "run-fallback", parentRunId: "run-parent" });
  const f = putSession(cfg, "run-fallback", "sess-fallback", fixture("happy-session.jsonl").replace(/sess-happy/g, "sess-fallback"));
  syncSessions(cfg, db);
  const parent = buildTree(db).find((n) => n.session.sessionId === "sess-parent");
  assert.ok(parent.children.some((c) => c.session.sessionId === "sess-fallback"));
});

test("overview returns one list + compact tree + stats payload", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  const parentFile = putSession(cfg, "run-parent", "sess-parent", fixture("happy-session.jsonl").replace(/sess-happy/g, "sess-parent"));
  const childText = fixture("child-session.jsonl").replace(
    "/home/x/.config/dude2/sessions/run-parent/2026-11-30T09-00-00-000Z_sess-parent.jsonl",
    parentFile,
  );
  putSession(cfg, "run-child", "sess-child", childText);
  syncSessions(cfg, db);

  const data = overview(db);
  assert.equal(data.sessions.length, 2);
  assert.equal(data.stats.sessions, 2);
  const root = data.tree.find((n) => n.id === "sess-parent");
  assert.ok(root);
  assert.deepEqual(root.children.map((c) => c.id), ["sess-child"]);
  assert.equal(root.session, undefined, "overview tree is compact refs");
  assert.deepEqual(buildTreeRefs(db)[0].id, "sess-parent");
  // the reviewer derives version pills/filters + per-node session lookups from
  // the single /api/overview response, so it must carry the same shape as
  // /api/sessions (regression: the batch-load switch dropped renderVersionOptions).
  for (const session of data.sessions) {
    assert.equal(typeof session.sessionId, "string");
    assert.ok(Array.isArray(session.dudeVersions));
  }

  // streaming rows use the same tree order + depths the browser paints
  const streamed = overviewRows(db);
  assert.deepEqual(
    streamed.rows.map((r) => [r.session.sessionId, r.depth]),
    [
      ["sess-parent", 0],
      ["sess-child", 1],
    ],
  );
  assert.deepEqual(streamed.sessions.map((s) => s.sessionId), data.sessions.map((s) => s.sessionId));
  assert.deepEqual(streamed.tree, data.tree);
  assert.deepEqual(streamed.stats, data.stats);
});

test("v1 import is on by default, labeled v1, read-only, and disableable", (t) => {
  const { root, cfg } = fresh(t);
  const v1Dir = path.join(root, ".config/dude/sessions");
  fs.mkdirSync(v1Dir, { recursive: true });
  const v1File = path.join(v1Dir, "2026-11-01T10-00-00-000Z_sess-v1.jsonl");
  fs.writeFileSync(v1File, fixture("happy-session.jsonl").replace(/sess-happy/g, "sess-v1"));
  assert.deepEqual(cfg.reviewExtraSessionDirs, [v1Dir]); // amendment: on by default

  const before = fs.statSync(v1File);
  const db = openReviewDb(cfg);
  syncSessions(cfg, db);
  const v1 = listSessions(db).find((s) => s.source === "v1");
  assert.ok(v1, "v1 session imported by default");
  assert.equal(v1.sessionId, "sess-v1");
  const after = fs.statSync(v1File);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);

  // empty env disables v1 import
  const disabled = { ...cfg, reviewExtraSessionDirs: [] };
  const db2 = openReviewDb({ ...cfg, reviewDb: path.join(root, "review2.db") });
  syncSessions(disabled, db2);
  assert.equal(listSessions(db2).some((s) => s.source === "v1"), false);
});

test("mirrorToRunLogs is best-effort and updates a matching run", (t) => {
  const { cfg } = fresh(t);
  cfg.logIndexDb = path.join(cfg.logDir, "index.db");
  const logDb = openLogIndex(cfg);
  recordRunStart(cfg, logDb, { runId: "run-1" });
  const db = openReviewDb(cfg);
  putSession(cfg, "run-1", "sess-happy", fixture("happy-session.jsonl"));
  syncSessions(cfg, db);
  const s = annotateSession(db, "sess-happy", { rating: 7, notes: "mirror me" }, { cfg });
  assert.equal(s.rating, 7);
  const row = logDb.prepare("SELECT rating, annotation FROM runs WHERE run_id = ?").get("run-1");
  assert.equal(row.rating, 7);
  assert.equal(row.annotation, "mirror me");
  // missing log db never throws
  assert.equal(mirrorToRunLogs({ logIndexDb: path.join(t.name, "nope", "x.db") }, s), false);
});

test("progress saves resume position + monotonic meter, survives re-sync", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  const file = putSession(cfg, "run-1", "sess-happy", fixture("happy-session.jsonl"));
  syncSessions(cfg, db);

  const saved = saveProgress(db, "sess-happy", { index: 2, itemId: "a1:2" });
  assert.equal(saved.progress.index, 2);
  assert.equal(saved.progress.itemId, "a1:2");
  assert.equal(saved.progress.maxIndex, 2);
  assert.equal(saved.progress.total, 4);
  assert.equal(saved.progress.percent, 75);

  // swiping back changes the resume point but not the progress meter
  const back = saveProgress(db, "sess-happy", { index: 1, itemId: "a1" });
  assert.equal(back.progress.index, 1);
  assert.equal(back.progress.maxIndex, 2);
  assert.equal(back.progress.percent, 75);

  // index out of range is clamped to the current item count
  assert.equal(saveProgress(db, "sess-happy", { index: 99 }).progress.index, 3);
  assert.throws(() => saveProgress(db, "sess-happy", { index: -1 }), RangeError);
  assert.equal(saveProgress(db, "nope", { index: 0 }), null);

  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  syncSessions(cfg, db);
  const got = getSession(db, "sess-happy");
  assert.equal(got.session.progress.index, 3);
  assert.equal(got.session.progress.maxIndex, 3);
  assert.equal(got.session.itemCount, 4);
});
