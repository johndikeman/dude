/** session preview/cards. DOM rendering only; ordering lives in carousel.js. */

export function renderSessionPreview(node, session) {
  if (!node || !session) return;
  const rows = [
    ["title", session.title || session.sessionId],
    ["run", session.runId || "—"],
    ["model", (session.models ?? []).join(", ") || "unknown"],
    ["started", session.startedAt || "—"],
    ["ended", session.endedAt || "—"],
    ["cost", `$${Number(session.costUsd ?? 0).toFixed(4)}`],
    ["tokens", `${session.inputTokens ?? 0} in / ${session.outputTokens ?? 0} out`],
    ["turns", String(session.turns ?? 0)],
    ["tools", String(session.toolCalls ?? 0)],
    ["errors", String(session.errors ?? 0)],
    ["review", session.rating ? `★ ${session.rating}` : session.reviewed ? "reviewed" : "needs review"],
  ];
  node.innerHTML = rows
    .map(([k, v]) => `<div class="preview-row"><span class="muted">${k}</span><strong>${escapeHtml(v)}</strong></div>`)
    .join("");
}

export function renderCards(cards, sessions) {
  if (!cards) return;
  cards.innerHTML = "";
  for (const s of sessions) {
    const el = document.createElement("article");
    el.className = "session-card";
    el.dataset.sessionId = s.sessionId;
    el.innerHTML = `<h3>${escapeHtml(s.title || s.sessionId)}</h3>
      <p>${escapeHtml((s.models ?? []).join(", ") || "unknown")}</p>
      <p class="muted">${s.turns ?? 0} turns · ${s.toolCalls ?? 0} tools · $${Number(s.costUsd ?? 0).toFixed(3)}</p>`;
    cards.appendChild(el);
  }
}

export function openSession(session) {
  return session?.sessionId ?? null;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
