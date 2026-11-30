/**
 * tests for the lock-skip retry path: a spawned run that exits 75 because
 * the parent still holds the agent lock must be requeued (not completed),
 * with a retry cap so a permanently blocked entry fails loudly.
 *
 * incident 2026-11-29: the gather orchestrator spawned the testing-design
 * stage run ~6s before it released the lock. the child exited 75, the
 * dispatcher marked the queue entry "done", and the stage silently vanished.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { openQueue, enqueue, peekNext, claimNext } from "./../src/dude2/queue.js";
import { createDispatcher } from "./../src/dude2/dispatcher.js";
import { loadConfig, assertIsolation } from "./../src/dude2/config.js";
import { readState } from "./../src/dude2/registry.js";

function freshEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") };
  const cfg = loadConfig(env);
  assertIsolation(cfg);
  fs.mkdirSync(cfg.configDir, { recursive: true });
  fs.mkdirSync(cfg.sessionDir, { recursive: true });
  return { root, cfg };
}

/** fake child that looks exited to reapFinished without spawning anything. */
function fakeExitedChild(exitCode) {
  return { exitCode, signalCode: null, finished: false, stdout: null, stderr: null, pid: null };
}

test("lock-skipped run (exit 75) is requeued, not completed", (t) => {
  const { cfg } = freshEnv(t);
  const db = openQueue(cfg.queueDb);
  enqueue(db, { source: "file-drop", type: "purpose", context: "purpose: eng-orchestrator\nstage: testing-design" });
  const entry = claimNext(db);
  const child = fakeExitedChild(75);
  const dispatcher = createDispatcher({
    config: { ...cfg, maxQueueRetries: 5 },
    db,
    spawnRunImpl: () => child,
  });
  const spawned = dispatcher.spawnRun({ ...entry });
  assert.ok(spawned);
  dispatcher.reapFinished();

  // queue row is back to pending with a retry count, not done
  const row = db.prepare("SELECT status, retry_count, result FROM queue WHERE id = ?").get(entry.id);
  assert.equal(row.status, "pending");
  assert.equal(row.retry_count, 1);
  assert.match(row.result, /agent lock/i);
  // registry run is marked failed, not "running" (presence must not stick)
  const run = readState(cfg.agentsStateFile).runs.find((r) => r.runId === spawned.runId);
  assert.equal(run.status, "failed");
  assert.equal(run.exitCode, 75);
});

test("lock-skipped run gives up after maxQueueRetries", (t) => {
  const { cfg } = freshEnv(t);
  const db = openQueue(cfg.queueDb);
  enqueue(db, { source: "file-drop", type: "purpose", context: "purpose: eng-orchestrator" });
  const entry = claimNext(db);
  db.prepare("UPDATE queue SET retry_count = 2 WHERE id = ?").run(entry.id);
  const child = fakeExitedChild(75);
  const dispatcher = createDispatcher({
    config: { ...cfg, maxQueueRetries: 2 },
    db,
    spawnRunImpl: () => child,
  });
  dispatcher.spawnRun({ ...entry });
  dispatcher.reapFinished();
  const row = db.prepare("SELECT status, retry_count, result FROM queue WHERE id = ?").get(entry.id);
  assert.equal(row.status, "done");
  assert.equal(row.retry_count, 3);
  assert.match(row.result, /after 3 retries/i);
});

test("non-75 exit completes normally (no requeue)", (t) => {
  const { cfg } = freshEnv(t);
  const db = openQueue(cfg.queueDb);
  enqueue(db, { source: "discord", type: "prompt", context: "hi" });
  const entry = claimNext(db);
  const child = fakeExitedChild(0);
  const dispatcher = createDispatcher({ config: cfg, db, spawnRunImpl: () => child });
  dispatcher.spawnRun({ ...entry });
  dispatcher.reapFinished();
  const row = db.prepare("SELECT status, retry_count FROM queue WHERE id = ?").get(entry.id);
  assert.equal(row.status, "done");
  assert.equal(row.retry_count, 0);
});
