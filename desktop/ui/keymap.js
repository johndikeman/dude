/** nix-overridable keymap. pure dispatch (no DOM at import time). */

export const DEFAULT_KEYMAP = {
  next: ["ArrowDown", "j"],
  prev: ["ArrowUp", "k"],
  open: ["Enter"],
  annotate: ["a"],
  back: ["Escape"],
  search: ["/"],
  quick: ["q"],
  toggleQt: ["t"],
};

function normalize(value) {
  return Array.isArray(value) ? value.map(String) : value == null ? [] : [String(value)];
}

/** partial override merges over defaults, action by action. */
export function mergeKeymap(overrides = {}) {
  const out = {};
  for (const [action, keys] of Object.entries(DEFAULT_KEYMAP)) out[action] = [...keys];
  for (const [action, keys] of Object.entries(overrides ?? {})) out[action] = normalize(keys);
  return out;
}

function focusedInput(event) {
  const t = event?.target;
  if (!t) return false;
  const tag = String(t.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable === true;
}

/** resolve a keyboard event to an action; null for unknown/while typing. */
export function actionFor(event, keymap = DEFAULT_KEYMAP) {
  if (focusedInput(event)) return null;
  const key = event?.key;
  if (!key) return null;
  for (const [action, keys] of Object.entries(keymap)) {
    if (normalize(keys).includes(key)) return action;
  }
  return null;
}

/**
 * resolve + invoke. accepts an action string or a keyboard event. returns the
 * action (or null) so tests can assert merging/no-op behaviour.
 */
export function dispatchAction(actionOrEvent, keymap = DEFAULT_KEYMAP, handlers = {}) {
  const action = typeof actionOrEvent === "string" ? actionOrEvent : actionFor(actionOrEvent, keymap);
  if (!action || !(action in keymap)) return null;
  const handler = handlers[action];
  if (typeof handler === "function") handler();
  return action;
}

export function applyKeymap(root, keymap, handlers) {
  const onKey = (event) => dispatchAction(event, keymap, handlers);
  root.addEventListener("keydown", onKey);
  return () => root.removeEventListener("keydown", onKey);
}

export function helpOverlay(keymap = DEFAULT_KEYMAP) {
  return Object.entries(keymap)
    .map(([action, keys]) => `${action}: ${normalize(keys).join(" / ")}`)
    .join("\n");
}
