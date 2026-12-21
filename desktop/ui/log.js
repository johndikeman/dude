/**
 * boot + runtime logging shared by the shell. every line goes to the webview
 * console and to the rust log via the `desktop_log` command, so a blank window
 * still leaves a trail in ~/.local/state/dude2-desktop/desktop.log.
 */

const MAX_MESSAGE = 4000;

export function trimMessage(value) {
  const text = String(value ?? "");
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text;
}

export function formatArg(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || value.message || String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function invokeLog() {
  const invoke = globalThis.__TAURI__?.core?.invoke ?? globalThis.__TAURI__?.invoke;
  return typeof invoke === "function" ? invoke : null;
}

export function createLogger({ invoke = null, sink = globalThis.console, now = () => Date.now() } = {}) {
  const send = (level, target, message) => {
    const clean = trimMessage(message);
    const line = `${level} ${target}: ${clean}`;
    try {
      if (level === "error") sink?.error?.(`[dude2] ${line}`);
      else if (level === "warn") sink?.warn?.(`[dude2] ${line}`);
      else sink?.log?.(`[dude2] ${line}`);
    } catch { /* console can be unavailable during early boot */ }
    const fn = invoke ?? invokeLog();
    if (fn) {
      try {
        const pending = fn("desktop_log", { level, target, message: clean });
        pending?.catch?.(() => {});
      } catch { /* logging must never break the ui */ }
    }
    return line;
  };
  return {
    debug: (target, ...args) => send("debug", target, args.map(formatArg).join(" ")),
    info: (target, ...args) => send("info", target, args.map(formatArg).join(" ")),
    warn: (target, ...args) => send("warn", target, args.map(formatArg).join(" ")),
    error: (target, ...args) => send("error", target, args.map(formatArg).join(" ")),
    now,
  };
}

export const log = createLogger();

export function showBootFailure(message) {
  const doc = globalThis.document;
  if (!doc) return;
  const box = doc.getElementById("boot-status");
  const detail = doc.getElementById("boot-status-detail");
  const error = doc.getElementById("boot-status-error");
  if (box) box.dataset.state = "error";
  if (detail) detail.textContent = "failed to render";
  if (error) {
    error.hidden = false;
    error.textContent = trimMessage(message);
  }
}

export function markBooted() {
  const doc = globalThis.document;
  if (doc?.body) doc.body.dataset.dude2Booted = "1";
  log.info("boot", "ui booted");
}

export function installErrorHandlers({ logger = log, target = globalThis } = {}) {
  if (!target?.addEventListener) return;
  target.addEventListener("error", (event) => {
    const err = event?.error;
    const where = event?.filename ? ` (${event.filename}:${event.lineno ?? "?"}:${event.colno ?? "?"})` : "";
    logger.error("js", `${event?.message ?? "uncaught error"}${where}${err?.stack ? `\n${err.stack}` : ""}`);
    showBootFailure(`${event?.message ?? "uncaught error"}${where}`);
  });
  target.addEventListener("unhandledrejection", (event) => {
    const reason = event?.reason;
    logger.error("js", `unhandled rejection: ${reason?.stack ?? formatArg(reason)}`);
    showBootFailure(`unhandled rejection: ${reason?.message ?? formatArg(reason)}`);
  });
}

export function startBootWatchdog({ logger = log, timeout = 8000, set = globalThis.setTimeout } = {}) {
  if (typeof set !== "function") return null;
  return set(() => {
    const doc = globalThis.document;
    if (!doc || doc.body?.dataset.dude2Booted === "1") return;
    const message = `ui did not finish booting within ${timeout}ms — see desktop.log`;
    logger.error("boot", message);
    showBootFailure(message);
  }, timeout);
}
