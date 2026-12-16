/**
 * workspace pool tests: atomic-style reserve/release in sqlite, dirty
 * quarantine on abnormal exits, crash reaping. runId is the only key.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import {
  ensureWorkspaceTable,
  reserveWorkspace,
  releaseWorkspace,
  reapWorkspaces,
  workspaceForRun,
  listWorkspaces,
} from "./../src/dude2/workspaces.js";

function fresh(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-ws-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(root, "queue.db"));
  ensureWorkspaceTable(db);
  return { root, pool: path.join(root, "workspaces"), db };
}

test("reserve creates slot-1 and a real dir; release(0) makes it free", (t) => {
  const { pool, db } = fresh(t);
  const ws = reserveWorkspace(db, { root: pool, runId: "run-a" });
  assert.equal(ws.state, "reserved");
  assert.equal(ws.runId, "run-a");
  assert.equal(ws.path, path.join(pool, "slot-1"));
  assert.ok(fs.existsSync(ws.path));
  assert.equal(workspaceForRun(db, "run-a").path, ws.path);

  const released = releaseWorkspace(db, { runId: "run-a", exitCode: 0 });
  assert.equal(released.state, "free");
  assert.equal(released.dirty, false);
  assert.equal(workspaceForRun(db, "run-a"), null);
});

test("pool reuses a clean free slot, never a dirty one", (t) => {
  const { pool, db } = fresh(t);
  reserveWorkspace(db, { root: pool, runId: "run-a" });
  releaseWorkspace(db, { runId: "run-a", exitCode: 0 });

  const b = reserveWorkspace(db, { root: pool, runId: "run-b" });
  assert.equal(b.path, path.join(pool, "slot-1"), "clean slot is reused");
  assert.equal(b.reused, true);

  releaseWorkspace(db, { runId: "run-b", exitCode: 1 });
  const c = reserveWorkspace(db, { root: pool, runId: "run-c" });
  assert.equal(c.path, path.join(pool, "slot-2"), "dirty slot is quarantined");
});

test("reserving the same runId twice is idempotent", (t) => {
  const { pool, db } = fresh(t);
  const a = reserveWorkspace(db, { root: pool, runId: "run-a" });
  const b = reserveWorkspace(db, { root: pool, runId: "run-a" });
  assert.equal(a.path, b.path);
  assert.equal(listWorkspaces(db).length, 1);
});

test("distinct runIds always get distinct live slots", (t) => {
  const { pool, db } = fresh(t);
  const a = reserveWorkspace(db, { root: pool, runId: "run-a" });
  const b = reserveWorkspace(db, { root: pool, runId: "run-b" });
  assert.notEqual(a.path, b.path);
  assert.equal(workspaceForRun(db, "run-a").path, a.path);
  assert.equal(workspaceForRun(db, "run-b").path, b.path);
  assert.equal(listWorkspaces(db).filter((w) => w.state === "reserved").length, 2);
});

test("reapWorkspaces turns a dead run's reservation dirty", (t) => {
  const { pool, db } = fresh(t);
  reserveWorkspace(db, { root: pool, runId: "run-live" });
  reserveWorkspace(db, { root: pool, runId: "run-dead" });
  const n = reapWorkspaces(db, { isRunAlive: (id) => id === "run-live" });
  assert.equal(n, 1);
  assert.equal(workspaceForRun(db, "run-live")?.runId, "run-live");
  assert.equal(workspaceForRun(db, "run-dead"), null);
  const dead = listWorkspaces(db).find((w) => w.note?.includes("no longer live"));
  assert.equal(dead.state, "dirty");
  assert.equal(dead.dirty, true);
});

test("dispatcher spawn gets a reserved workspace and releases it on exit", async (t) => {
  const { root, pool } = fresh(t);
  const { enqueue, claimNext, openQueue } = await import("./../src/dude2/queue.js");
  const { loadConfig } = await import("./../src/dude2/config.js");
  const { createDispatcher } = await import("./../src/dude2/dispatcher.js");
  const cfg = loadConfig({ HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") });
  fs.mkdirSync(cfg.configDir, { recursive: true });
  const queueDb = openQueue(cfg.queueDb);
  enqueue(queueDb, { source: "discord", type: "prompt", context: "do it", channelId: "thread-w" });
  const entry = claimNext(queueDb);
  let seen = null;
  const dispatcher = createDispatcher({
    config: { ...cfg, workspacesDir: pool },
    db: queueDb,
    spawnRunImpl: (inv) => {
      seen = inv;
      return { exitCode: 0, signalCode: null, finished: false, stdout: null, stderr: null, pid: null };
    },
  });
  const spawned = dispatcher.spawnRun({ ...entry });
  assert.ok(spawned);
  assert.match(seen.env.DUDE_WORKING_DIR, /workspaces[/\\]slot-1$/);
  assert.equal(seen.env.DUDE2_WORKSPACE, seen.env.DUDE_WORKING_DIR);
  assert.equal(workspaceForRun(queueDb, spawned.runId).state, "reserved");
  dispatcher.reapFinished();
  const slot = listWorkspaces(queueDb)[0];
  assert.equal(slot.state, "free");
  assert.equal(slot.runId, null);
});
