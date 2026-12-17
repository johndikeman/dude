/**
 * dude2 workspace pool (phase 1 parallel play).
 *
 * every dispatched run reserves a workspace dir; the reservation is recorded
 * in the queue sqlite db (crash-safe bookkeeping, same as queue/registry).
 * a run gets its own DUDE_WORKING_DIR, so parallel runs no longer share one
 * global checkout.
 *
 * states:
 *   reserved — a live run owns it
 *   free     — clean, safe to hand to the next run
 *   dirty    — released after an abnormal exit, or reaped after a crash.
 *              never auto-reused; quarantine + inspect (or reset explicitly).
 *
 * the pool deliberately does NOT try to hard-isolate the agent (see the
 * phase 1 research doc): a run can still cd .. or edit the vault. this is
 * folder isolation + atomic reservation, not a container.
 *
 * all helpers are fs/db injectable so tests run against temp dirs.
 */

import fs from "fs";
import path from "path";

/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {typeof import("node:fs")} FsModule */
/** @typedef {Record<string, import("node:sqlite").SQLOutputValue>} SqlRow */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'free',
  run_id TEXT,
  reserved_at TEXT,
  released_at TEXT,
  last_used_at TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_workspaces_state ON workspaces(state);
CREATE INDEX IF NOT EXISTS idx_workspaces_run ON workspaces(run_id);
`;

/**
 * @typedef {{ id: number, path: string, state: string, runId: string|null,
 *   reservedAt: string|null, releasedAt: string|null,
 *   lastUsedAt: string|null, dirty: boolean, note: string|null }} Workspace
 */

/** create/migrate the pool table on the queue db connection.
 * @param {DatabaseSync} db
 */
export function ensureWorkspaceTable(db) {
  db.exec(SCHEMA);
  return db;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {SqlRow|null|undefined} row
 * @returns {Workspace|null}
 */
function shape(row) {
  if (!row) return null;
  const str = (v) => (v == null ? null : String(v));
  return {
    id: Number(row.id),
    path: String(row.path),
    state: String(row.state),
    runId: str(row.run_id),
    reservedAt: str(row.reserved_at),
    releasedAt: str(row.released_at),
    lastUsedAt: str(row.last_used_at),
    dirty: Boolean(row.dirty),
    note: str(row.note),
  };
}

/**
 * @template T
 * @param {DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
function inTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}

/** next unused slot name under root (`slot-1`, `slot-2`, ...).
 * @param {DatabaseSync} db
 * @param {string} root
 * @param {typeof fs} fsMod
 */
function nextSlotPath(db, root, fsMod) {
  const rows = db.prepare("SELECT path FROM workspaces").all();
  let max = 0;
  for (const row of rows) {
    const m = /^slot-(\d+)$/.exec(path.basename(String(row.path)));
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = max + 1;
  // rows can be missing after a manual db reset; never reuse an existing dir
  for (;;) {
    const candidate = path.join(root, `slot-${n}`);
    if (!fsMod.existsSync(candidate)) return candidate;
    n++;
  }
}

/**
 * reserve a workspace for a run. runId is the only key: each execution gets
 * one slot, and a slot is only ever owned by the runId that reserved it.
 * returns { id, path, reused }.
 *
 * idempotent: reserving the same runId twice returns its existing slot.
 */
/**
 * @param {DatabaseSync} db
 * @param {{ root: string, runId: string, fsMod?: FsModule }} arg1
 * @returns {Workspace & {reused:boolean}}
 */
export function reserveWorkspace(db, { root, runId, fsMod = fs }) {
  if (!root) throw new Error("reserveWorkspace: root is required");
  if (!runId) throw new Error("reserveWorkspace: runId is required");
  ensureWorkspaceTable(db);
  fsMod.mkdirSync(root, { recursive: true });

  return inTransaction(db, () => {
    const existing = shape(db.prepare("SELECT * FROM workspaces WHERE run_id = ? AND state = 'reserved'").get(runId));
    if (existing) return { .../** @type {Workspace} */ (existing), reused: false };

    const reusable = shape(
      db
        .prepare(
          "SELECT * FROM workspaces WHERE state = 'free' AND dirty = 0 ORDER BY COALESCE(last_used_at, '') ASC, id ASC LIMIT 1",
        )
        .get(),
    );

    const ts = nowIso();
    let row;
    if (reusable) {
      // the db row can outlive a manually-cleaned pool dir; recreate it
      fsMod.mkdirSync(reusable.path, { recursive: true });
      db.prepare(
        "UPDATE workspaces SET state = 'reserved', run_id = ?, reserved_at = ?, released_at = NULL, note = NULL WHERE id = ?",
      ).run(runId, ts, reusable.id);
      row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(reusable.id);
    } else {
      const slot = nextSlotPath(db, root, fsMod);
      fsMod.mkdirSync(slot, { recursive: true });
      const res = db.prepare(
        "INSERT INTO workspaces (path, state, run_id, reserved_at, last_used_at, dirty) VALUES (?, 'reserved', ?, ?, ?, 0)",
      ).run(slot, runId, ts, ts);
      row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(Number(res.lastInsertRowid));
    }
    return { .../** @type {Workspace} */ (shape(row)), reused: Boolean(reusable) };
  });
}

/**
 * release the slot reserved by `runId`. exit 0 (or the temporary lock-skip
 * 75, where the run never touched the dir) returns it to the pool; anything
 * else marks it dirty/quarantined.
 */
/**
 * @param {DatabaseSync} db
 * @param {{ runId: string, exitCode?: number, note?: string|null, fsMod?: FsModule }} arg1
 * @returns {Workspace|null}
 */
export function releaseWorkspace(db, { runId, exitCode = 0, note = null }) {
  if (!runId) return null;
  ensureWorkspaceTable(db);
  return inTransaction(db, () => {
    const row = shape(
      db.prepare("SELECT * FROM workspaces WHERE run_id = ? AND state = 'reserved' ORDER BY id DESC LIMIT 1").get(runId),
    );
    if (!row) return null;
    const clean = exitCode === 0 || exitCode === 75;
    const ts = nowIso();
    db.prepare(
      `UPDATE workspaces
       SET state = ?, dirty = ?, run_id = NULL, released_at = ?, last_used_at = ?, note = ?
       WHERE id = ?`,
    ).run(
      clean ? "free" : "dirty",
      clean ? 0 : 1,
      ts,
      ts,
      note ?? (clean ? null : `abnormal exit ${exitCode}`),
      row.id,
    );
    return shape(db.prepare("SELECT * FROM workspaces WHERE id = ?").get(row.id));
  });
}

/**
 * crash recovery slot still reserved by a run the caller says is dead
 * becomes dirty (we cannot know whether mid-write state is safe to reuse).
 * called on dispatcher startup and periodically; returns the reaped count.
 */
/**
 * @param {DatabaseSync} db
 * @param {{ isRunAlive?: (runId: string) => boolean }} [arg1]
 * @returns {number}
 */
export function reapWorkspaces(db, { isRunAlive = () => false } = {}) {
  ensureWorkspaceTable(db);
  return inTransaction(db, () => {
    const rows = db.prepare("SELECT * FROM workspaces WHERE state = 'reserved'").all();
    let count = 0;
    for (const raw of rows) {
      const row = shape(raw);
      if (!row) continue;
      let alive = false;
      try { alive = row.runId ? isRunAlive(row.runId) : false; } catch { alive = false; }
      if (alive) continue;
      const ts = nowIso();
      db.prepare(
        "UPDATE workspaces SET state = 'dirty', dirty = 1, released_at = ?, last_used_at = ?, note = ? WHERE id = ?",
      ).run(ts, ts, "reaped: run no longer live", row.id);
      count++;
    }
    return count;
  });
}

/** the slot currently reserved by a run, or null. */
/**
 * @param {DatabaseSync} db
 * @param {string} runId
 * @returns {Workspace|null}
 */
export function workspaceForRun(db, runId) {
  ensureWorkspaceTable(db);
  const row = shape(
    db.prepare("SELECT * FROM workspaces WHERE run_id = ? AND state = 'reserved' ORDER BY id DESC LIMIT 1").get(runId),
  );
  return row;
}

/** inspect the whole pool (tests / ops). */
/**
 * @returns {Workspace[]}
 */
export function listWorkspaces(db) {
  ensureWorkspaceTable(db);
  return db.prepare("SELECT * FROM workspaces ORDER BY id ASC").all().map(shape);
}
