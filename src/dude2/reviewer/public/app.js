/**
 * mobile-first session reviewer SPA. no framework, no build step.
 * gesture/view helpers live in shared.js; motion lives in juice.js.
 */
import {
  formatUsd,
  formatDuration,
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

const $ = (id) => document.getElementById(id);
const state = {
  sessions: [],
  tree: [],
  stats: null,
  current: null,
  items: [],
  activeIndex: 0,
  drawerItem: null,
  drawerDirection: "right",
  drawerRating: null,
  drawerTags: new Set(),
  token: localStorage.getItem("review_token") ?? null,
};

let progressTimer = null;
let pendingProgress = null;

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function api(path, opts = {}) {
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

function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), 1800);
}

function chip(text, cls = "") {
  return `<span class="chip ${cls}">${escapeHtml(text)}</span>`;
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
  const name = session.runId || session.sessionId;
  const progress = session.progress ?? { total: session.itemCount ?? 0 };
  const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  return `
    <div class="session-row ${isChild ? "child" : ""}" data-id="${escapeHtml(session.sessionId)}">
      <div class="session-name">${escapeHtml(name)}</div>
      <div class="session-badge">${v1}${rating}${unreviewed}</div>
      <div class="session-meta">
        ${version} ${chip(model)} ${chip(formatUsd(session.costUsd))} ${chip(formatDuration(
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

function treeHtml(nodes, depth = 0) {
  return (nodes ?? [])
    .map((node) => {
      const kids = node.children?.length ? `<div class="children">${treeHtml(node.children, depth + 1)}</div>` : "";
      return `${rowFor(node.session, depth > 0)}${kids}`;
    })
    .join("");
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

function renderList() {
  const allowed = new Set(filteredSessions().map((s) => s.sessionId));
  const filterNodes = (nodes) =>
    nodes
      .map((n) => {
        const children = filterNodes(n.children ?? []);
        const keep = allowed.has(n.session.sessionId) || children.length;
        return keep ? { ...n, children } : null;
      })
      .filter(Boolean);
  if (state.sessions.length && state.tree.length) {
    $("session-list").innerHTML = treeHtml(filterNodes(state.tree));
  } else {
    $("session-list").innerHTML = filteredSessions().map((s) => rowFor(s)).join("");
  }
  const st = state.stats;
  $("stats-line").textContent = st
    ? `${st.sessions} sessions · ${formatUsd(st.costUsd)} · ${st.needsReview} need review`
    : "";
  const rows = [...$("session-list").querySelectorAll(".session-row")];
  onListReveal(rows);
  for (const row of rows) row.addEventListener("click", () => openSession(row.dataset.id));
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

async function loadList() {
  const [sessions, tree, stats] = await Promise.all([
    api("/api/sessions"),
    api("/api/tree"),
    api("/api/stats"),
  ]);
  state.sessions = sessions.sessions;
  state.tree = tree.tree;
  state.stats = stats;
  renderVersionOptions();
  renderList();
}

function itemBody(item) {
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

function scrollToCard(index) {
  const card = $("card-track").querySelector(`[data-index="${index}"]`);
  if (card) card.scrollIntoView({ block: "start" });
}

function renderCards(preservePosition = false) {
  const track = $("card-track");
  track.innerHTML = state.items
    .map((item, i) => {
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
    })
    .join("");
  for (const btn of track.querySelectorAll(".load-full")) {
    btn.addEventListener("click", () => loadFull(btn.dataset.item, btn));
  }
  for (const btn of track.querySelectorAll(".card-annotate")) {
    btn.addEventListener("click", () => openDrawer(Number(btn.dataset.index)));
  }
  $("card-index").textContent = `0 / ${state.items.length}`;
  // observe cards for active-card juice + cost ticker
  if (state.observer) state.observer.disconnect();
  state.observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const idx = Number(e.target.dataset.index);
        if (idx !== state.activeIndex) state.activeIndex = idx;
        $("card-index").textContent = `${idx + 1} / ${state.items.length}`;
        queueProgress(idx);
        const item = state.items[idx];
        onCardActive(e.target);
        if (item) {
          const cost = Number(item.costUsd) || 0;
          onCostTick($("accumulated-cost"), Number(state.lastCost ?? 0), cost, formatUsd);
          state.lastCost = cost;
        }
      }
    },
    { root: track, threshold: 0.6 },
  );
  for (const card of track.querySelectorAll(".card")) state.observer.observe(card);
  if (preservePosition) {
    requestAnimationFrame(() => {
      scrollToCard(state.activeIndex);
      $("card-index").textContent = `${state.activeIndex + 1} / ${state.items.length}`;
    });
  }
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
      renderCards(true);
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
  for (const btn of ctrl.querySelectorAll("[data-rating]")) {
    if (Number(btn.dataset.rating) === s.rating) btn.classList.add("active");
    btn.title = ratingAnchors()[Number(btn.dataset.rating) - 1];
    btn.addEventListener("click", () => rateSession(Number(btn.dataset.rating)));
  }
  const rev = ctrl.querySelector("[data-reviewed]");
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
  state.drawerDirection = direction === "left" ? "left" : "right";
  const a = item.annotation ?? {};
  state.drawerRating = a.rating ?? null;
  state.drawerTags = new Set(a.tags ?? []);
  $("drawer-title").textContent = `annotate ${itemTitle(item)}`;
  const ratingBox = $("item-rating");
  ratingBox.innerHTML = ratingAnchors()
    .map((label, i) => `<button class="rate-btn ${state.drawerRating === i + 1 ? "active" : ""}" data-rating="${i + 1}" title="${escapeHtml(label)}">${i + 1}</button>`)
    .join("");
  for (const btn of ratingBox.querySelectorAll("[data-rating]")) {
    btn.addEventListener("click", () => {
      state.drawerRating = Number(btn.dataset.rating);
      for (const b of ratingBox.querySelectorAll(".rate-btn")) b.classList.toggle("active", b === btn);
    });
  }
  const tagBox = $("item-tags");
  tagBox.innerHTML = ITEM_TAGS.map(
    (t) => `<button class="tag-btn ${state.drawerTags.has(t) ? "active" : ""}" data-tag="${t}">${t}</button>`,
  ).join("");
  for (const btn of tagBox.querySelectorAll("[data-tag]")) {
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
  else onAnnotationOpen(drawer, { direction: state.drawerDirection });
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
    renderCards(true);
    toast("annotation saved");
  } catch (e) {
    toast("save failed");
  }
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
  $("session-sub").textContent = `${session.models?.[0] ?? "unknown"}${session.source === "v1" ? " · v1" : ""}${versionBits ? ` · ${versionBits}` : ""}`;
  $("accumulated-cost").textContent = formatUsd(0);
  showScreen("review", "forward");
  renderSessionRating();
  renderCards();
  if (items.length) $("card-index").textContent = `${resume + 1} / ${items.length}`;
  // wait a frame so the cards are laid out before jumping to the saved turn
  requestAnimationFrame(() => {
    scrollToCard(resume);
    $("card-track").focus({ preventScroll: true });
  });
}

function showScreen(name, direction = "forward") {
  const list = $("list-view");
  const review = $("review-view");
  const toReview = name === "review";
  const from = toReview ? list : review;
  const to = toReview ? review : list;
  if (from.classList.contains("hidden") && !to.classList.contains("hidden")) return;
  const anim = onScreenTransition(from, to, { direction });
  if (!anim) {
    from.classList.add("hidden");
    to.classList.remove("hidden");
  }
}

async function backToList() {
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
    const card = e.target?.closest?.(".card");
    start = { x: e.clientX, y: e.clientY, index: card ? Number(card.dataset.index) : state.activeIndex };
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
    if (e.target?.closest?.("textarea, input, button, a")) return;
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
  $("session-search").addEventListener("input", renderList);
  $("needs-review").addEventListener("change", renderList);
  $("hash-filter").addEventListener("input", renderList);
  $("hash-direction").addEventListener("change", renderList);
  $("drawer-cancel").addEventListener("click", closeDrawer);
  $("drawer-save").addEventListener("click", saveDrawer);
}

initJuice();
wireChrome();
wireGestures();
window.addEventListener("pagehide", () => flushProgress());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushProgress();
});
loadList().catch((e) => {
  $("session-list").innerHTML = `<p class="muted">could not load sessions: ${escapeHtml(e.message)}</p>`;
});
