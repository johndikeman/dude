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

export function ratingLabel(rating) {
  const n = Number(rating);
  if (!Number.isInteger(n) || n < 1 || n > 10) return null;
  return RATING_ANCHORS[n - 1];
}

export function ratingAnchors() {
  return RATING_ANCHORS.slice();
}

/** dollars: $0.00 for zero, 4dp for sub-cent, else cents. */
export function formatUsd(value) {
  const n = Number(value) || 0;
  if (n <= 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

/** compact duration: seconds under a minute, whole minutes under an hour, hours. */
export function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 60_000) return `${Math.round(n / 1000)}s`;
  if (n < 3_600_000) return `${Math.floor(n / 60_000)}m`;
  return `${(n / 3_600_000).toFixed(1)}h`;
}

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
    default:
      return item.kind ?? "item";
  }
}

/** exact boundary: len <= limit returns unchanged, else limit-1 + ellipsis. */
export function truncatePreview(text, limit = 8192) {
  const s = String(text ?? "");
  if (s.length <= limit) return s;
  return s.slice(0, Math.max(0, limit - 1)) + "…";
}

/**
 * pointer gesture decision. vertical-dominant motion is native scroll;
 * horizontal right past the threshold opens the annotation drawer, left
 * goes back to the session list, below threshold is none.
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
 */
export function groupByParent(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const byId = new Map(list.map((s) => [s.sessionId, s]));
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
  return roots.map((s) => ({ session: s, children: childrenOf.get(s.sessionId) ?? [] }));
}

/**
 * progressive motion opt-out: reduced-motion wins, then the explicit
 * `?juice=off` escape hatch. default is on (john's juice pass).
 */
export function juiceEnabled({ reducedMotion = false, juiceParam = null } = {}) {
  if (reducedMotion) return false;
  if (String(juiceParam ?? "").toLowerCase() === "off") return false;
  return true;
}
