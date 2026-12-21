/** boot the carousel shell. runtime config comes from the generated config.json. */
import { reviewerCommand, health } from "./api.js";
import { createCarousel, animated } from "./views/carousel.js";
import { filterSessions, openSearch } from "./views/search.js";
import { renderSessionPreview } from "./views/session.js";
import { renderConversation, appendStream, resetStream } from "./views/conversation.js";
import { renderRating, saveSessionRating } from "./views/annotate.js";
import { submitPrompt, openFullUi } from "./views/quick.js";
import { scatterQtLayer } from "./qt.js";
import { initJuice } from "./juice.js";
import { mergeKeymap, applyKeymap } from "./keymap.js";
import { log, markBooted, showBootFailure } from "./log.js";

const cfg = globalThis.__DUDE2_CONFIG__ ?? {};
const quickMode = globalThis.__DUDE2_QUICK__ === true || new URLSearchParams(location.search).get("quick") === "1";
const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

const $ = (id) => document.getElementById(id);
const carousel = createCarousel({ root: $("carousel"), cards: $("cards"), onChange: (session) => {
  if (session) renderSessionPreview($("session-preview"), session);
} });
let currentSession = null;
let followUpController = null;

function initTheme() {
  document.documentElement.dataset.theme = cfg.theme ?? "midnight";
  document.body.classList.toggle("reduced-motion", !animated({ reducedMotion: reduced, appDisabled: cfg.animations === false }));
}

function scatterQt() {
  scatterQtLayer({ layer: $("qt-layer"), seed: cfg.qtSeed ?? 7, images: cfg.qtPics ?? [], count: cfg.qtCount ?? 6 });
}

async function detectConnection() {
  const el = $("connection-state");
  try {
    const result = await health();
    el.textContent = result?.reviewer ? "online" : "bridge up";
    el.dataset.state = result?.reviewer ? "online" : "degraded";
    log.info("health", `reviewer=${Boolean(result?.reviewer)} bridge=${Boolean(result?.bridge)}`);
  } catch (err) {
    el.textContent = `offline · ${cfg.reviewerUrl ?? "reviewer"}`;
    el.dataset.state = "offline";
    log.warn("health", `probe failed: ${err?.message ?? err}`);
  }
}

async function loadSessions() {
  try {
    log.info("sessions", `loading from ${cfg.reviewerUrl ?? "reviewer"}`);
    const data = await reviewerCommand("list_sessions", {});
    const sessions = data?.sessions ?? data ?? [];
    carousel.setSessions(sessions);
    log.info("sessions", `rendered ${sessions.length} card(s)`);
    const focusRun = globalThis.sessionStorage?.getItem("dude2.focusRun");
    if (focusRun) {
      const index = carousel.sessions.findIndex((s) => s.runId === focusRun || s.sessionId === focusRun);
      if (index >= 0) carousel.snapToIndex(index);
      globalThis.sessionStorage?.removeItem("dude2.focusRun");
    }
  } catch (err) {
    log.error("sessions", `load failed: ${err?.message ?? err}`);
    carousel.setSessions([]);
  }
}

async function openConversation(session) {
  if (!session) return;
  closeConversation();
  currentSession = session;
  const panel = $("conversation");
  panel.classList.remove("hidden");
  $("carousel").classList.add("blurred");
  $("conversation-title").textContent = session.title || session.sessionId;
  const status = $("conversation-status");
  status.textContent = "loading…";
  status.dataset.state = "";
  $("conversation-items").innerHTML = "";
  try {
    log.info("conversation", `loading ${session.sessionId}`);
    const detail = await reviewerCommand("session_detail", { sessionId: session.sessionId });
    renderConversation($("conversation-items"), detail);
    status.textContent = `${(detail?.items ?? []).length} items`;
    status.dataset.state = "online";
    log.info("conversation", `rendered ${(detail?.items ?? []).length} item(s)`);
  } catch (err) {
    status.textContent = `failed · ${err?.message ?? err}`;
    status.dataset.state = "offline";
    log.error("conversation", `load failed: ${err?.message ?? err}`);
  }
  $("conversation-input").focus();
}

function closeConversation() {
  followUpController?.abort();
  followUpController = null;
  currentSession = null;
  $("conversation")?.classList.add("hidden");
  $("carousel")?.classList.remove("blurred");
  resetStream($("conversation-stream"));
}

async function sendFollowUp(event) {
  event.preventDefault();
  const input = $("conversation-input");
  const prompt = input.value;
  if (!prompt.trim() || !currentSession) return;
  input.value = "";
  const bridge = cfg.bridgeUrl ?? "";
  const stream = $("conversation-stream");
  resetStream(stream);
  if (!bridge) {
    appendStream(stream, "[error] no bridge configured (set bridgeUrl in config.json)");
    return;
  }
  const status = $("conversation-status");
  status.textContent = "sending…";
  status.dataset.state = "";
  followUpController?.abort();
  followUpController = new AbortController();
  try {
    await submitPrompt({
      endpoint: bridge,
      prompt,
      output: stream,
      token: cfg.token ?? null,
      parentRunId: currentSession.runId,
      resume: true,
      signal: followUpController.signal,
      enabled: animated({ reducedMotion: reduced, appDisabled: cfg.animations === false }),
      onRun: () => { status.textContent = "running…"; },
      onDone: () => {
        status.textContent = "done";
        status.dataset.state = "online";
      },
    });
  } catch (err) {
    if (err?.name !== "AbortError") {
      log.error("quick", `follow-up failed: ${err?.message ?? err}`);
      appendStream(stream, `\n[error] ${err?.message ?? err}`);
    }
  } finally {
    followUpController = null;
    // refresh the transcript so the follow-up shows up as normal items.
    if (currentSession) {
      const session = currentSession;
      try {
        const detail = await reviewerCommand("session_detail", { sessionId: session.sessionId });
        renderConversation($("conversation-items"), detail);
      } catch { /* keep the streamed text visible */ }
    }
  }
}

function bindShell() {
  let lastQuickRun = null;
  const keymap = mergeKeymap(cfg.keymap ?? {});
  applyKeymap(document.body, keymap, {
    next: () => carousel.snapToIndex(carousel.activeIndex + 1),
    prev: () => carousel.snapToIndex(carousel.activeIndex - 1),
    open: () => openConversation(currentSession ?? carousel.sessions[carousel.activeIndex]),
    search: () => toggleSearch(),
    quick: () => showQuick(),
    back: () => hidePanels(),
  });

  $("cards").addEventListener("click", (event) => {
    const card = event.target.closest(".session-card");
    if (!card) return;
    const index = Number(card.dataset.index);
    openConversation(carousel.sessions[index]);
  });
  $("conversation-close").addEventListener("click", closeConversation);
  $("conversation-form").addEventListener("submit", sendFollowUp);

  $("quick-toggle").addEventListener("click", showQuick);
  $("quick-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const prompt = $("quick-input").value;
    if (!prompt.trim()) return;
    $("quick-input").value = "";
    const output = $("quick-output");
    const bridge = cfg.bridgeUrl ?? "";
    if (!bridge) {
      output.textContent = "[error] no bridge configured (set bridgeUrl in config.json)";
      return;
    }
    try {
      await submitPrompt({
        endpoint: bridge,
        prompt,
        output,
        token: cfg.token ?? null,
        enabled: animated({ reducedMotion: reduced, appDisabled: cfg.animations === false }),
        onRun: (runId) => { lastQuickRun = runId; },
      });
    } catch (err) {
      log.error("quick", `submit failed: ${err?.message ?? err}`);
      output.textContent += `\n[error] ${err?.message ?? err}\n(quick needs the desktop bridge — is it running at ${bridge}?)`;
    }
  });
  $("quick-full").addEventListener("click", () => openFullUi(lastQuickRun));
}

function toggleSearch() {
  const input = $("search");
  if (input.hidden) {
    input.hidden = false;
    openSearch({ input, list: $("search-panel"), sessions: carousel.sessions, onOpen: (s) => {
      $("search-panel").hidden = true;
      input.hidden = true;
      $("search-panel").innerHTML = "";
      renderSessionPreview($("session-preview"), s);
    }});
    $("search-panel").hidden = false;
  } else {
    input.hidden = true;
    $("search-panel").hidden = true;
  }
}

function showQuick() {
  $("quick").classList.remove("hidden");
  $("quick-input").focus();
}

function hidePanels() {
  for (const id of ["quick", "session-preview", "annotate"]) $(id).classList.add("hidden");
  closeConversation();
}

function route() {
  if (quickMode) {
    $("carousel").classList.add("hidden");
    showQuick();
  }
}

export function boot() {
  try {
    log.info("boot", `booting theme=${cfg.theme ?? "midnight"} quick=${quickMode}`);
    initTheme();
    log.debug("boot", "theme ready");
    initJuice({ reducedMotion: reduced });
    scatterQt();
    log.debug("boot", "background ready");
    bindShell();
    log.debug("boot", "shell bound");
    route();
    detectConnection();
    loadSessions();
    markBooted();
    return { carousel };
  } catch (err) {
    log.error("boot", `boot failed: ${err?.stack ?? err}`);
    showBootFailure(`boot failed: ${err?.message ?? err}`);
    throw err;
  }
}

if (typeof document !== "undefined") {
  log.info("boot", "app.js loaded");
  boot();
}
