/**
 * watch-state-sync — helpers used by the dude2 pi extension that keeps
 * `~/.config/dude2/watch-state.json` in sync with the agent's OWN writes to
 * the vault indexes.
 *
 * why this exists: the dispatcher used to re-baseline every watched index
 * after each clean run. that suppressed self-trigger cascades, but it also
 * swallowed *human* edits made while the run was in flight — john adds a
 * checkbox in obsidian, a background run finishes five minutes later, and
 * the edit is marked as "seen" without ever firing. the fix is to attribute
 * changes to the tool call that made them: if a watched index changed while
 * one of the agent's tool calls was executing, that call re-baselines it
 * immediately; anything else stays pending and fires after the quiet period.
 *
 * the file hash / state helpers deliberately mirror src/dude2/file-watcher.js
 * (checklistHash + the state shape) without importing it: extension files are
 * copied into the nix store and concatenated into pi's extensions dir by the
 * flake, so they must stay self-contained. this file is BOTH the testable
 * helper module and the pi extension (default export below) — pi cannot
 * resolve a relative import from a .ts extension file, so the hook must not
 * live in a separate module (incident 2026-12-10: the extension silently
 * failed to load, self-edits to dude2-tasks.md kept cascading into a second
 * run ~7 minutes later).
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";

/**
 * @param {any} content
 */
export function checklistHash(content) {
  const lines = content.split("\n").filter(/**
   * @param {any} line
   */
  (line) => /^\s*- \[[ xX]\]/.test(line));
  return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** default env lookup that mirrors src/dude2/config.js exactly  * @param {any} env
*/
export function watchFilesFromEnv(env = process.env) {
  const home = env.HOME || "/tmp";
  const configDir = env.DUDE2_CONFIG_DIR || path.join(home, ".config/dude2");
  const obsidianDir = env.DUDE2_OBSIDIAN_DIR || path.join(home, "vault");
  return {
    stateFile: env.DUDE2_WATCH_STATE_FILE || path.join(configDir, "watch-state.json"),
    files: [
      { key: "dude2-tasks", file: env.DUDE2_TASKS_FILE || path.join(obsidianDir, "dude2-tasks.md") },
      { key: "ai-projects", file: env.DUDE2_PROJECTS_FILE || path.join(obsidianDir, "ai-projects-dude2.md") },
    ],
  };
}

/**
 * snapshot the checklist hash of every watched index. unreadable files are
 * skipped (a missing index has nothing to attribute). returns a plain object
 * `{key: hash}` so it can be stashed on the tool-call event.
  * @param {any} arg0
*/
export function snapshotWatchHashes({ files, fsMod = fs }) {
  /** @type {Record<string, string>} */
  const snapshot = {};
  for (const { key, file } of files) {
    try {
      snapshot[key] = checklistHash(fsMod.readFileSync(file, "utf8"));
    } catch {
      /* missing/unreadable: no baseline, don't attribute anything to it */
    }
  }
  return snapshot;
}

/**
 * @param {any} file
 * @param {any} fsMod
 */
function readState(file, fsMod) {
  try {
    const parsed = JSON.parse(fsMod.readFileSync(file, "utf8"));
    return { files: parsed.files ?? {} };
  } catch {
    return { files: {} };
  }
}

/**
 * @param {any} file
 * @param {any} state
 * @param {any} fsMod
 */
function writeState(file, state, fsMod) {
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fsMod.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fsMod.renameSync(tmp, file);
}

/**
 * re-baseline the files whose checklist changed between `before` (taken at
 * tool_execution_start) and now. only files present in the before snapshot are
 * considered, and only changed ones are touched, so unrelated pending state
 * (e.g. a human edit in the other index) survives.
 *
 * returns the list of keys that were re-baselined.
  * @param {any} arg0
*/
export function syncAttributedChanges({ stateFile, files, before, fsMod = fs, now = Date.now() }) {
  if (!stateFile || !before) return [];
  const after = snapshotWatchHashes({ files, fsMod });
  const changed = files.filter(/**
   * @param {any} arg0
   */
  ({ key }) => before[key] && after[key] && before[key] !== after[key]);
  if (!changed.length) return [];

  // re-read immediately before writing: the dispatcher may have written
  // pending state for a different index in the meantime and we must not
  // clobber it (the windows are tiny thanks to atomic renames).
  const state = readState(stateFile, fsMod);
  /** @type {string[]} */
  const synced = [];
  for (const { key } of changed) {
    state.files[key] = { hash: after[key], pendingHash: null, lastChangedAt: null };
    synced.push(key);
  }
  writeState(stateFile, state, fsMod);
  return synced;
}

/** convenience wrapper: full attribution pass for one finished tool call */
/**
 * @param {{ env?: NodeJS.ProcessEnv, before?: any }} [opts]
 */
export function syncAfterToolCall({ env = process.env, before } = {}) {
  const { stateFile, files } = watchFilesFromEnv(env);
  return syncAttributedChanges({ stateFile, files, before });
}

/**
 * pi extension factory. self-contained: everything it needs is defined above
 * in this file, so loading it from ~/.pi/agent/extensions/ has no relative
 * module resolution to do.
  * @param {any} pi
*/
export default function (pi) {
  const { stateFile, files } = watchFilesFromEnv();
  if (!stateFile) return;

  // toolCallId -> {key: hash} snapshot; tool calls run in parallel
  const snapshots = new Map();

  pi.on("tool_execution_start", /**
   * @param {any} event
   */
  async (event) => {
    try {
      const id = event?.toolCallId;
      if (!id) return;
      snapshots.set(id, snapshotWatchHashes({ files }));
    } catch (err) {
      console.error(`[watch-state-sync] snapshot failed: ${/** @type {any} */ (err)?.message ?? err}`);
    }
  });

  pi.on("tool_execution_end", /**
   * @param {any} event
   */
  async (event) => {
    try {
      const id = event?.toolCallId;
      const before = id ? snapshots.get(id) : undefined;
      if (id) snapshots.delete(id);
      if (!before) return;
      const synced = syncAttributedChanges({ stateFile, files, before });
      if (synced.length) {
        console.error(`[watch-state-sync] re-baselined ${synced.join(", ")} after ${event?.toolName ?? "tool"}`);
      }
    } catch (err) {
      console.error(`[watch-state-sync] sync failed: ${/** @type {any} */ (err)?.message ?? err}`);
    }
  });
}
