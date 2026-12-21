/**
 * session reviewer store — sqlite metadata + annotations.
 *
 * files stay the source of truth; this db only caches parsed metadata and
 * stores ratings. all paths come from dude2 config (nix rule); fs/sqlite/parse
 * are injectable for temp-dir tests. session files are NEVER opened for write.
 */

import fs from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import { parseSession, sessionSummary, fallbackTitle } from "./parse.js";
import { progressPercent, filterByHash } from "./shared.js";
import { generateTitle } from "./title.js";

// bump when parseSession/cost semantics change so cached rows are re-parsed
// even when the session file itself is unchanged.
export const PARSER_VERSION = 5;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  run_id TEXT,
  parent_session_id TEXT,
  parent_run_id TEXT,
  path TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'dude2',
  mtime REAL NOT NULL,
  size INTEGER NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  cached_at TEXT NOT NULL,
  parser_version INTEGER NOT NULL DEFAULT 0,
  dude_version TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  progress_index INTEGER,
  progress_item_id TEXT,
  progress_max_index INTEGER,
  progress_updated_at TEXT,
  rating INTEGER,
  notes TEXT,
  reviewed_at TEXT,
  title TEXT,
  title_generated INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS items (
  session_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ts TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  model TEXT,
  preview_json TEXT NOT NULL,
  PRIMARY KEY (session_id, item_id)
);
CREATE TABLE IF NOT EXISTS item_annotations (
  session_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  rating INTEGER,
  tags_json TEXT NOT NULL DEFAULT '[]',
  note TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_items_session ON items(session_id, idx);
`;

/**
 */
function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(/**
   */
  (c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

/** open (and create/migrate) the review db; returns DatabaseSync.  * cfg
*/
export function openReviewDb(cfg, { fsMod = fs, openDb = /**
 */(file) => new DatabaseSync(file) } = {}) {
  const file = cfg.reviewDb ?? path.join(cfg.configDir ?? ".", "review", "review.db");
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const db = openDb(file);
  db.exec(SCHEMA);
  ensureColumn(db, "sessions", "source", "source TEXT NOT NULL DEFAULT 'dude2'");
  ensureColumn(db, "sessions", "parser_version", "parser_version INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "dude_version", "dude_version TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "sessions", "cache_read_tokens", "cache_read_tokens INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "cache_write_tokens", "cache_write_tokens INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "parent_run_id", "parent_run_id TEXT");
  ensureColumn(db, "sessions", "item_count", "item_count INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "progress_index", "progress_index INTEGER");
  ensureColumn(db, "sessions", "progress_item_id", "progress_item_id TEXT");
  ensureColumn(db, "sessions", "progress_max_index", "progress_max_index INTEGER");
  ensureColumn(db, "sessions", "progress_updated_at", "progress_updated_at TEXT");
  ensureColumn(db, "sessions", "title", "title TEXT");
  ensureColumn(db, "sessions", "title_generated", "title_generated INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "last_used_at", "last_used_at TEXT");
  // one-time backfill for dbs created before item_count existed
  db.exec(
    `UPDATE sessions SET item_count = (
       SELECT COUNT(*) FROM items WHERE items.session_id = sessions.session_id
     ) WHERE item_count = 0 AND EXISTS (
       SELECT 1 FROM items WHERE items.session_id = sessions.session_id
     )`,
  );
  return db;
}

/**
 */
/**
 * @typedef {{path:string, runId:string|null, source:string, mtime:number, size:number}} SessionFile
 */
function scanFiles(cfg, fsMod) {
  /** @type {SessionFile[]} */
  const found = [];
  const seen = new Set();
    /**
   */
const walk = /**
 */(root, source, recursive, baseRoot = root) => {
    let names = [];
    try {
      names = fsMod.readdirSync(root);
    } catch {
      return; // missing dir is fine
    }
    for (const name of names) {
      const full = path.join(root, name);
      let stat;
      try {
        stat = fsMod.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (recursive) walk(full, source, true, baseRoot);
      } else if (name.endsWith(".jsonl") && !seen.has(full)) {
        seen.add(full);
        const rel = path.relative(baseRoot, full);
        const parts = rel.split(path.sep);
        const runId = parts.length > 1 ? parts[0] : null;
        found.push({ path: full, runId, source, mtime: stat.mtimeMs, size: stat.size });
      }
    }
  };
  if (cfg.sessionDir) walk(cfg.sessionDir, "dude2", true);
  for (const dir of cfg.reviewExtraSessionDirs ?? []) walk(dir, "v1", true);
  return found;
}

/** read parent lineage out of the run-log index, best effort.  * cfg
*/
function parentRuns(cfg, openDb) {
  const out = new Map();
  if (!cfg.logIndexDb) return out;
  let db;
  try {
    db = openDb(cfg.logIndexDb);
    const cols = db.prepare("PRAGMA table_info(runs)").all().map(/**
     */
    (c) => c.name);
    if (!cols.includes("parent_run_id")) return out;
    const rows = db.prepare("SELECT run_id, parent_run_id, parent_session_id FROM runs").all();
    for (const r of rows) out.set(r.run_id, r);
  } catch {
    /* missing log db: lineage still comes from the session header */
  }
  return out;
}

/**
 * scan + parse changed session files, upsert, prune deleted. returns
 * { parsed, skipped, pruned, total } so tests can assert no re-parse.
*/
export function syncSessions(cfg, db, { fsMod = fs, parse = parseSession, openDb = /**
 */(f) => new DatabaseSync(f) } = {}) {
  const files = scanFiles(cfg, fsMod);
  const parents = parentRuns(cfg, openDb);
  const existing = new Map(
    db.prepare("SELECT session_id, path, mtime, size, parser_version, title, title_generated, last_used_at FROM sessions").all().map(/**
     */
    (r) => [r.path, r]),
  );
  const scanned = new Set(files.map(/**
   */
  (f) => f.path));
  let parsed = 0;
  let skipped = 0;

  for (const file of files) {
    const prev = existing.get(file.path);
    if (
      prev &&
      Number(prev.mtime) === Number(file.mtime) &&
      Number(prev.size) === Number(file.size) &&
      Number(prev.parser_version) === PARSER_VERSION
    ) {
      skipped += 1;
      continue;
    }
    let text = "";
    try {
      text = fsMod.readFileSync(file.path, "utf8");
    } catch {
      continue;
    }
    let result;
    try {
      result = parse(text);
    } catch {
      continue;
    }
    if (!result?.sessionId) continue;
    const summary = sessionSummary(result);
    const lineage = file.runId ? parents.get(file.runId) : null;
    const parentSessionId = result.parentSessionId ?? lineage?.parent_session_id ?? null;
    const parentRunId = lineage?.parent_run_id ?? null;

    // a re-written file can change session id; retire the stale row
    if (prev && prev.session_id !== result.sessionId) {
      db.prepare("DELETE FROM sessions WHERE path = ?").run(file.path);
      db.prepare("DELETE FROM items WHERE session_id = ?").run(prev.session_id);
      db.prepare("DELETE FROM item_annotations WHERE session_id = ?").run(prev.session_id);
    }

    // ordering is stable across annotation/progress writes: lastUsedAt is
    // the session's endedAt, else the file mtime (never the review db).
    const lastUsedAt = summary.endedAt || new Date(file.mtime).toISOString();
    // keep a title once we have one (generated or fallback) across re-syncs
    const title = prev?.title || fallbackTitle(result, { runId: file.runId });
    const titleGenerated = Number(prev?.title_generated ?? 0);

    db.prepare(
      `INSERT INTO sessions (
        session_id, run_id, parent_session_id, parent_run_id, path, source, mtime, size,
        started_at, ended_at, cached_at, parser_version, dude_version, models_json, cost_usd,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        turns, tool_calls, errors, item_count, title, title_generated, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        run_id=excluded.run_id, parent_session_id=excluded.parent_session_id,
        parent_run_id=excluded.parent_run_id, path=excluded.path, source=excluded.source,
        mtime=excluded.mtime, size=excluded.size, started_at=excluded.started_at,
        ended_at=excluded.ended_at, cached_at=excluded.cached_at, parser_version=excluded.parser_version,
        dude_version=excluded.dude_version, models_json=excluded.models_json,
        cost_usd=excluded.cost_usd, input_tokens=excluded.input_tokens,
        output_tokens=excluded.output_tokens,
        cache_read_tokens=excluded.cache_read_tokens,
        cache_write_tokens=excluded.cache_write_tokens, turns=excluded.turns,
        tool_calls=excluded.tool_calls, errors=excluded.errors,
        item_count=excluded.item_count,
        title=COALESCE(sessions.title, excluded.title),
        title_generated=MAX(sessions.title_generated, excluded.title_generated),
        last_used_at=excluded.last_used_at`,
    ).run(
      result.sessionId,
      file.runId,
      parentSessionId,
      parentRunId,
      file.path,
      file.source,
      file.mtime,
      file.size,
      summary.startedAt,
      summary.endedAt,
      new Date().toISOString(),
      PARSER_VERSION,
      result.dudeVersions?.join(",") ?? "",
      JSON.stringify(summary.models),
      summary.costUsd,
      result.inputTokens,
      result.outputTokens,
      result.cacheReadTokens,
      result.cacheWriteTokens,
      summary.turns,
      summary.toolCalls,
      summary.errors,
      result.items.length,
      title,
      titleGenerated,
      lastUsedAt,
    );
    db.prepare("DELETE FROM items WHERE session_id = ?").run(result.sessionId);
    const insert = db.prepare(
      "INSERT INTO items (session_id, item_id, idx, kind, ts, cost_usd, model, preview_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    result.items.forEach(/**
     */
    (item, idx) => {
      insert.run(
        result.sessionId,
        item.id,
        idx,
        item.kind,
        item.ts ?? null,
        Number(item.costUsd) || 0,
        item.model ?? null,
        JSON.stringify(item),
      );
    });
    parsed += 1;
  }

  // prune rows whose file is gone (or moved outside the reviewed roots)
  let pruned = 0;
  for (const row of db.prepare("SELECT session_id, path FROM sessions").all()) {
    if (!scanned.has(row.path)) {
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(row.session_id);
      db.prepare("DELETE FROM items WHERE session_id = ?").run(row.session_id);
      db.prepare("DELETE FROM item_annotations WHERE session_id = ?").run(row.session_id);
      pruned += 1;
    }
  }

  return { parsed, skipped, pruned, total: files.length };
}

/**
 * keep the reviewer db in step with the session files while the server runs.
 *
 * sessions finish all the time; without this the only way to see a new one is
 * to restart dude2-reviewer, because cli.js syncs once at boot. the loop
 * rescans every `intervalMs` and read endpoints can call `maybeSync()` to pick
 * up a just-finished session without waiting for the next tick.
 *
 * syncSessions is synchronous, so an interval tick and a request-triggered
 * sync can never interleave in node's event loop. a throwing scan is logged
 * and swallowed: a broken file must not take the server (or the timer) down.
*/
export function startSessionSync(
  cfg,
  db,
  {
    fsMod = fs,
    parse = parseSession,
    openDb = /**
     */
    (f) => new DatabaseSync(f),
    intervalMs = 30_000,
    minGapMs = 10_000,
    now = () => Date.now(),
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    onError = /**
     */
    (e) => console.error(`dude2-reviewer: session sync failed: ${e?.message || e}`),
  } = {},
) {
  let lastSyncAt = now();
  /** @type {ReturnType<typeof syncSessions>|null} */
  let lastResult = null;

  const run = () => {
    lastSyncAt = now();
    lastResult = syncSessions(cfg, db, { fsMod, parse, openDb });
    return lastResult;
  };

    /**
   */
const maybeSync = /**
 */(minGap = minGapMs) => {
    if (now() - lastSyncAt < minGap) return null;
    try {
      return run();
    } catch (e) {
      onError(e);
      return null;
    }
  };

  const timer = setIntervalFn(() => {
    try {
      const summary = run();
      if (summary.parsed || summary.pruned) {
        console.log(
          `dude2-reviewer: resynced ${summary.parsed} new/changed, ${summary.pruned} pruned`,
        );
      }
    } catch (e) {
      onError(e);
    }
  }, intervalMs);
  // don't hold the process open if the http server ever closes first
  timer?.unref?.();

  return {
    sync: run,
    maybeSync,
    lastResult: () => lastResult,
    stop: () => clearIntervalFn(timer),
  };
}

/**
 * @param {{item_count?:unknown, progress_index?:unknown, progress_max_index?:unknown, progress_item_id?:string|null, progress_updated_at?:string|null}} row
 * @param {number} [total]
 */
export function progressOf(row, total = Number(row?.item_count ?? 0)) {
  const count = Math.max(0, Number(total) || 0);
  const rawIndex = row?.progress_index != null && Number.isInteger(Number(row.progress_index)) ? Number(row.progress_index) : null;
  const rawMax = row?.progress_max_index != null && Number.isInteger(Number(row.progress_max_index)) ? Number(row.progress_max_index) : null;
  const index = rawIndex == null ? null : Math.max(0, Math.min(rawIndex, Math.max(0, count - 1)));
  const maxIndex = rawMax == null ? index : Math.max(index ?? 0, Math.min(rawMax, Math.max(0, count - 1)));
  return {
    index,
    itemId: row?.progress_item_id ?? null,
    maxIndex,
    total: count,
    percent: progressPercent({ index, maxIndex, total: count }),
    updatedAt: row?.progress_updated_at ?? null,
  };
}

/**
 */
function shapeSession(row) {
  if (!row) return null;
  return {
    sessionId: row.session_id,
    runId: row.run_id,
    parentSessionId: row.parent_session_id,
    parentRunId: row.parent_run_id,
    path: row.path,
    source: row.source,
    mtime: row.mtime,
    size: row.size,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    cachedAt: row.cached_at,
    dudeVersion: row.dude_version || null,
    dudeVersions: row.dude_version ? row.dude_version.split(",").filter(Boolean) : [],
    models: JSON.parse(row.models_json ?? "[]"),
    costUsd: row.cost_usd,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    turns: row.turns,
    toolCalls: row.tool_calls,
    errors: row.errors,
    itemCount: row.item_count ?? 0,
    progress: progressOf(row),
    rating: row.rating,
    notes: row.notes,
    reviewedAt: row.reviewed_at,
    reviewed: Boolean(row.reviewed_at || row.rating != null),
    title: row.title ?? null,
    lastUsedAt: row.last_used_at ?? row.ended_at ?? null,
  };
}

/**
 */
function shapeItems(db, sessionId) {
  const annotations = new Map(
    db.prepare("SELECT * FROM item_annotations WHERE session_id = ?").all(sessionId).map(/**
     */
    (a) => [a.item_id, a]),
  );
  return db
    .prepare("SELECT * FROM items WHERE session_id = ? ORDER BY idx")
    .all(sessionId)
    .map(/**
     */
    (row) => {
      const item = JSON.parse(row.preview_json);
      const ann = annotations.get(row.item_id);
      return {
        ...item,
        annotation: ann
          ? { rating: ann.rating, tags: JSON.parse(ann.tags_json ?? "[]"), note: ann.note, createdAt: ann.created_at }
          : null,
      };
    });
}

/**
 */
export function getSession(db, sessionId) {
  const session = shapeSession(db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId));
  if (!session) return null;
  return { session, items: shapeItems(db, sessionId) };
}

/**
 */
export function getItem(db, sessionId, itemId) {
  const row = db
    .prepare("SELECT * FROM items WHERE session_id = ? AND item_id = ?")
    .get(sessionId, itemId);
  if (!row) return null;
  const ann = db
    .prepare("SELECT * FROM item_annotations WHERE session_id = ? AND item_id = ?")
    .get(sessionId, itemId);
  return {
    ...JSON.parse(row.preview_json),
    annotation: ann
      ? { rating: ann.rating, tags: JSON.parse(ann.tags_json ?? "[]"), note: ann.note, createdAt: ann.created_at }
      : null,
  };
}

/**
 */
export function listSessions(
  db,
  /** @type {{query?:string|null, sort?:string, needsReview?:boolean, before?:string|null, after?:string|null, only?:string|null, hash?:string|null}} */
  { query = null, sort = "newest", needsReview = false, before = null, after = null, only = null, hash = null } = {},
) {
  const order =
    sort === "cost" ? "cost_usd DESC" : sort === "oldest" ? "started_at ASC" : "COALESCE(started_at, cached_at) DESC";
  const all = db.prepare(`SELECT * FROM sessions ORDER BY ${order}`).all().map(shapeSession);
  let sessions = all;
  if (query) {
    const q = query.toLowerCase();
    sessions = sessions.filter(/**
     */
    (s) =>
      `${s.sessionId} ${s.runId ?? ""} ${(s.models ?? []).join(" ")} ${(s.dudeVersions ?? []).join(" ")}`
        .toLowerCase()
        .includes(q),
    );
  }
  if (needsReview) sessions = sessions.filter(/**
   */
  (s) => !s.reviewed);
  if (before || after || only || hash) {
    const allowed = new Set(filterByHash(all, { before, after, only, contains: hash }).map(/**
     */
    (s) => s.sessionId));
    sessions = sessions.filter(/**
     */
    (s) => allowed.has(s.sessionId));
  }
  return sessions;
}

/**
 */
export function buildTree(db, sessions = listSessions(db, {})) {
  const byId = new Map(sessions.map(/**
   */
  (s) => [s.sessionId, s]));
  const byRun = new Map();
  for (const s of sessions) if (s.runId && !byRun.has(s.runId)) byRun.set(s.runId, s);
  const children = new Map();
  const roots = [];
  for (const s of sessions) {
    let parent = null;
    if (s.parentSessionId && byId.has(s.parentSessionId) && s.parentSessionId !== s.sessionId) {
      parent = byId.get(s.parentSessionId);
    } else if (s.parentRunId && byRun.has(s.parentRunId) && byRun.get(s.parentRunId).sessionId !== s.sessionId) {
      parent = byRun.get(s.parentRunId);
    }
    if (parent) {
      const arr = children.get(parent.sessionId) ?? [];
      arr.push(s);
      children.set(parent.sessionId, arr);
    } else {
      roots.push(s);
    }
  }
    /**
   */
const node = /**
 */(s) => ({ session: s, children: (children.get(s.sessionId) ?? []).map(node) });
  return roots.map(node);
}

/**
 * Same tree shape as buildTree, but nodes carry only session ids. The overview
 * endpoint already sends the full session list, so repeating every session in
 * the tree roughly doubles the initial payload.
*/
export function buildTreeRefs(db, sessions = listSessions(db, {})) {
    /**
   */
const refs = /**
 */(nodes) =>
    nodes.map(/**
     */
    (node) => ({
      id: node.session.sessionId,
      children: refs(node.children),
    }));
  return refs(buildTree(db, sessions));
}

/** one request for the reviewer's initial screen: list + compact tree + stats.  * db
*/
export function overview(db, opts = {}) {
  const sessions = listSessions(db, opts);
  return {
    sessions,
    tree: buildTreeRefs(db, sessions),
    stats: stats(db),
  };
}

/**
 * Flatten the tree into the exact order the reviewer renders it, each row
 * carrying its indentation depth. Used by the streaming overview so the
 * browser can paint top-to-bottom before the whole payload has arrived.
*/
export function overviewRows(db, opts = {}) {
  const sessions = listSessions(db, opts);
  /** @type {unknown[]} */
  const rows = [];
    /**
   */
const walk = /**
 */(nodes, depth = 0) => {
    for (const node of nodes) {
      rows.push({ session: node.session, depth });
      walk(node.children, depth + 1);
    }
  };
  walk(buildTree(db, sessions));
  return {
    sessions,
    rows,
    tree: buildTreeRefs(db, sessions),
    stats: stats(db),
  };
}

/**
 */
/**
 * fill titles for sessions synced before a title model was configured.
 * one call per session; failures cache the deterministic fallback and set
 * `title_generated` so we never retry in a loop. tests inject `callModel`.
 *
 * @param {DatabaseSync} db
 * @param {{ model?: string|null, callModel?: import("./title.js").TitleCall|null, limit?: number }} [opts]
 */
export async function generateMissingTitles(db, { model = null, callModel = null, limit = 20 } = {}) {
  if (!callModel || !model) return { generated: 0 };
  const rows = db
    .prepare("SELECT session_id, run_id FROM sessions WHERE title_generated = 0 ORDER BY COALESCE(last_used_at, cached_at) DESC LIMIT ?")
    .all(limit);
  for (const row of rows) {
    const items = db
      .prepare("SELECT preview_json FROM items WHERE session_id = ? AND kind = 'user' ORDER BY idx")
      .all(row.session_id)
      .map((/** @type {any} */ r) => JSON.parse(String(r.preview_json)));
    const runId = row.run_id == null ? null : String(row.run_id);
    const title = await generateTitle({
      parsed: /** @type {any} */ ({ sessionId: String(row.session_id), items, runId }),
      runId,
      model,
      callModel,
    });
    db.prepare("UPDATE sessions SET title = ?, title_generated = 1 WHERE session_id = ?").run(title, row.session_id);
  }
  return { generated: rows.length };
}

function validateRating(rating) {
  if (rating == null) return null;
  const n = Number(rating);
  if (!Number.isInteger(n) || n < 1 || n > 10) throw new RangeError("rating must be an integer 1..10");
  return n;
}

/**
 * whole-session rating / notes / reviewed. returns the shaped session.
 * @param {DatabaseSync} db
 * @param {string} sessionId
 * @param {{ rating?: number|null, notes?: string|null, reviewed?: boolean }} [annotations]
 * @param {{ cfg?: import("../../types.js").DudeConfig|null, openDb?: (file: string) => DatabaseSync }} [opts]
 */
export function annotateSession(db, sessionId, /** @type {{ rating?: number|null, notes?: string|null, reviewed?: boolean }} */ { rating, notes, reviewed } = {}, /** @type {{ cfg?: import("../../types.js").DudeConfig|null, openDb?: (file: string) => DatabaseSync }} */ { cfg = null, openDb } = {}) {
  const existing = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
  if (!existing) return null;
  const r = validateRating(rating);
  const markReviewed = reviewed === true || r != null;
  db.prepare(
    `UPDATE sessions SET
       rating = COALESCE(?, rating),
       notes = COALESCE(?, notes),
       reviewed_at = CASE WHEN ? THEN COALESCE(reviewed_at, ?) ELSE reviewed_at END
     WHERE session_id = ?`,
  ).run(r, notes ?? null, markReviewed ? 1 : 0, new Date().toISOString(), sessionId);
  const shaped = shapeSession(db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId));
  if (cfg) mirrorToRunLogs(cfg, shaped, { openDb });
  return shaped;
}

/**
 * remember where the reviewer left off. `max_index` is monotonic and drives
 * the progress meter (how far through the session john has read); `index` is
 * the exact card to resume on, so swiping back is honoured on reopen.
 */
/**
 * @param {DatabaseSync} db
 * @param {string} sessionId
 * @param {{ index?: number, itemId?: string|null }} [progress]
 */
export function saveProgress(db, sessionId, /** @type {{ index?: number, itemId?: string|null }} */ { index, itemId } = {}) {
  const session = db.prepare("SELECT item_count FROM sessions WHERE session_id = ?").get(sessionId);
  if (!session) return null;
  const total = Number(session.item_count) || 0;
  const n = Number(index);
  if (!Number.isInteger(n) || n < 0) throw new RangeError("progress index must be a non-negative integer");
  if (itemId != null && (typeof itemId !== "string" || itemId.length > 500)) {
    throw new RangeError("progress itemId must be a short string");
  }
  const clamped = total > 0 ? Math.min(n, total - 1) : 0;
  db.prepare(
    `UPDATE sessions SET
       progress_index = ?,
       progress_item_id = ?,
       progress_max_index = MAX(COALESCE(progress_max_index, -1), ?),
       progress_updated_at = ?
     WHERE session_id = ?`,
  ).run(clamped, itemId ?? null, clamped, new Date().toISOString(), sessionId);
  return shapeSession(db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId));
}

const ALLOWED_TAGS = new Set(["good", "wrong", "waste", "unsafe", "slow", "needs_context"]);

/**
 * per-item annotation; unknown tags are filtered out.
 * @param {DatabaseSync} db
 * @param {string} sessionId
 * @param {string} itemId
 * @param {{ rating?: number|null, tags?: string[], note?: string|null }} [annotation]
 */
export function annotateItem(db, sessionId, itemId, /** @type {{ rating?: number|null, tags?: string[], note?: string|null }} */ { rating, tags, note } = {}) {
  const item = db
    .prepare("SELECT 1 FROM items WHERE session_id = ? AND item_id = ?")
    .get(sessionId, itemId);
  if (!item) return null;
  const r = validateRating(rating);
  const cleanTags = Array.isArray(tags) ? tags.filter(/**
   */
  (t) => ALLOWED_TAGS.has(t)) : [];
  db.prepare(
    `INSERT INTO item_annotations (session_id, item_id, rating, tags_json, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, item_id) DO UPDATE SET
       rating=excluded.rating, tags_json=excluded.tags_json, note=excluded.note, created_at=excluded.created_at`,
  ).run(sessionId, itemId, r, JSON.stringify(cleanTags), note ?? null, new Date().toISOString());
  return getItem(db, sessionId, itemId);
}

/**
 * mirror the session rating into logs/index.db runs.rating/annotation so the
 * old viewer/exports stay consistent. best-effort failure is swallowed.
*/
export function mirrorToRunLogs(cfg, session, { openDb = /**
 */(f) => new DatabaseSync(f) } = {}) {
  if (!cfg?.logIndexDb || !session?.runId) return false;
  try {
    const db = openDb(cfg.logIndexDb);
    db.prepare("UPDATE runs SET rating = COALESCE(?, rating), annotation = COALESCE(?, annotation) WHERE run_id = ?").run(
      session.rating ?? null,
      session.notes ?? null,
      session.runId,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 */
export function stats(db) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS sessions, COALESCE(SUM(cost_usd), 0) AS cost,
              COALESCE(SUM(tool_calls), 0) AS toolCalls, COALESCE(SUM(errors), 0) AS errors,
              COALESCE(SUM(CASE WHEN rating IS NOT NULL OR reviewed_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS reviewed
       FROM sessions`,
    )
    .get();
  return {
    sessions: Number(row.sessions),
    costUsd: Number(row.cost),
    toolCalls: Number(row.toolCalls),
    errors: Number(row.errors),
    reviewed: Number(row.reviewed),
    needsReview: Number(row.sessions) - Number(row.reviewed),
  };
}
