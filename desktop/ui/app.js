/** boot the carousel shell. runtime config comes from the generated config.json. */
import { reviewerCommand, health } from "./api.js";
import { createCarousel, animated } from "./views/carousel.js";
import { filterSessions, openSearch } from "./views/search.js";
import { renderSessionPreview } from "./views/session.js";
import { renderRating, saveSessionRating } from "./views/annotate.js";
import { submitPrompt, openFullUi } from "./views/quick.js";
import { scatterQtLayer } from "./qt.js";
import { initJuice } from "./juice.js";
import { mergeKeymap, applyKeymap } from "./keymap.js";

const cfg = globalThis.__DUDE2_CONFIG__ ?? {};
const quickMode = globalThis.__DUDE2_QUICK__ === true || new URLSearchParams(location.search).get("quick") === "1";
const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

const $ = (id) => document.getElementById(id);
const carousel = createCarousel({ root: $("carousel"), cards: $("cards"), onChange: (session) => {
  if (session) renderSessionPreview($("session-preview"), session);
} });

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
  } catch {
    el.textContent = `offline · ${cfg.reviewerUrl ?? "reviewer"}`;
    el.dataset.state = "offline";
  }
}

async function loadSessions() {
  try {
    const data = await reviewerCommand("list_sessions", {});
    carousel.setSessions(data?.sessions ?? data ?? []);
    const focusRun = globalThis.sessionStorage?.getItem("dude2.focusRun");
    if (focusRun) {
      const index = carousel.sessions.findIndex((s) => s.runId === focusRun || s.sessionId === focusRun);
      if (index >= 0) carousel.snapToIndex(index);
      globalThis.sessionStorage?.removeItem("dude2.focusRun");
    }
  } catch {
    carousel.setSessions([]);
  }
}

function bindShell() {
  let lastQuickRun = null;
  const keymap = mergeKeymap(cfg.keymap ?? {});
  applyKeymap(document.body, keymap, {
    next: () => carousel.snapToIndex(carousel.activeIndex + 1),
    prev: () => carousel.snapToIndex(carousel.activeIndex - 1),
    search: () => toggleSearch(),
    quick: () => showQuick(),
    back: () => hidePanels(),
  });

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
}

function route() {
  if (quickMode) {
    $("carousel").classList.add("hidden");
    showQuick();
  }
}

export function boot() {
  initTheme();
  initJuice({ reducedMotion: reduced });
  scatterQt();
  bindShell();
  route();
  detectConnection();
  loadSessions();
  return { carousel };
}

if (typeof document !== "undefined") boot();
