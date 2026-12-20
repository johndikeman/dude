// standalone injection for .pi/skills/ui-screenshot/shot.mjs.
// mocks the tauri command layer with no backend so the shell renders without a
// binary. for real session rows, generate injection from test/ui-render/snap-inject.mjs.
(() => {
  window.__DUDE2_CONFIG__ = {
    theme: "midnight",
    reviewerUrl: "https://vps.bream-hexatonic.ts.net",
    bridgeUrl: "https://vps.bream-hexatonic.ts.net/desk",
    qtPics: [],
    qtCount: 0,
    animations: false,
  };
  const SESSIONS = window.__SHOT_DATA__?.sessions ?? [];
  window.__TAURI__ = {
    core: {
      invoke: async (name, args) => {
        if (name === "config") return window.__DUDE2_CONFIG__;
        if (name === "health") return { ok: true, reviewer: SESSIONS.length > 0, bridge: false };
        if (name === "list_sessions") return { sessions: SESSIONS };
        if (name === "session_detail") {
          const session = SESSIONS.find((s) => s.sessionId === args?.sessionId) || null;
          return { session, items: [] };
        }
        return {};
      },
    },
  };
})();
