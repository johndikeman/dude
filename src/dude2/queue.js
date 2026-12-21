/**
 * dude2 input queue — the generic dispatch layer.
 *
 * every input source (discord message, wait-runner one-shot, file drop
 * like v1's pending-stage.json, api call from another run) normalizes to
 * a single queue entry:
 *
 *   { id, source, type, context, runId?, createdAt, status }
 *
 * stored in sqlite (node:sqlite, node >=22.5) so the dispatcher gets
 * crash-safe bookkeeping for free. db path is injectable (nix rule).
 */

import { DatabaseSync } from "node:sqlite";
import crypto from "crypto";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  context TEXT,
  run_id TEXT,
  dedupe_key TEXT,
  channel_id TEXT,
  author TEXT,
  trigger_text TEXT,
  args TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  parent_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  completed_at TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_queue_status ON queue(status);
`;

const VALID_SOURCES = ["discord", "wait-runner", "file-drop", "file-watch", "schedule", "api"];
const VALID_TYPES = ["prompt", "purpose", "callback"];

/**
 * a normalized queue entry (see `shape()` / `normalizeInput()`).
 * @typedef {Object} QueueEntry
 * @property {number} [id]
 * @property {string} source
 * @property {string} type
 * @property {string|null} context
 * @property {string|null} runId
 * @property {string|null} dedupeKey
 * @property {string|null} channelId
 * @property {string|null} author
 * @property {string|null} parentRunId
 * @property {string|null} trigger
 * @property {string[]} args
 * @property {string} status
 * @property {number} retryCount
 * @property {string} createdAt
 */

/**
 * normalize a raw input into a queue entry shape. throws on garbage so
 * bad inputs are loud, not silently dropped.
 * @param {import('../types.js').QueueInput} input
 * @returns {{source:string, type:string, context:string|null, runId:string|null, dedupeKey:string|null, channelId:string|null, author:string|null, parentRunId:string|null, trigger:string|null, args:string[]}}
 */
export function normalizeInput(input) {
  if (!input || typeof input !== "object") {
    throw new Error("queue input must be an object");
  }
  if (!VALID_SOURCES.includes(input.source)) {
    throw new Error(`invalid source "${input.source}" (valid: ${VALID_SOURCES.join(", ")})`);
  }
  const type = input.type || "prompt";
  if (!VALID_TYPES.includes(type)) {
    throw new Error(`invalid type "${type}" (valid: ${VALID_TYPES.join(", ")})`);
  }
  let context = input.context ?? null;
  if (context != null && typeof context !== "string") {
    // objects/arrays render as "key: value" lines (same convention as the
    // v1 wait runner's normalizeContext)
    context = Object.entries(/** @type {Record<string, unknown>} */ (context))
      .filter(/**
       */
      ([, v]) => v != null && v !== "")
      .map(/**
       */
      ([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join("\n") || null;
  }
  const trigger = input.trigger ?? null;
  if (trigger != null && typeof trigger !== "string") {
    throw new Error("queue input trigger must be a string when provided");
  }
  if (input.args != null && !(Array.isArray(input.args) && input.args.every(/**
   */
  (a) => typeof a === "string"))) {
    throw new Error("queue input args must be an array of strings when provided");
  }
  const author = input.author == null ? null : String(input.author).trim() || null;
  return {
    source: input.source,
    type,
    context,
    runId: input.runId ?? null,
    dedupeKey: input.dedupeKey ?? null,
    channelId: input.channelId ?? null,
    author,
    parentRunId: input.parentRunId ?? null,
    trigger: trigger ? trigger.trim() || null : null,
    args: Array.isArray(input.args) ? input.args : [],
  };
}

/** open (and migrate) the queue db. path injectable for tests.
 * @param {string} dbPath
 * @returns {import('node:sqlite').DatabaseSync}
 */
export function openQueue(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  // migrate pre-trigger databases in place (CREATE TABLE IF NOT EXISTS does
  // not add columns to an existing table)
  const cols = db.prepare("PRAGMA table_info(queue)").all().map(/**
   */
  (c) => c.name);
  if (!cols.includes("trigger_text")) {
    db.exec("ALTER TABLE queue ADD COLUMN trigger_text TEXT");
  }
  if (!cols.includes("args")) {
    db.exec("ALTER TABLE queue ADD COLUMN args TEXT");
  }
  if (!cols.includes("retry_count")) {
    db.exec("ALTER TABLE queue ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!cols.includes("parent_run_id")) {
    db.exec("ALTER TABLE queue ADD COLUMN parent_run_id TEXT");
  }
  if (!cols.includes("author")) {
    db.exec("ALTER TABLE queue ADD COLUMN author TEXT");
  }
  return db;
}

/**
 * enqueue one normalized input. dedupeKey entries collapse: if a pending
 * entry with the same key exists, returns its id instead of duplicating.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('../types.js').QueueInput} input
 */
export function enqueue(db, input) {
  const e = normalizeInput(input);
  if (e.dedupeKey) {
    const existing = db
      .prepare("SELECT id FROM queue WHERE dedupe_key = ? AND status = 'pending' LIMIT 1")
      .get(e.dedupeKey);
    if (existing) return { id: /** @type {{id:number}} */ (existing).id, deduped: true };
  }
  const stmt = db.prepare(
    "INSERT INTO queue (source, type, context, run_id, dedupe_key, channel_id, author, trigger_text, args, parent_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const res = stmt.run(
    e.source,
    e.type,
    e.context,
    e.runId,
    e.dedupeKey,
    e.channelId,
    e.author,
    e.trigger,
    JSON.stringify(e.args),
    e.parentRunId,
    new Date().toISOString(),
  );
  return { id: Number(res.lastInsertRowid), deduped: false };
}

/**
 * fetch one entry by id. shape includes its status/result, so the wait
 * runner can resolve whether its queued run finished cleanly.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {import('../types.js').QueueEntry|null}
 */
export function getEntry(db, id) {
  const row = db.prepare("SELECT * FROM queue WHERE id = ?").get(id);
  return row ? shape(/** @type {Record<string, unknown>} */ (row)) : null;
}

/** next pending entry, oldest first; null when empty. does not claim.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {import('../types.js').QueueEntry|null}
 */
export function peekNext(db) {
  const row = db
    .prepare("SELECT * FROM queue WHERE status = 'pending' ORDER BY id LIMIT 1")
    .get();
  return row ? shape(row) : null;
}

/** atomically claim the next pending entry (pending -> running).
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {import('../types.js').QueueEntry|null}
 */
export function claimNext(db) {
  const row = db
    .prepare("SELECT * FROM queue WHERE status = 'pending' ORDER BY id LIMIT 1")
    .get();
  if (!row) return null;
  db.prepare("UPDATE queue SET status = 'running', claimed_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    row.id,
  );
  return shape({ .../** @type {Record<string, unknown>} */ (row), status: "running" });
}

/** mark an entry done with an optional result summary (string or object).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {string|Record<string, unknown>|null} [result]
 */
export function complete(db, id, result = null) {
  db.prepare("UPDATE queue SET status = 'done', completed_at = ?, result = ? WHERE id = ?").run(
    new Date().toISOString(),
    result == null ? null : typeof result === "string" ? result : JSON.stringify(result),
    id,
  );
}

/** mark an entry failed but keep it inspectable (not re-queued by default).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {unknown} error
 */
export function fail(db, id, error) {
  db.prepare("UPDATE queue SET status = 'failed', completed_at = ?, result = ? WHERE id = ?").run(
    new Date().toISOString(),
    String(error).slice(0, 4000),
    id,
  );
}

/** requeue a claimed/failed entry back to pending (dispatcher retry).
 * increments retry_count so the dispatcher can cap retries and fail loudly
 * instead of spinning on a permanently blocked entry. returns the new count.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {string|Record<string, unknown>|null} [result]
 */
export function requeue(db, id, result = null) {
  db.prepare(
    "UPDATE queue SET status = 'pending', claimed_at = NULL, retry_count = retry_count + 1, result = COALESCE(?, result) WHERE id = ?",
  ).run(result == null ? null : String(result).slice(0, 4000), id);
  const row = db.prepare("SELECT retry_count FROM queue WHERE id = ?").get(id);
  return Number(row?.retry_count ?? 0);
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').QueueEntry}
 */
function shape(row) {
  const str = (v) => (v == null ? null : String(v));
  return {
    id: Number(row.id),
    source: String(row.source),
    type: String(row.type),
    context: str(row.context),
    runId: str(row.run_id),
    dedupeKey: str(row.dedupe_key),
    channelId: str(row.channel_id),
    author: str(row.author),
    trigger: str(row.trigger_text),
    parentRunId: str(row.parent_run_id),
    args: JSON.parse(String(row.args ?? "[]")),
    retryCount: Number(row.retry_count ?? 0),
    status: String(row.status),
    createdAt: String(row.created_at),
    result: str(row.result),
  };
}

/** deterministic dedupe key helper for callers (e.g. discord msg ids).
 * @param {string} source
 * @param {...string} parts
 */
export function dedupeKeyFor(source, ...parts) {
  return `${source}:${crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24)}`;
}

/**
 * us2.1: which run should a reply in this channel re-prompt? the most
 * recent queue entry from that channel with an assigned run. null when
 * the channel has no live run mapping.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} channelId
 * @returns {string|null}
 */
export function latestRunForChannel(db, channelId) {
  const row = db
    .prepare(
      "SELECT run_id FROM queue WHERE channel_id = ? AND run_id IS NOT NULL ORDER BY id DESC LIMIT 1",
    )
    .get(channelId);
  return row ? /** @type {{run_id:string}} */ (row).run_id : null;
}

/** mark `running` queue rows failed when their run is no longer live at
 * dispatcher startup. without this, a cgroup SIGTERM leaves orphaned rows
 * stuck in `running` forever (the incident on 2026-12-21: queue #278 was
 * still "running" hours after its gambling run was killed). rows whose
 * run id is in `liveRunIds` are adopted and left alone.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} liveRunIds
 * @param {{result?:string, excludeTriggers?:string[]}} [opts]
 * @returns {number} number of rows failed
 */
export function failOrphanedRunning(db, liveRunIds = [], { result = "orphaned: run no longer live (dispatcher restart)", excludeTriggers = [] } = {}) {
  const live = new Set(liveRunIds.filter(Boolean));
  const excluded = new Set(excludeTriggers);
  const rows = db.prepare("SELECT id, run_id, trigger_text FROM queue WHERE status = 'running'").all();
  let count = 0;
  for (const row of rows) {
    if (excluded.has(row.trigger_text == null ? null : String(row.trigger_text))) continue;
    const runId = row.run_id == null ? null : String(row.run_id);
    if (runId && live.has(runId)) continue;
    fail(db, Number(row.id), result);
    count++;
  }
  return count;
}

/**
 * find an in-flight resume entry for a session. an interrupted run can be
 * SIGTERM'd more than once during a multi-phase service restart: the first
 * recovery enqueues (and maybe starts) a resume, then the next restart kills
 * that resume too. instead of enqueuing a second resume (and a second discord
 * thread), recovery reuses this entry, keeping its channel/thread.
*/
export function findResumeForSession(db, sessionFile) {
  if (!sessionFile) return null;
  const rows = db
    .prepare(
      "SELECT * FROM queue WHERE trigger_text = ? AND status IN ('pending', 'running') ORDER BY id DESC",
    )
    .all("resume after interrupted run");
  for (const row of rows) {
    const entry = shape(row);
    const i = (entry.args ?? []).indexOf("--resume-session");
    if (i !== -1 && (entry.args ?? [])[i + 1] === sessionFile) return entry;
  }
  return null;
}

/** reset an existing resume entry so the dispatcher retries it in place.
 * keeps the queue id (and its channel/thread) but refreshes the prompt/args
 * for the newest interruption.  * db
*/
export function refreshResumeEntry(db, id, { context, args, channelId = null, runId = null }) {
  db.prepare(
    "UPDATE queue SET status = 'pending', claimed_at = NULL, context = ?, args = ?, channel_id = COALESCE(?, channel_id), run_id = COALESCE(?, run_id), retry_count = 0 WHERE id = ?",
  ).run(context ?? null, JSON.stringify(args ?? []), channelId, runId, id);
}

/** persist the spawned runId onto its queue row (survives restarts).  * db
*/
export function attachRun(db, queueId, runId) {
  db.prepare("UPDATE queue SET run_id = ? WHERE id = ?").run(runId, queueId);
}

/** persist the discord thread/channel created for a queue entry, so replies
 * in that thread still map back to the session after a dispatcher restart.  * db
*/
export function attachChannel(db, queueId, channelId) {
  db.prepare("UPDATE queue SET channel_id = ? WHERE id = ?").run(channelId, queueId);
}
