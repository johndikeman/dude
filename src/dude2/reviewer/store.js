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
import { parseSession, sessionSummary } from "./parse.js";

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
  models_json TEXT NOT NULL DEFAULT '[]',
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  rating INTEGER,
  notes TEXT,
  reviewed_at TEXT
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

function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

/** open (and create/migrate) the review db; returns DatabaseSync. */
export function openReviewDb(cfg, { fsMod = fs, openDb = (file) => new DatabaseSync(file) } = {}) {
  const file = cfg.reviewDb ?? path.join(cfg.configDir ?? ".", "review", "review.db");
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const db = openDb(file);
  db.exec(SCHEMA);
  ensureColumn(db, "sessions", "source", "source TEXT NOT NULL DEFAULT 'dude2'");
  ensureColumn(db, "sessions", "parent_run_id", "parent_run_id TEXT");
  return db;
}

function scanFiles(cfg, fsMod) {
  const found = [];
  const seen = new Set();
  const walk = (root, source, recursive, baseRoot = root) => {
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

/** read parent lineage out of the run-log index, best effort. */
function parentRuns(cfg, openDb) {
  const out = new Map();
  if (!cfg.logIndexDb) return out;
  let db;
  try {
    db = openDb(cfg.logIndexDb);
    const cols = db.prepare("PRAGMA table_info(runs)").all().map((c) => c.name);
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
export function syncSessions(cfg, db, { fsMod = fs, parse = parseSession, openDb = (f) => new DatabaseSync(f) } = {}) {
  const files = scanFiles(cfg, fsMod);
  const parents = parentRuns(cfg, openDb);
  const existing = new Map(
    db.prepare("SELECT session_id, path, mtime, size FROM sessions").all().map((r) => [r.path, r]),
  );
  const scanned = new Set(files.map((f) => f.path));
  let parsed = 0;
  let skipped = 0;

  for (const file of files) {
    const prev = existing.get(file.path);
    if (prev && Number(prev.mtime) === Number(file.mtime) && Number(prev.size) === Number(file.size)) {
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

    db.prepare(
      `INSERT INTO sessions (
        session_id, run_id, parent_session_id, parent_run_id, path, source, mtime, size,
        started_at, ended_at, cached_at, models_json, cost_usd, input_tokens, output_tokens,
        turns, tool_calls, errors
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        run_id=excluded.run_id, parent_session_id=excluded.parent_session_id,
        parent_run_id=excluded.parent_run_id, path=excluded.path, source=excluded.source,
        mtime=excluded.mtime, size=excluded.size, started_at=excluded.started_at,
        ended_at=excluded.ended_at, cached_at=excluded.cached_at, models_json=excluded.models_json,
        cost_usd=excluded.cost_usd, input_tokens=excluded.input_tokens,
        output_tokens=excluded.output_tokens, turns=excluded.turns,
        tool_calls=excluded.tool_calls, errors=excluded.errors`,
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
      JSON.stringify(summary.models),
      summary.costUsd,
      result.inputTokens,
      result.outputTokens,
      summary.turns,
      summary.toolCalls,
      summary.errors,
    );
    db.prepare("DELETE FROM items WHERE session_id = ?").run(result.sessionId);
    const insert = db.prepare(
      "INSERT INTO items (session_id, item_id, idx, kind, ts, cost_usd, model, preview_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    result.items.forEach((item, idx) => {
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
    models: JSON.parse(row.models_json ?? "[]"),
    costUsd: row.cost_usd,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    turns: row.turns,
    toolCalls: row.tool_calls,
    errors: row.errors,
    rating: row.rating,
    notes: row.notes,
    reviewedAt: row.reviewed_at,
    reviewed: Boolean(row.reviewed_at || row.rating != null),
  };
}

function shapeItems(db, sessionId) {
  const annotations = new Map(
    db.prepare("SELECT * FROM item_annotations WHERE session_id = ?").all(sessionId).map((a) => [a.item_id, a]),
  );
  return db
    .prepare("SELECT * FROM items WHERE session_id = ? ORDER BY idx")
    .all(sessionId)
    .map((row) => {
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

export function getSession(db, sessionId) {
  const session = shapeSession(db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId));
  if (!session) return null;
  return { session, items: shapeItems(db, sessionId) };
}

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

export function listSessions(db, { query = null, sort = "newest", needsReview = false } = {}) {
  const where = [];
  const params = [];
  if (query) {
    where.push("(session_id LIKE ? OR run_id LIKE ? OR models_json LIKE ?)");
    const q = `%${query}%`;
    params.push(q, q, q);
  }
  if (needsReview) where.push("(rating IS NULL AND reviewed_at IS NULL)");
  const order =
    sort === "cost" ? "cost_usd DESC" : sort === "oldest" ? "started_at ASC" : "COALESCE(started_at, cached_at) DESC";
  const sql = `SELECT * FROM sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order}`;
  return db.prepare(sql).all(...params).map(shapeSession);
}

export function buildTree(db) {
  const sessions = listSessions(db, {});
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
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
  const node = (s) => ({ session: s, children: (children.get(s.sessionId) ?? []).map(node) });
  return roots.map(node);
}

function validateRating(rating) {
  if (rating == null) return null;
  const n = Number(rating);
  if (!Number.isInteger(n) || n < 1 || n > 10) throw new RangeError("rating must be an integer 1..10");
  return n;
}

/** whole-session rating / notes / reviewed. returns the shaped session. */
export function annotateSession(db, sessionId, { rating, notes, reviewed } = {}, { cfg = null, openDb } = {}) {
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

const ALLOWED_TAGS = new Set(["good", "wrong", "waste", "unsafe", "slow", "needs_context"]);

/** per-item annotation; unknown tags are filtered out. */
export function annotateItem(db, sessionId, itemId, { rating, tags, note } = {}) {
  const item = db
    .prepare("SELECT 1 FROM items WHERE session_id = ? AND item_id = ?")
    .get(sessionId, itemId);
  if (!item) return null;
  const r = validateRating(rating);
  const cleanTags = Array.isArray(tags) ? tags.filter((t) => ALLOWED_TAGS.has(t)) : [];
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
 * old viewer/exports stay consistent. best-effort: any failure is swallowed.
 */
export function mirrorToRunLogs(cfg, session, { openDb = (f) => new DatabaseSync(f) } = {}) {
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
