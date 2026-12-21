/**
 * mobile-first session reviewer SPA. no framework, no build step.
 * gesture/view helpers live in shared.js; motion lives in juice.js.
 */
import {
  formatUsd,
  formatDuration,
  formatCentralDateTime,
  ratingAnchors,
  ITEM_TAGS,
  itemTitle,
  swipeDecision,
  progressLabel,
  resumeIndex,
  shortHash,
  versionTimeline,
  filterByHash,
} from "./shared.js";
import { COMPARISON_MODELS, comparisonModel, estimateCost, estimatesForSession } from "./pricing.js";
import {
  initJuice,
  onListReveal,
  onCardActive,
  onAnnotationOpen,
  onAnnotationClose,
  onAnnotationTrackOpen,
  onAnnotationTrackClose,
  onAnnotationSnap,
  onScreenTransition,
  onSessionRated,
  onCostTick,
  onRatingBadgePop,
} from "./juice.js";

/**
 * DOM lookup for the no-build SPA. intentionally loosely typed: this file
 * has no bundler or generated DOM typings.
 * @param {string} id
 * @returns {HTMLElement|null}
 */
const $ = (id) => document.getElementById(id);

/**
 * querySelectorAll as a plain array of HTML elements.
 * @param {ParentNode} root
 * @param {string} selector
 * @returns {HTMLElement[]}
 */
const $$ = (root, selector) => /** @type {HTMLElement[]} */ ([...root.querySelectorAll(selector)]);

/**
 * @param {Event} event
 * @returns {HTMLElement}
 */
const eventTarget = (event) => /** @type {HTMLElement} */ (event.target);

const LIST_BATCH_SIZE = 80;
const CARD_INITIAL_BATCH = 10;
const CARD_BATCH_SIZE = 24;
const CARD_PREFETCH_PX = 480;
const state = {
  sessions: [],
  sessionsById: new Map(),
  tree: [],
  stats: null,
  current: null,
  items: [],
  activeIndex: 0,
  drawerItem: null,
  drawerDirection: "left",
  drawerRating: null,
  drawerTags: new Set(),
  compareModelId: localStorage.getItem("compare_model") ?? COMPARISON_MODELS[0]?.id ?? null,
  token: localStorage.getItem("review_token") ?? null,
};

let progressTimer = null;
let pendingProgress = null;
let listRenderToken = 0;
let listRenderTimer = null;
let streamToken = 0;
let streamAbort = null;
let cardRenderToken = 0;
let resumeGliding = false;
let resumeGlideTimer = null;

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function api(path, opts = {}) {
  /** @type {Record<string, string>} */
  const headers = { ...(opts.headers ?? {}) };
  if (opts.body) headers["content-type"] = "application/json";
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  let res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    const token = prompt("review token");
    if (token) {
      state.token = token;
      localStorage.setItem("review_token", token);
      document.cookie = `review_token=${encodeURIComponent(token)}; path=/; SameSite=Lax`;
      headers.authorization = `Bearer ${token}`;
      res = await fetch(path, { ...opts, headers });
    }
  }
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

let toastTimer = null;

function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 1800);
}

function chip(text, cls = "") {
  return `<span class="chip ${cls}">${escapeHtml(text)}</span>`;
}

function compareEstimate(session) {
  const model = comparisonModel(state.compareModelId);
  if (!model) return null;
  return { model, costUsd: estimateCost(session, model) };
}

function renderCompareOptions() {
  const sel = $("compare-model");
  if (!sel) return;
  sel.innerHTML = COMPARISON_MODELS.map(
    (m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.shortName)}</option>`,
  ).join("");
  if (!comparisonModel(state.compareModelId)) state.compareModelId = COMPARISON_MODELS[0]?.id ?? null;
  if (state.compareModelId) sel.value = state.compareModelId;
}

function compareCostText(session) {
  const est = compareEstimate(session);
  return est ? `~${formatUsd(est.costUsd)} on ${est.model.shortName}` : "";
}

function costCompareHtml(session) {
  const actual = Number(session.costUsd) || 0;
  const estimates = estimatesForSession(session);
  const rows = estimates
    .map((est) => {
      const delta = actual > 0 ? est.costUsd / actual : null;
      const diff =
        delta == null
          ? ""
          : delta >= 1
            ? `${delta.toFixed(1)}× actual`
            : `${(delta * 100).toFixed(0)}% of actual`;
      return `<div class="compare-row">
        <span class="compare-name">${escapeHtml(est.name)}</span>
        <span class="compare-price">~${escapeHtml(formatUsd(est.costUsd))}</span>
        <span class="compare-diff muted">${escapeHtml(diff)}</span>
      </div>`;
    })
    .join("");
  return `<details class="cost-compare">
    <summary>what if this ran on a top-tier model?</summary>
    <p class="muted compare-basis">same token mix: ${escapeHtml(String(session.inputTokens ?? 0))} in · ${escapeHtml(
      String(session.outputTokens ?? 0),
    )} out · ${escapeHtml(String(session.cacheReadTokens ?? 0))} cache read · ${escapeHtml(
      String(session.cacheWriteTokens ?? 0),
    )} cache write. actual ${escapeHtml(formatUsd(actual))}.</p>
    ${rows}
    <p class="muted compare-note">estimates use openrouter's published per-million rates (snapshot 2026-12-21), not your invoice.</p>
  </details>`;
}

function rowFor(session, isChild = false) {
  const rating = session.rating != null ? chip(`${session.rating}/10`, "rating") : "";
  const unreviewed = session.reviewed ? "" : chip("needs review", "unreviewed");
  const v1 = session.source === "v1" ? chip("v1", "v1") : "";
  const versions = session.dudeVersions?.length
    ? session.dudeVersions
    : session.dudeVersion
      ? [session.dudeVersion]
      : [];
  const versionExtra = versions.length > 1 ? ` +${versions.length - 1}` : "";
  const version = session.dudeVersion
    ? `<span class="chip version" title="dude ${escapeHtml(versions.join(" · "))}">${escapeHtml(
        shortHash(session.dudeVersion),
      )}${versionExtra}</span>`
    : "";
  const model = session.models?.[0] ?? "unknown";
  const compare = compareCostText(session);
  const name = session.runId || session.sessionId;
  const when = formatCentralDateTime(session.startedAt);
  const progress = session.progress ?? { total: session.itemCount ?? 0 };
  const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  return `
    <div class="session-row ${isChild ? "child" : ""}" data-id="${escapeHtml(session.sessionId)}">
      <div class="session-name">${escapeHtml(name)}</div>
      <div class="session-badge">${v1}${rating}${unreviewed}</div>
      <div class="session-meta">
        ${when ? chip(when, "when") : ""} ${version} ${chip(model)} ${chip(formatUsd(session.costUsd))} ${
          compare ? chip(compare, "estimate") : ""
        } ${chip(formatDuration(
          Date.parse(session.endedAt ?? 0) - Date.parse(session.startedAt ?? 0) || 0,
        ))}
        ${session.turns} turns · ${session.toolCalls} tools${session.errors ? ` · ${session.errors} errors` : ""}
      </div>
      <div class="session-progress" aria-label="reading progress">
        <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
          <span style="width:${percent}%"></span>
        </div>
        <span class="progress-label">${escapeHtml(progressLabel(progress))}</span>
      </div>
    </div>`;
}

function sessionOfNode(node) {
  return node.session ?? state.sessionsById.get(node.id) ?? null;
}

function treeHtml(nodes, depth = 0) {
  return (nodes ?? [])
    .map((node) => {
      const session = sessionOfNode(node);
      if (!session) return "";
      const kids = node.children?.length ? `<div class="children">${treeHtml(node.children, depth + 1)}</div>` : "";
      return `${rowFor(session, depth > 0)}${kids}`;
    })
    .join("");
}

/** flatten the (compact) tree into renderable rows while keeping indent depth. */
function flattenTree(nodes, depth = 0, out = []) {
  for (const node of nodes ?? []) {
    const session = sessionOfNode(node);
    if (session) out.push({ session, depth });
    flattenTree(node.children ?? [], depth + 1, out);
  }
  return out;
}

function filteredSessions() {
  const q = $("session-search").value.trim().toLowerCase();
  const needs = $("needs-review").checked;
  const hash = $("hash-filter").value.trim();
  const direction = $("hash-direction").value;
  let list = state.sessions;
  if (hash) {
    const versionFilter =
      direction === "before"
        ? { before: hash }
        : direction === "after"
          ? { after: hash }
          : direction === "only"
            ? { only: hash }
            : { contains: hash };
    list = filterByHash(list, versionFilter);
  }
  return list.filter((s) => {
    if (needs && s.reviewed) return false;
    if (!q) return true;
    return `${s.sessionId} ${s.runId ?? ""} ${(s.models ?? []).join(" ")} ${(s.dudeVersions ?? []).join(" ")}`
      .toLowerCase()
      .includes(q);
  });
}

function hasActiveFilters() {
  return Boolean(
    $("session-search").value.trim() || $("needs-review").checked || $("hash-filter").value.trim(),
  );
}

function updateStatsLine() {
  const st = state.stats;
  if (!st) {
    $("stats-line").textContent = "";
    return;
  }
  const model = comparisonModel(state.compareModelId);
  const compareTotal = model
    ? state.sessions.reduce((sum, session) => sum + estimateCost(session, model), 0)
    : 0;
  $("stats-line").textContent = `${st.sessions} sessions · ${formatUsd(st.costUsd)} · ${
    st.needsReview
  } need review${model && compareTotal > 0 ? ` · ~${formatUsd(compareTotal)} on ${model.shortName}` : ""}`;
}

/** append streamed rows directly, so the first batch paints without waiting. */
function appendStreamRows(rows) {
  if (!rows.length || hasActiveFilters()) return;
  const list = $("session-list");
  list.insertAdjacentHTML("beforeend", rows.map((r) => rowFor(r.session, r.depth > 0)).join(""));
  onListReveal([...list.querySelectorAll(".session-row")].slice(-rows.length));
  updateStatsLine();
}

function renderList() {
  const token = ++listRenderToken;
  clearTimeout(listRenderTimer);
  const allowed = new Set(filteredSessions().map((s) => s.sessionId));
  const filterNodes = (nodes) =>
    nodes
      .map((n) => {
        const children = filterNodes(n.children ?? []);
        const session = sessionOfNode(n);
        const keep = (session && allowed.has(session.sessionId)) || children.length;
        return keep ? { ...n, children } : null;
      })
      .filter(Boolean);

  let rows;
  if (state.sessions.length && state.tree.length) {
    rows = flattenTree(filterNodes(state.tree));
  } else {
    rows = filteredSessions().map((session) => ({ session, depth: 0 }));
  }

  const list = $("session-list");
  list.innerHTML = "";
  updateStatsLine();

  let offset = 0;
  const appendBatch = () => {
    if (token !== listRenderToken) return;
    const batch = rows.slice(offset, offset + LIST_BATCH_SIZE);
    if (!batch.length) return;
    list.insertAdjacentHTML("beforeend", batch.map((r) => rowFor(r.session, r.depth > 0)).join(""));
    onListReveal([...list.querySelectorAll(".session-row")].slice(-batch.length));
    offset += batch.length;
    if (offset < rows.length) listRenderTimer = setTimeout(appendBatch, 0);
  };
  appendBatch();
}

function renderVersionOptions() {
  const timeline = versionTimeline(state.sessions);
  $("hash-options").innerHTML = timeline
    .map(
      (v) =>
        `<option value="${escapeHtml(shortHash(v.hash))}">${escapeHtml(v.hash)} · ${v.count} session${v.count === 1 ? "" : "s"}</option>`,
    )
    .join("");
}

function applyOverview(data) {
  state.sessions = data.sessions;
  state.sessionsById = new Map(data.sessions.map((s) => [s.sessionId, s]));
  state.tree = data.tree;
  state.stats = data.stats;
  renderVersionOptions();
  renderList();
}

/**
 * Initial load is an NDJSON stream: stats first, then session rows in tree
 * order, then the compact tree. The browser appends rows as they arrive
 * instead of waiting for the whole overview payload.
 */
async function loadList() {
  const token = ++streamToken;
  streamAbort?.abort();
  const ac = new AbortController();
  streamAbort = ac;
  clearTimeout(listRenderTimer);
  listRenderToken += 1; // cancel any queued renderList batches

  state.sessions = [];
  state.sessionsById = new Map();
  state.tree = [];
  state.stats = null;
  const list = $("session-list");
  list.innerHTML = "";
  updateStatsLine();

  let res;
  try {
    /** @type {Record<string, string>} */
    const headers = {};
    if (state.token) headers.authorization = `Bearer ${state.token}`;
    res = await fetch("/api/overview/stream", { headers, signal: ac.signal });
  } catch (e) {
    if (ac.signal.aborted || token !== streamToken) return;
    throw e;
  }
  // token protection goes through api() so the prompt-and-retry path is shared
  if (res.status === 401 || !res.ok || !res.body) {
    if (ac.signal.aborted || token !== streamToken) return;
    applyOverview(await api("/api/overview"));
    return;
  }

  const consume = (event) => {
    if (event.type === "stats") {
      state.stats = event.stats;
      updateStatsLine();
    } else if (event.type === "sessions") {
      for (const row of event.rows ?? []) {
        state.sessions.push(row.session);
        state.sessionsById.set(row.session.sessionId, row.session);
      }
      appendStreamRows(event.rows ?? []);
    } else if (event.type === "tree") {
      state.tree = event.tree ?? [];
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (token !== streamToken || ac.signal.aborted) {
        ac.abort();
        return;
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) consume(JSON.parse(line));
      }
    }
    if (buffer.trim()) consume(JSON.parse(buffer));
  } catch (e) {
    if (token !== streamToken || ac.signal.aborted) return;
    // partial stream: fall back to the one-shot endpoint so the list is complete
    applyOverview(await api("/api/overview"));
    return;
  }

  streamAbort = null;
  renderVersionOptions();
  // if the user typed a filter while the stream was running we skipped appends;
  // re-render now that every session is in state.
  if (hasActiveFilters()) renderList();
}

function itemBody(item) {
  if (item.kind === "systemPrompt") {
    return `<div class="section-label">persisted system prompt (pi + dude prompt)</div><div class="result-box"><pre>${escapeHtml(item.text ?? "")}</pre></div>
      ${item.truncated ? `<div class="card-actions"><button class="secondary load-full" data-item="${escapeHtml(item.id)}">load full prompt</button></div>` : ""}`;
  }
  if (item.kind === "user") return `<div class="card-body">${escapeHtml(item.text ?? "")}</div>`;
  if (item.kind === "assistant") {
    const thinking = item.thinking
      ? `<div class="section-label">thinking</div><details><summary class="muted">show thinking</summary><div class="card-body thinking">${escapeHtml(item.thinking)}</div></details>`
      : "";
    return `${thinking}<div class="card-body">${escapeHtml(item.text ?? "")}</div>`;
  }
  if (item.kind === "toolCall") {
    const args = item.arguments == null ? "" : typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments, null, 2);
    const result = item.result
      ? `<div class="section-label">${item.result.isError ? "error" : "result"}${item.result.durationMs != null ? ` · ${formatDuration(item.result.durationMs)}` : ""}</div>
         <div class="result-box"><pre>${escapeHtml(item.result.preview ?? "")}</pre></div>
         ${item.result.truncated ? `<div class="card-actions"><button class="secondary load-full" data-item="${escapeHtml(item.id)}">load full result</button></div>` : ""}`
      : `<p class="muted">no result yet</p>`;
    return `<div class="section-label">arguments</div><div class="result-box"><pre>${escapeHtml(args)}</pre></div>${result}`;
  }
  if (item.kind === "toolResult") {
    return `<div class="result-box"><pre>${escapeHtml(item.result?.preview ?? "")}</pre></div>
      ${item.result?.truncated ? `<div class="card-actions"><button class="secondary load-full" data-item="${escapeHtml(item.id)}">load full result</button></div>` : ""}`;
  }
  return `<div class="card-body">${escapeHtml(JSON.stringify(item))}</div>`;
}

function annotationPill(item) {
  const a = item.annotation;
  if (!a) return "";
  const bits = [a.rating != null ? `${a.rating}/10` : null, ...(a.tags ?? []), a.note ? `“${a.note}”` : null].filter(Boolean);
  return `<span class="annotation-pill">✓ ${escapeHtml(bits.join(" · "))}</span>`;
}

/**
 * @param {number} index
 * @param {{ behavior?: ScrollBehavior }} [opts]
 */
function scrollToCard(index, { behavior = "auto" } = {}) {
  const track = $("card-track");
  const card = track.querySelector(`[data-index="${index}"]`);
  if (!card) return;
  const top = card.getBoundingClientRect().top - track.getBoundingClientRect().top + track.scrollTop;
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
  track.scrollTo({ top, behavior: reduceMotion ? "auto" : behavior });
}

function cardHtml(item, i) {
  const cost = Number(item.costUsd) || 0;
  return `
        <article class="card ${escapeHtml(item.kind)} ${item.isError ? "error" : ""}" data-index="${i}" data-item-id="${escapeHtml(item.id)}">
          <div class="card-kicker">
            <span>${escapeHtml(itemTitle(item))}</span>
            <span class="card-kicker-right">
              ${cost ? `<span>${formatUsd(cost)}</span>` : ""}
              <button class="card-annotate secondary" data-index="${i}" aria-label="annotate item">annotate</button>
            </span>
          </div>
          ${annotationPill(item)}
          ${itemBody(item)}
        </article>`;
}

/**
 * Build cards in small idle batches instead of one giant innerHTML write.
 * The first batch is centred on the resume card so reopening stays instant;
 * cards before/after it stream in on later frames without blocking input.
 */
function renderCards({ preservePosition = false, scroll = true } = {}) {
  const track = $("card-track");
  const token = ++cardRenderToken;
  const total = state.items.length;
  const anchor = Math.max(0, Math.min(state.activeIndex, Math.max(0, total - 1)));
  const initialCount = Math.min(CARD_INITIAL_BATCH, total);
  const start = Math.max(0, Math.min(anchor - Math.floor(initialCount / 2), total - initialCount));
  const end = Math.min(total, start + initialCount);

  track.innerHTML = "";
  if (state.observer) state.observer.disconnect();
  state.observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const target = /** @type {HTMLElement} */ (e.target);
        const idx = Number(target.dataset.index);
        if (idx !== state.activeIndex) state.activeIndex = idx;
        $("card-index").textContent = `${idx + 1} / ${state.items.length}`;
        queueProgress(idx);
        const item = state.items[idx];
        onCardActive(target);
        if (item) {
          const cost = Number(item.costUsd) || 0;
          onCostTick($("accumulated-cost"), Number(state.lastCost ?? 0), cost, formatUsd);
          state.lastCost = cost;
        }
      }
    },
    { root: track, threshold: 0.6 },
  );

  const observeRange = (from, to) => {
    for (const card of $$(track, ".card")) {
      const idx = Number(card.dataset.index);
      if (idx >= from && idx < to) state.observer.observe(card);
    }
  };
  const appendRange = (from, to) => {
    if (to <= from) return;
    track.insertAdjacentHTML("beforeend", state.items.slice(from, to).map((item, i) => cardHtml(item, from + i)).join(""));
    observeRange(from, to);
  };
  state.cardWindow = { start, end };
  state.observeRange = observeRange;

  appendRange(start, end);
  $("card-index").textContent = `${Math.min(anchor + 1, total)} / ${total}`;
  if (scroll) requestAnimationFrame(() => scrollToCard(anchor));

  // stream cards below the resume point first. cards above it load on demand
  // when the reader scrolls back toward the top, so opening a long session
  // never has to prepend thousands of cards just to reach the saved turn.
  let next = end;
  const later = () => {
    if (token !== cardRenderToken || next >= total) return;
    const stop = Math.min(total, next + CARD_BATCH_SIZE);
    appendRange(next, stop);
    state.cardWindow.end = stop;
    next = stop;
    if (next < total) requestAnimationFrame(later);
  };
  if (end < total) requestAnimationFrame(later);
  if (preservePosition) requestAnimationFrame(() => scrollToCard(state.activeIndex));
}

/**
 * Load the next batch of older cards above the current window. Called lazily
 * when the reader nears the top; preserves the visible card across the insert.
 */
function loadEarlierCards() {
  const track = $("card-track");
  const win = state.cardWindow;
  if (!state.current || !win || win.start <= 0) return;
  const from = Math.max(0, win.start - CARD_BATCH_SIZE);
  const to = win.start;
  const before = track.scrollHeight;
  track.insertAdjacentHTML("afterbegin", state.items.slice(from, to).map((item, i) => cardHtml(item, from + i)).join(""));
  win.start = from;
  state.observeRange?.(from, to);
  track.scrollTop += track.scrollHeight - before;
}

function queueProgress(index) {
  const item = state.items[index];
  if (!state.current || !item) return;
  const current = state.current.progress ?? {};
  if (current.index === index && current.itemId === item.id) return;
  pendingProgress = { index, itemId: item.id };
  clearTimeout(progressTimer);
  progressTimer = setTimeout(() => {
    flushProgress();
  }, 600);
}

async function flushProgress() {
  clearTimeout(progressTimer);
  progressTimer = null;
  const pending = pendingProgress;
  pendingProgress = null;
  const session = state.current;
  if (!pending || !session) return;
  try {
    const { session: updated } = await api(
      `/api/sessions/${encodeURIComponent(session.sessionId)}/progress`,
      { method: "POST", body: JSON.stringify(pending) },
    );
    if (state.current?.sessionId === updated.sessionId) state.current = { ...state.current, ...updated };
    const idx = state.sessions.findIndex((s) => s.sessionId === updated.sessionId);
    if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...updated };
  } catch {
    /* progress is best-effort; never block review */
  }
}

async function loadFull(itemId, btn) {
  try {
    const { item } = await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/items/${encodeURIComponent(itemId)}`);
    const idx = state.items.findIndex((i) => i.id === itemId);
    if (idx >= 0) {
      state.items[idx] = { ...state.items[idx], ...item };
      renderCards({ preservePosition: true });
    }
  } catch (e) {
    btn.textContent = "failed to load";
  }
}

function renderSessionRating() {
  const ctrl = $("rating-control");
  ctrl.innerHTML =
    ratingAnchors()
      .map((_, i) => `<button class="rate-btn" data-rating="${i + 1}">${i + 1}</button>`)
      .join("") + `<button class="reviewed-btn" data-reviewed="1">mark reviewed</button>`;
  const s = state.current;
  for (const btn of $$(ctrl, "[data-rating]")) {
    if (Number(btn.dataset.rating) === s.rating) btn.classList.add("active");
    btn.title = ratingAnchors()[Number(btn.dataset.rating) - 1];
    btn.addEventListener("click", () => rateSession(Number(btn.dataset.rating)));
  }
  const rev = /** @type {HTMLElement} */ (ctrl.querySelector("[data-reviewed]"));
  if (s.reviewed) rev.classList.add("active");
  rev.addEventListener("click", () => rateSession(null, true));
}

async function rateSession(rating, reviewed = false) {
  try {
    const body = reviewed ? { reviewed: true } : { rating };
    const { session } = await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/rating`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    state.current = { ...state.current, ...session };
    renderSessionRating();
    if (rating != null) onSessionRated($("rating-control"));
    const row = $("session-list").querySelector(`[data-id="${CSS.escape(session.sessionId)}"] .session-badge .chip.rating`);
    if (row) onRatingBadgePop(row);
    toast(rating != null ? `session rated ${rating}/10` : "marked reviewed");
  } catch (e) {
    toast("save failed");
  }
}

function openDrawer(index, { direction = "right", dragProgress = null } = {}) {
  const item = state.items[index];
  if (!item) return;
  state.drawerItem = item;
  // `direction` is the gesture: a right swipe pulls the sheet in from the
  // left edge, so that is also the edge dismissals retrace (left = back).
  const gesture = direction === "left" ? "left" : "right";
  state.drawerDirection = gesture === "right" ? "left" : "right";
  const a = item.annotation ?? {};
  state.drawerRating = a.rating ?? null;
  state.drawerTags = new Set(a.tags ?? []);
  $("drawer-title").textContent = `annotate ${itemTitle(item)}`;
  const ratingBox = $("item-rating");
  ratingBox.innerHTML = ratingAnchors()
    .map((label, i) => `<button class="rate-btn ${state.drawerRating === i + 1 ? "active" : ""}" data-rating="${i + 1}" title="${escapeHtml(label)}">${i + 1}</button>`)
    .join("");
  for (const btn of $$(ratingBox, "[data-rating]")) {
    btn.addEventListener("click", () => {
      state.drawerRating = Number(btn.dataset.rating);
      for (const b of $$(ratingBox, ".rate-btn")) b.classList.toggle("active", b === btn);
    });
  }
  const tagBox = $("item-tags");
  tagBox.innerHTML = ITEM_TAGS.map(
    (t) => `<button class="tag-btn ${state.drawerTags.has(t) ? "active" : ""}" data-tag="${t}">${t}</button>`,
  ).join("");
  for (const btn of $$(tagBox, "[data-tag]")) {
    btn.addEventListener("click", () => {
      const t = btn.dataset.tag;
      if (state.drawerTags.has(t)) state.drawerTags.delete(t);
      else state.drawerTags.add(t);
      btn.classList.toggle("active");
    });
  }
  $("item-note").value = a.note ?? "";
  const drawer = $("annotation-drawer");
  drawer.classList.remove("hidden");
  drawer.setAttribute("aria-hidden", "false");
  if (dragProgress != null) onAnnotationTrackOpen(drawer, dragProgress);
  else onAnnotationOpen(drawer, { direction: gesture });
}

function closeDrawer(direction = state.drawerDirection, { immediate = false } = {}) {
  const drawer = $("annotation-drawer");
  const hide = () => {
    drawer.classList.add("hidden");
    drawer.setAttribute("aria-hidden", "true");
  };
  state.drawerItem = null;
  if (immediate) return hide();
  onAnnotationClose(drawer, { direction, onComplete: hide });
}

async function saveDrawer() {
  const item = state.drawerItem;
  if (!item || !state.current) return;
  try {
    const { item: updated } = await api(
      `/api/sessions/${encodeURIComponent(state.current.sessionId)}/items/${encodeURIComponent(item.id)}/annotation`,
      {
        method: "POST",
        body: JSON.stringify({
          rating: state.drawerRating,
          tags: [...state.drawerTags],
          note: $("item-note").value.trim() || null,
        }),
      },
    );
    const idx = state.items.findIndex((i) => i.id === item.id);
    if (idx >= 0) state.items[idx] = { ...state.items[idx], annotation: updated.annotation };
    closeDrawer();
    renderCards({ preservePosition: true });
    toast("annotation saved");
  } catch (e) {
    toast("save failed");
  }
}

function renderCompareCost(session) {
  const header = $("compare-cost");
  if (header) header.textContent = compareCostText(session);
  const panel = $("cost-compare");
  if (panel) panel.innerHTML = costCompareHtml(session);
}

async function openSession(sessionId) {
  const { session, items } = await api(`/api/sessions/${encodeURIComponent(sessionId)}`);
  const resume = resumeIndex(items, session.progress);
  state.current = session;
  state.items = items;
  state.activeIndex = resume;
  state.lastCost = 0;
  $("session-title").textContent = session.runId || session.sessionId;
  const versionBits = (session.dudeVersions?.length ? session.dudeVersions : session.dudeVersion ? [session.dudeVersion] : [])
    .map((v) => shortHash(v))
    .join(" → ");
  const when = formatCentralDateTime(session.startedAt);
  $("session-sub").textContent = `${when ? `${when} · ` : ""}${session.models?.[0] ?? "unknown"}${session.source === "v1" ? " · v1" : ""}${versionBits ? ` · ${versionBits}` : ""}`;
  $("accumulated-cost").textContent = formatUsd(0);
  renderCompareCost(session);
  renderSessionRating();
  renderCards({ scroll: false });
  if (items.length) $("card-index").textContent = `${resume + 1} / ${items.length}`;
  // the screen transition clears its transform at the end, which can reset the
  // card track's scroll position — so wait for it, then glide to the saved turn.
  showScreen("review", "forward", {
    onComplete: () => requestAnimationFrame(() => {
      beginResumeGlide();
      scrollToCard(resume, { behavior: "smooth" });
      $("card-track").focus({ preventScroll: true });
    }),
  });
}

/**
 * Suppress lazy "load older cards" while the resume glide is still travelling
 * down from the top; otherwise it would prepend cards mid-animation. Ends on
 * scrollend (or a 2s fallback) and then checks whether we are actually at the top.
 */
function beginResumeGlide() {
  const track = $("card-track");
  resumeGliding = true;
  clearTimeout(resumeGlideTimer);
  track.removeEventListener("scrollend", finishResumeGlide);
  track.addEventListener("scrollend", finishResumeGlide);
  resumeGlideTimer = setTimeout(finishResumeGlide, 2000);
}

function finishResumeGlide() {
  const track = $("card-track");
  resumeGliding = false;
  clearTimeout(resumeGlideTimer);
  resumeGlideTimer = null;
  track.removeEventListener("scrollend", finishResumeGlide);
  if (track.scrollTop < CARD_PREFETCH_PX) loadEarlierCards();
}

/**
 * @param {string} name
 * @param {string} [direction]
 * @param {{ onComplete?: () => void }} [opts]
 */
function showScreen(name, direction = "forward", { onComplete } = {}) {
  const list = $("list-view");
  const review = $("review-view");
  const toReview = name === "review";
  const from = toReview ? list : review;
  const to = toReview ? review : list;
  if (from.classList.contains("hidden") && !to.classList.contains("hidden")) {
    onComplete?.();
    return;
  }
  const anim = onScreenTransition(from, to, { direction, onComplete });
  if (!anim) {
    from.classList.add("hidden");
    to.classList.remove("hidden");
    onComplete?.();
  }
}

async function backToList() {
  cardRenderToken += 1; // stop streaming cards for the view we are leaving
  closeDrawer(state.drawerDirection, { immediate: true });
  await flushProgress();
  showScreen("list", "back");
  loadList().catch(() => toast("refresh failed"));
}

// pointer swipe: native vertical scroll; horizontal right -> annotate, left -> list.
// touch-action: pan-y in css keeps the browser from stealing horizontal gestures.
// the annotation sheet follows the finger while swiping right, and swiping
// left on the open sheet pushes it back out (left = go back).
function wireGestures() {
  const track = $("card-track");
  const drawer = $("annotation-drawer");
  const clamp01 = (n) => Math.min(1, Math.max(0, n));
  let start = null;
  let last = null;
  let pointerId = null;
  let cardDrag = null;
  let drawerStart = null;
  let drawerLast = null;
  let drawerPointerId = null;
  let drawerDragging = false;

  const drawerWidth = () => drawer.offsetWidth || Math.min(window.innerWidth, 480) || 320;
  const openProgress = (x) => clamp01((x - start.x) / Math.min(drawerWidth() * 0.6, 280));
  const hideDrawer = () => {
    drawer.classList.add("hidden");
    drawer.setAttribute("aria-hidden", "true");
  };
  const settleCardDrag = (p) => {
    const drag = cardDrag;
    cardDrag = null;
    if (!drag?.opened || !p || !start) return false;
    const dx = p.x - start.x;
    const progress = openProgress(p.x);
    const open = progress >= 0.25 || dx >= 56;
    if (!open) state.drawerItem = null;
    onAnnotationSnap(drawer, { open, onComplete: open ? undefined : hideDrawer });
    return true;
  };

  const finish = (point) => {
    if (!start) return;
    const s = start;
    const p = point ?? last;
    const wasDragging = settleCardDrag(p);
    start = null;
    last = null;
    pointerId = null;
    if (!p || wasDragging) return;
    const decision = swipeDecision({ dx: p.x - s.x, dy: p.y - s.y });
    // with the sheet open, left goes back one level (close the sheet) rather
    // than jumping all the way out to the session list.
    if (state.drawerItem) {
      if (decision === "back") closeDrawer("left");
      return;
    }
    if (decision === "annotate") {
      openDrawer(s.index ?? state.activeIndex, { direction: "right" });
    }
    else if (decision === "back") backToList();
  };

  track.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    const card = eventTarget(e).closest(".card");
    start = { x: e.clientX, y: e.clientY, index: card ? Number(/** @type {HTMLElement} */ (card).dataset.index) : state.activeIndex };
    last = { ...start };
    cardDrag = null;
    pointerId = e.pointerId;
    // explicit capture keeps pointerup on the track even when the finger
    // leaves a card mid-swipe (mobile safari sometimes drops it otherwise).
    try {
      track.setPointerCapture(e.pointerId);
    } catch {}
  });
  track.addEventListener("pointermove", (e) => {
    if (!start || e.pointerId !== pointerId) return;
    last = { x: e.clientX, y: e.clientY };
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    // reveal the sheet as soon as the gesture is clearly horizontal-right,
    // then let it track the finger instead of waiting for pointerup.
    if (!cardDrag && dx > 10 && Math.abs(dx) > Math.abs(dy) * 1.15) {
      openDrawer(start.index ?? state.activeIndex, { direction: "right", dragProgress: 0 });
      cardDrag = { opened: true };
    }
    if (cardDrag?.opened) onAnnotationTrackOpen(drawer, openProgress(e.clientX));
  });
  track.addEventListener("pointerup", (e) => {
    if (!pointerId || e.pointerId !== pointerId) return;
    finish({ x: e.clientX, y: e.clientY });
  });
  track.addEventListener("pointercancel", () => finish(last));
  track.addEventListener("lostpointercapture", () => finish(last));

  // swipe-left on the open annotation sheet = go back to the card view.
  const finishDrawer = (point) => {
    if (!drawerStart) return;
    const p = point ?? drawerLast ?? drawerStart;
    const dx = p.x - drawerStart.x;
    const wasDragging = drawerDragging;
    drawerStart = null;
    drawerLast = null;
    drawerPointerId = null;
    drawerDragging = false;
    if (!wasDragging) return;
    const progress = clamp01(-dx / drawerWidth());
    if (progress >= 0.25 || dx <= -56) closeDrawer("left");
    else onAnnotationSnap(drawer, { open: true });
  };
  drawer.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    if (eventTarget(e).closest("textarea, input, button, a")) return;
    drawerStart = { x: e.clientX, y: e.clientY };
    drawerLast = { ...drawerStart };
    drawerPointerId = e.pointerId;
    drawerDragging = false;
    try {
      drawer.setPointerCapture(e.pointerId);
    } catch {}
  });
  drawer.addEventListener("pointermove", (e) => {
    if (!drawerStart || e.pointerId !== drawerPointerId) return;
    drawerLast = { x: e.clientX, y: e.clientY };
    const dx = e.clientX - drawerStart.x;
    const dy = e.clientY - drawerStart.y;
    if (!drawerDragging && dx < -8 && Math.abs(dx) > Math.abs(dy) * 1.15) drawerDragging = true;
    if (drawerDragging) onAnnotationTrackClose(drawer, clamp01(-dx / drawerWidth()));
  });
  drawer.addEventListener("pointerup", (e) => {
    if (!drawerPointerId || e.pointerId !== drawerPointerId) return;
    finishDrawer({ x: e.clientX, y: e.clientY });
  });
  drawer.addEventListener("pointercancel", () => finishDrawer(drawerLast));
  drawer.addEventListener("lostpointercapture", () => finishDrawer(drawerLast));

  window.addEventListener("keydown", (e) => {
    if ($("review-view").classList.contains("hidden")) return;
    if (e.key === "Escape") return closeDrawer();
    if (e.key === "ArrowRight") {
      e.preventDefault();
      return openDrawer(state.activeIndex, { direction: "right" });
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      return state.drawerItem ? closeDrawer("left") : backToList();
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.max(0, Math.min(state.items.length - 1, state.activeIndex + (e.key === "ArrowDown" ? 1 : -1)));
      track.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: "start" });
    }
  });
}

function wireChrome() {
  $("back-button").addEventListener("click", backToList);
  $("compare-model").addEventListener("change", (e) => {
    state.compareModelId = eventTarget(e).value;
    localStorage.setItem("compare_model", state.compareModelId);
    updateStatsLine();
    renderList();
  });
  $("session-search").addEventListener("input", renderList);
  $("needs-review").addEventListener("change", renderList);
  $("hash-filter").addEventListener("input", renderList);
  $("hash-direction").addEventListener("change", renderList);
  $("drawer-cancel").addEventListener("click", closeDrawer);
  // card-track is virtualised in both directions; pull in older cards lazily
  $("card-track").addEventListener("scroll", () => {
    if (resumeGliding) return;
    if ($("card-track").scrollTop < CARD_PREFETCH_PX) loadEarlierCards();
  }, { passive: true });
  $("drawer-save").addEventListener("click", saveDrawer);
  // delegated so batched rows/cards do not need a listener per element
  $("session-list").addEventListener("click", (e) => {
    const row = eventTarget(e).closest(".session-row");
    if (row) openSession(/** @type {HTMLElement} */ (row).dataset.id);
  });
  $("card-track").addEventListener("click", (e) => {
    const full = eventTarget(e).closest(".load-full");
    if (full) return loadFull(/** @type {HTMLElement} */ (full).dataset.item, full);
    const annotate = eventTarget(e).closest(".card-annotate");
    if (annotate) return openDrawer(Number(/** @type {HTMLElement} */ (annotate).dataset.index));
  });
}

initJuice();
renderCompareOptions();
wireChrome();
wireGestures();
window.addEventListener("pagehide", () => flushProgress());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushProgress();
});
loadList().catch((e) => {
  $("session-list").innerHTML = `<p class="muted">could not load sessions: ${escapeHtml(e.message)}</p>`;
});
