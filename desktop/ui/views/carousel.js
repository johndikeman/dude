/**
 * carousel math + session ordering. pure: importable in node with plain
 * objects (no window/document at module load).
 */

/** ms timestamp used for ordering. lastUsedAt wins; then endedAt; then mtime. */
export function sessionLastUsed(session) {
  const raw = session?.lastUsedAt ?? session?.endedAt ?? session?.mtime ?? 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** oldest -> newest; newest is the entry card (bottom/centre). */
export function sortSessions(sessions) {
  return [...(sessions ?? [])].sort((a, b) => {
    const d = sessionLastUsed(a) - sessionLastUsed(b);
    if (d !== 0) return d;
    return String(a?.sessionId ?? "").localeCompare(String(b?.sessionId ?? ""));
  });
}

/** entry index: the newest card. */
export function activeIndexFor(sessions) {
  return Math.max(0, (sessions?.length ?? 0) - 1);
}

/** clamp a snap target to a valid card. */
export function snapTarget(index, count) {
  const n = Math.max(0, Number(count) || 0);
  if (n === 0) return 0;
  const i = Number.isFinite(Number(index)) ? Math.round(Number(index)) : 0;
  return Math.max(0, Math.min(i, n - 1));
}

/** virtualised window of indices around the active card. */
export function virtualizationWindow(index, count, lookahead = 3) {
  const n = Math.max(0, Number(count) || 0);
  if (n === 0) return [];
  const active = snapTarget(index, n);
  const span = Math.max(0, Number(lookahead) || 0);
  const out = [];
  for (let i = Math.max(0, active - span); i <= Math.min(n - 1, active + span); i++) out.push(i);
  return out;
}

/** reduced motion or the in-app switch selects plain snap, no transforms. */
export function animated({ reducedMotion = false, appDisabled = false } = {}) {
  return !reducedMotion && !appDisabled;
}

/** create the DOM carousel; returns narrow helpers for app.js. */
export function createCarousel({ root, cards, onChange = () => {} }) {
  if (!root || !cards) throw new Error("carousel root and cards are required");
  let sessions = [];
  let active = 0;
  const render = () => {
    cards.innerHTML = "";
    for (const item of virtualizationWindow(active, sessions.length)) {
      const s = sessions[item];
      const el = document.createElement("article");
      el.className = "session-card";
      el.dataset.index = String(item);
      el.dataset.sessionId = s.sessionId;
      el.innerHTML = `<span class="card-title">${escapeHtml(s.title || s.sessionId)}</span>
        <span class="card-meta">${escapeHtml((s.models ?? []).join(", ") || "unknown")}</span>
        <span class="card-stats">${s.turns ?? 0} turns · ${s.toolCalls ?? 0} tools${s.rating ? ` · ★${s.rating}` : ""}</span>`;
      cards.appendChild(el);
    }
    const activeEl = cards.querySelector(`[data-index="${active}"]`);
    activeEl?.classList.add("active");
    onChange(sessions[active], active);
  };
  return {
    setSessions(list) {
      sessions = sortSessions(list);
      active = activeIndexFor(sessions);
      render();
    },
    snapToIndex(index) {
      active = snapTarget(index, sessions.length);
      render();
      return active;
    },
    onActiveChange(fn) {
      onChange = fn;
    },
    get activeIndex() {
      return active;
    },
    get sessions() {
      return sessions;
    },
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
