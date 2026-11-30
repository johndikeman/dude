/**
 * real parent/child lineage unit tests — queue column, spawn_run drop,
 * run-executor env, pi session create options, run-log migration.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import { openQueue, normalizeInput, enqueue, peekNext } from "../src/dude2/queue.js";
import { fileSpawnRun } from "../src/dude2/api-extension.js";
import {
  buildRunInvocation,
  resolveParentSessionFile,
  sessionCreateOptions,
} from "../src/dude2/run-executor.js";
import { openLogIndex, recordRunStart, listRuns } from "../src/dude2/logging.js";
import { loadConfig } from "../src/dude2/config.js";

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-lineage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("queue: pre-parent db migrates in place; parentRunId persists and shapes", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "queue.db");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE queue (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, type TEXT NOT NULL, context TEXT, run_id TEXT, dedupe_key TEXT, channel_id TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, claimed_at TEXT, completed_at TEXT, result TEXT)");
  old.close();
  const db = openQueue(file);
  const cols = db.prepare("PRAGMA table_info(queue)").all().map((c) => c.name);
  assert.ok(cols.includes("parent_run_id"));
  enqueue(db, { source: "file-drop", context: "child", parentRunId: "run-parent" });
  assert.equal(peekNext(db).parentRunId, "run-parent");
  assert.equal(normalizeInput({ source: "api", parentRunId: "x" }).parentRunId, "x");
  assert.equal(normalizeInput({ source: "api" }).parentRunId, null);
});

test("fileSpawnRun records the calling run as parentRunId (inside a run only)", (t) => {
  const dir = tmp(t);
  const inside = fileSpawnRun(dir, { purpose: "eng-orchestrator", context: "stage: test" }, fs, { DUDE2_RUN_ID: "run-parent" });
  assert.equal(JSON.parse(fs.readFileSync(inside.file, "utf8")).parentRunId, "run-parent");
  const outside = fileSpawnRun(dir, { context: "plain" }, fs, {});
  assert.equal(JSON.parse(fs.readFileSync(outside.file, "utf8")).parentRunId, undefined);
});

test("resolveParentSessionFile: newest mtime, undefined when missing", (t) => {
  const root = tmp(t);
  const cfg = { sessionDir: path.join(root, "sessions") };
  const dir = path.join(cfg.sessionDir, "run-parent");
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, "2026-01-01_a.jsonl");
  const b = path.join(dir, "2026-01-02_b.jsonl");
  fs.writeFileSync(a, "{}\n");
  fs.writeFileSync(b, "{}\n");
  const old = new Date("2026-01-01T00:00:00Z");
  const newer = new Date("2026-01-02T00:00:00Z");
  fs.utimesSync(a, old, old);
  fs.utimesSync(b, newer, newer);
  assert.equal(resolveParentSessionFile(cfg, "run-parent"), b);
  assert.equal(resolveParentSessionFile(cfg, "run-missing"), undefined);
  assert.equal(resolveParentSessionFile(cfg, null), undefined);
});

test("buildRunInvocation carries DUDE2_PARENT_RUN_ID and resolvable parent session", (t) => {
  const root = tmp(t);
  const cfg = { ...loadConfig({ HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") }), runImpl: "/tmp/stub.mjs" };
  const dir = path.join(cfg.sessionDir, "run-parent");
  fs.mkdirSync(dir, { recursive: true });
  const sessionFile = path.join(dir, "2026-01-01_parent.jsonl");
  fs.writeFileSync(sessionFile, "{}\n");

  const inv = buildRunInvocation(cfg, {
    id: 1,
    source: "file-drop",
    type: "purpose",
    context: "purpose: eng-orchestrator\nstage=test",
    runId: "run-child",
    parentRunId: "run-parent",
  });
  assert.equal(inv.env.DUDE2_PARENT_RUN_ID, "run-parent");
  assert.equal(inv.env.DUDE2_PARENT_SESSION, sessionFile);

  // unresolvable parent run: env id still set, no session path
  const inv2 = buildRunInvocation(cfg, {
    id: 2, source: "file-drop", type: "prompt", context: "x", runId: "run-child2", parentRunId: "run-gone",
  });
  assert.equal(inv2.env.DUDE2_PARENT_RUN_ID, "run-gone");
  assert.equal(inv2.env.DUDE2_PARENT_SESSION, undefined);

  // no parent: neither env var
  const inv3 = buildRunInvocation(cfg, { id: 3, source: "discord", type: "prompt", context: "x", runId: "run-root" });
  assert.equal(inv3.env.DUDE2_PARENT_RUN_ID, undefined);
  assert.equal(inv3.env.DUDE2_PARENT_SESSION, undefined);
});

test("sessionCreateOptions wires pi parentSession (and empty when absent)", () => {
  assert.deepEqual(sessionCreateOptions({ DUDE2_PARENT_SESSION: "/x/parent.jsonl" }), {
    parentSession: "/x/parent.jsonl",
  });
  assert.deepEqual(sessionCreateOptions({}), {});
});

test("logging: runs migration + recordRunStart parent columns", (t) => {
  const root = tmp(t);
  const cfg = loadConfig({ HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") });
  const file = path.join(root, "old-index.db");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE runs (run_id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, exit_code INTEGER, purpose TEXT, session_file TEXT)");
  old.close();
  const db = openLogIndex(cfg, file);
  const cols = db.prepare("PRAGMA table_info(runs)").all().map((c) => c.name);
  assert.ok(cols.includes("parent_run_id"));
  assert.ok(cols.includes("parent_session_id"));
  recordRunStart(cfg, db, { runId: "run-child", parentRunId: "run-parent", parentSessionId: "sess-parent" });
  const row = listRuns(db)[0];
  assert.equal(row.parent_run_id, "run-parent");
  assert.equal(row.parent_session_id, "sess-parent");
});
