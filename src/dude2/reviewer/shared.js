/**
 * shared view helpers for the session reviewer.
 *
 * pure ES module, zero node imports: node serves the same file to the browser
 * (`GET /shared.js`). this is where gesture math lives so it is unit-testable
 * without a browser (test seam from the test plan).
 */

export const RATING_ANCHORS = [
  "1 — doesn't work / wrong / harmful",
  "2 — badly broken, wrong approach",
  "3 — mostly wrong, some salvage",
  "4 — works but major rework needed",
  "5 — mediocre, meh",
  "6 — acceptable, noticeable issues",
  "7 — good, minor issues",
  "8 — very good",
  "9 — excellent, exemplar",
  "10 — perfect, exactly what was wanted",
];

export const ITEM_TAGS = ["good", "wrong", "waste", "unsafe", "slow", "needs_context"];

/**
 * @param {any} rating
 */
export function ratingLabel(rating) {
  const n = Number(rating);
  if (!Number.isInteger(n) || n < 1 || n > 10) return null;
  return RATING_ANCHORS[n - 1];
}

export function ratingAnchors() {
  return RATING_ANCHORS.slice();
}

/** dollars: $0.00 for zero, more precision as the amount gets smaller.  * @param {any} value
*/
export function formatUsd(value) {
  const n = Number(value) || 0;
  if (n <= 0) return "$0.00";
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  if (n >= 0.0001) return `$${n.toFixed(4)}`;
  if (n >= 0.000001) return `$${n.toFixed(6)}`;
  return "<$0.000001";
}

/** john is in austin; session timestamps are always rendered in central time. */
export const REVIEW_TIME_ZONE = "America/Chicago";

const CENTRAL_DATETIME = new Intl.DateTimeFormat("en-US", {
  timeZone: REVIEW_TIME_ZONE,
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

/** session datetime in central time, e.g. `Dec 3, 2026, 10:03 AM CST`.  * @param {any} value
*/
export function formatCentralDateTime(value) {
  if (value == null || value === "") return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return CENTRAL_DATETIME.format(date);
}

/** compact duration: seconds under a minute, whole minutes under an hour, hours.  * @param {any} ms
*/
export function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 60_000) return `${Math.round(n / 1000)}s`;
  if (n < 3_600_000) return `${Math.floor(n / 60_000)}m`;
  return `${(n / 3_600_000).toFixed(1)}h`;
}

/** percentage read for the list meter. maxIndex is the furthest card reached.  * @param {any} arg0
*/
export function progressPercent({ index = null, maxIndex = null, total = 0 } = {}) {
  const count = Math.max(0, Number(total) || 0);
  if (!count) return 0;
  const raw = Number.isInteger(maxIndex) ? maxIndex : Number.isInteger(index) ? index : -1;
  const reached = Math.max(-1, Math.min(raw, count - 1));
  return Math.round(((reached + 1) / count) * 100);
}

/** compact main-page label for a session's reading progress.  * @param {any} progress
*/
export function progressLabel(progress = {}) {
  const total = Math.max(0, Number(progress.total) || 0);
  const maxIndex = Number.isInteger(progress.maxIndex) ? progress.maxIndex : null;
  if (!total) return "no cards";
  if (maxIndex == null) return "not started";
  const percent = progressPercent({ ...progress, total });
  const card = Math.min(maxIndex, total - 1) + 1;
  if (percent >= 100) return "all read";
  return `${percent}% · ${card}/${total}`;
}

/**
 * index to scroll to when reopening a session. prefer the exact card id (the
 * item list can change when a run is resumed), fall back to the saved index,
 * clamp everything to the current items.
  * @param {any} items
 * @param {any} progress
*/
export function resumeIndex(items, progress = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return 0;
  if (progress?.itemId) {
    const found = list.findIndex(/**
     * @param {any} item
     */
    (item) => item?.id === progress.itemId);
    if (found >= 0) return found;
  }
  const idx = Number(progress?.index);
  if (Number.isInteger(idx)) return Math.max(0, Math.min(idx, list.length - 1));
  return 0;
}

/** first few chars of a revision hash; the full hash belongs in a title/tooltip.  * @param {any} hash
 * @param {any} length
*/
export function shortHash(hash, length = 8) {
  const s = String(hash ?? "").trim();
  return s ? s.slice(0, Math.max(1, length)) : "";
}

/** normalized revision list for a session, deduped and in encounter order.  * @param {any} session
*/
export function sessionVersions(session) {
  const raw =
    Array.isArray(session?.dudeVersions) && session.dudeVersions.length
      ? session.dudeVersions
      : typeof session?.dudeVersion === "string"
        ? session.dudeVersion.split(",")
        : [];
  /** @type {any[]} */
  const out = [];
  for (const value of raw) {
    const hash = String(value ?? "").trim().toLowerCase();
    if (hash && !out.includes(hash)) out.push(hash);
  }
  return out;
}

/**
 * Order the unique revisions seen across a session list.
 *
 * hashes don't carry commit timestamps, so earliest session start is the best
 * available clock (ties are broken by hash). that is enough for "before/after
 * this change" review filters even when the reviewer runs from a nix store
 * path with no git history. sessions spanning a resume get their later hash
 * anchored to the session start, which is the only timestamp the session file
 * exposes.
  * @param {any} sessions
*/
export function versionTimeline(sessions) {
  const byHash = new Map();
    /**
   * @param {any} value
   */
const ts = /**
 * @param {any} value
 */(value) => {
    const n = Date.parse(value ?? "");
    return Number.isFinite(n) ? n : Infinity;
  };
    /**
   * @param {any} n
   */
const iso = /**
 * @param {any} n
 */(n) => (Number.isFinite(n) ? new Date(n).toISOString() : null);

  for (const session of Array.isArray(sessions) ? sessions : []) {
    const at = ts(session?.startedAt ?? session?.cachedAt);
    for (const hash of sessionVersions(session)) {
      const cur = byHash.get(hash);
      if (!cur) {
        byHash.set(hash, { hash, firstAt: at, lastAt: at, count: 1 });
      } else {
        cur.count += 1;
        if (at < cur.firstAt) cur.firstAt = at;
        if (at > cur.lastAt) cur.lastAt = at;
      }
    }
  }

  return [...byHash.values()]
    .sort(/**
     * @param {any} a
     * @param {any} b
     */
    (a, b) => (a.firstAt === b.firstAt ? a.hash.localeCompare(b.hash) : a.firstAt - b.firstAt))
    .map(/**
     * @param {any} v
     */
    (v) => ({ hash: v.hash, firstSeen: iso(v.firstAt), lastSeen: iso(v.lastAt), count: v.count }));
}

/** exact hash or a unique prefix (so the 8-char display value works as input).  * @param {any} hash
 * @param {any} timeline
*/
export function resolveVersionHash(hash, timeline) {
  const q = String(hash ?? "").trim().toLowerCase();
  if (!q) return null;
  const list = Array.isArray(timeline) ? timeline : [];
  if (list.some(/**
   * @param {any} v
   */
  (v) => v.hash === q)) return q;
  const matches = list.filter(/**
   * @param {any} v
   */
  (v) => v.hash.startsWith(q));
  return matches.length === 1 ? matches[0].hash : null;
}

/**
 * Filter sessions by where their revision sits in the timeline.
 *
 * before = the session *started* on an older revision; after = it *contains*
 * a newer revision (so resumed sessions that span a change show up on both
 * sides); only = any segment was produced by that exact revision. `contains`
 * is a plain prefix search across all of a session's revisions.
  * @param {any} sessions
 * @param {any} arg1
*/
export function filterByHash(sessions, { before = null, after = null, only = null, contains = null } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const search = String(contains ?? "").trim().toLowerCase();
  const targetValue = before ?? after ?? only;
  if (!targetValue && !search) return list;

  const timeline = versionTimeline(list);
  let targetIndex = -1;
  if (targetValue) {
    const target = resolveVersionHash(targetValue, timeline);
    if (!target) return [];
    targetIndex = timeline.findIndex(/**
     * @param {any} v
     */
    (v) => v.hash === target);
  }

  return list.filter(/**
   * @param {any} session
   */
  (session) => {
    const hashes = sessionVersions(session);
    if (!hashes.length) return false;
    if (search && !hashes.some(/**
     * @param {any} h
     */
    (h) => h.startsWith(search))) return false;
    if (!targetValue) return true;
    const positions = hashes
      .map(/**
       * @param {any} h
       */
      (h) => timeline.findIndex(/**
       * @param {any} v
       */
      (v) => v.hash === h))
      .filter(/**
       * @param {any} i
       */
      (i) => i >= 0);
    if (!positions.length) return false;
    if (before && !(Math.min(...positions) < targetIndex)) return false;
    if (after && !(Math.max(...positions) > targetIndex)) return false;
    if (only && !positions.includes(targetIndex)) return false;
    return true;
  });
}

/**
 * @param {any} item
 */
export function itemTitle(item) {
  if (!item) return "item";
  switch (item.kind) {
    case "user":
      return "user prompt";
    case "assistant":
      return item.model ? `assistant · ${item.model}` : "assistant";
    case "toolCall":
      return `tool · ${item.toolName ?? "unknown"}`;
    case "toolResult":
      return `tool result · ${item.toolName ?? "unknown"}`;
    case "systemPrompt":
      return item.hash ? `pi system prompt · ${item.hash}` : "pi system prompt";
    default:
      return item.kind ?? "item";
  }
}

/** exact boundary: len <= limit returns unchanged, else limit-1 + ellipsis.  * @param {any} text
 * @param {any} limit
*/
export function truncatePreview(text, limit = 8192) {
  const s = String(text ?? "");
  if (s.length <= limit) return s;
  return s.slice(0, Math.max(0, limit - 1)) + "…";
}

/**
 * pointer gesture decision. vertical-dominant motion is native scroll;
 * horizontal right past the threshold opens the annotation drawer, left
 * goes back to the session list, below threshold is none.
  * @param {any} arg0
*/
export function swipeDecision({ dx = 0, dy = 0, threshold = 72 } = {}) {
  const x = Number(dx) || 0;
  const y = Number(dy) || 0;
  if (Math.abs(y) >= Math.abs(x)) return "scroll";
  if (x >= threshold) return "annotate";
  if (x <= -threshold) return "back";
  return "none";
}

/**
 * group a flat session list into roots + children using parent_session_id
 * first, then parent_run_id (fallback for sessions whose header lacks the
 * parent path). stable: input order is preserved within each bucket.
  * @param {any} sessions
*/
export function groupByParent(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const byId = new Map(list.map(/**
   * @param {any} s
   */
  (s) => [s.sessionId, s]));
  const byRun = new Map();
  for (const s of list) {
    if (s.runId && !byRun.has(s.runId)) byRun.set(s.runId, s);
  }
  const childrenOf = new Map();
  const roots = [];
  for (const s of list) {
    let parent = null;
    if (s.parentSessionId && byId.has(s.parentSessionId) && s.parentSessionId !== s.sessionId) {
      parent = byId.get(s.parentSessionId);
    } else if (s.parentRunId && byRun.has(s.parentRunId)) {
      const candidate = byRun.get(s.parentRunId);
      if (candidate.sessionId !== s.sessionId) parent = candidate;
    }
    if (parent) {
      const arr = childrenOf.get(parent.sessionId) ?? [];
      arr.push(s);
      childrenOf.set(parent.sessionId, arr);
    } else {
      roots.push(s);
    }
  }
  return roots.map(/**
   * @param {any} s
   */
  (s) => ({ session: s, children: childrenOf.get(s.sessionId) ?? [] }));
}

/**
 * horizontal offset (px) for the annotation sheet at a given drag/open
 * progress. the sheet rests at x=0 pinned to the right edge. `direction` names
 * the swipe: a right swipe pulls the sheet in from the left edge so it travels
 * right with the finger, a left swipe mirrors it. progress 0 = fully hidden
 * off that edge, 1 = at rest. pure so the gesture math is unit-testable.
  * @param {any} progress
 * @param {any} arg1
*/
export function annotationSheetOffset(progress, { direction = "right", viewport = 0 } = {}) {
  const t = Math.min(1, Math.max(0, Number(progress) || 0));
  const width = Math.abs(Number(viewport) || 0);
  const fromRight = direction === "left";
  const offset = (fromRight ? 1 : -1) * width * (1 - t);
  return offset || 0; // normalize -0
}

/**
 * progressive motion opt-out: reduced-motion wins, then the explicit
 * `?juice=off` escape hatch. default is on (john's juice pass).
  * @param {any} arg0
*/
export function juiceEnabled({ reducedMotion = false, juiceParam = null } = {}) {
  if (reducedMotion) return false;
  if (String(juiceParam ?? "").toLowerCase() === "off") return false;
  return true;
}
