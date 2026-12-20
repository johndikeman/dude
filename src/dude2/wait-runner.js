/**
 * dude2 wait functions — event-driven future runs, wired into the dispatcher
 * queue instead of spawning an agent directly.
 *
 * a wait function is a nodejs module in `$DUDE2_CONFIG_DIR/wait-functions.d/`
 * exporting:
 *
 *   async check({ state }) -> { fire, context?, state?, sessionFile? }
 *
 * the runner checks every function periodically (the dispatcher owns the
 * timer). when one fires, the run is ENQUEUED, so it gets a workspace, pi
 * session dir, queue row, thread, and logging like any other run. if the
 * wait function belongs to a run (it returns `runId`, exports `runId`, or
 * returns a `sessionFile` under that run's session dir), the fired run
 * reuses that run id instead of minting a new one.
 *
 * state is persisted in `$DUDE2_CONFIG_DIR/wait-state.json`. a fired function's
 * state is rewound to its pre-fire value until the queue entry completes; the
 * `_runner` key records pending entries so a failed or interrupted run leaves
 * the event unconsumed and it fires again on a later tick.
 */

import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { enqueue, getEntry } from "./queue.js";
import { loadConfig } from "./config.js";

const RUNNER_KEY = "_runner";

/**
 * @typedef {Object} WaitCheckResult
 * @property {boolean} fire
 * @property {string|Record<string, unknown>|unknown[]|null} [context]
 * @property {unknown} [state]
 * @property {string|null} [sessionFile]
 * @property {string|null} [runId]
 */

/**
 * @typedef {Object} WaitFunctionModule
 * @property {(ctx: {state: unknown}) => Promise<WaitCheckResult>} check
 * @property {string|null} purpose
 * @property {boolean} oneshot
 * @property {string[]} args
 * @property {string|null} runId
 */

/**
 * @typedef {Record<string, unknown>} WaitState
 */

/**
 * @typedef {Object} WaitTickResult
 * @property {string} name
 * @property {boolean} [fired]
 * @property {boolean} [resolved]
 * @property {boolean} [clean]
 * @property {boolean} [skippedPending]
 * @property {string} [error]
 * @property {number} [queueId]
 * @property {string} [runId]
 * @property {boolean} [deduped]
 */

/** dude2's persisted wait-state file (env-overridable per the nix rule). */
/**
 * @param {import('../types.js').DudeConfig} [cfg]
 * @returns {string}
 */
export function defaultStateFile(cfg = loadConfig()) {
  return cfg.waitStateFile;
}

/** user-writable drop dir for custom wait functions. */
/**
 * @param {import('../types.js').DudeConfig} [cfg]
 * @returns {string}
 */
export function defaultFunctionsDir(cfg = loadConfig()) {
  return cfg.waitFunctionsDir;
}

/**
 * @param {string} file
 * @returns {WaitState}
 */
export function loadState(file = defaultStateFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? /** @type {WaitState} */ (parsed) : {};
  } catch {
    return {};
  }
}

/**
 * @param {string} file
 * @param {WaitState} state
 */
export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

/**
 * list wait function names in a dir. missing dirs are fine (empty list).
 * @param {string} [dir]
 * @returns {string[]}
 */
export function listWaitFunctions(dir = defaultFunctionsDir()) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith(".js"))
      .map((f) => f.replace(/\.js$/, ""))
      .sort();
  } catch {
    return [];
  }
}

/**
 * normalize context to the single string the queue/agent expects. objects
 * render as `key: value` lines, arrays join with newlines.
 * @param {unknown} context
 * @returns {string|null}
 */
export function normalizeContext(context) {
  if (context == null) return null;
  if (typeof context === "string") return context;
  if (Array.isArray(context)) {
    return context.map((v) => normalizeContext(v)).filter(Boolean).join("\n") || null;
  }
  if (typeof context === "object") {
    const lines = Object.entries(/** @type {Record<string, unknown>} */ (context))
      .filter(([, v]) => v != null && v !== "")
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
    return lines.join("\n") || null;
  }
  return String(context);
}

/**
 * load one wait function. `purpose` defaults to the file name (same
 * convention as v1); export `purpose = null` to wake the main agent.
 * @param {string} name
 * @param {string} [dir]
 * @returns {Promise<WaitFunctionModule>}
 */
export async function loadWaitFunction(name, dir = defaultFunctionsDir()) {
  const file = path.join(dir, `${name}.js`);
  if (!fs.existsSync(file)) throw new Error(`wait function "${name}" not found in ${dir}`);
  const mod = await import(pathToFileURL(file).href);
  const fn = mod.check ?? mod.default?.check;
  if (typeof fn !== "function") {
    throw new Error(`wait function "${name}" (${file}) must export check()`);
  }
  return {
    check: fn,
    purpose: mod.purpose !== undefined ? mod.purpose : name,
    oneshot: mod.oneshot === true,
    args: Array.isArray(mod.args) ? mod.args.map(String) : [],
    runId: normalizeRunId(mod.runId),
  };
}

/**
 * a run id is a directory name (`$DUDE2_SESSION_DIR/<runId>/`) and can come
 * from user-authored wait modules, so reject anything that could escape it.
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeRunId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? id : null;
}

/**
 * infer the run a session file belongs to from its path under the configured
 * session dir. a wait function that resumes `.../sessions/<runId>/x.jsonl`
 * is, by construction, continuing that run.
 * @param {import('../types.js').DudeConfig} cfg
 * @param {string|null} sessionFile
 * @returns {string|null}
 */
export function runIdFromSessionFile(cfg, sessionFile) {
  if (!sessionFile) return null;
  const root = path.resolve(cfg.sessionDir);
  const rel = path.relative(root, path.resolve(sessionFile));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length < 2) return null;
  return normalizeRunId(parts[0]);
}

/**
 * run one check and persist its returned state. does not enqueue anything.
 * @param {string} name
 * @param {{dir?: string, stateFile?: string}} [opts]
 * @returns {Promise<{fired: boolean, context: string|null, sessionFile: string|null, runId: string|null, module: WaitFunctionModule}>}
 */
export async function runWaitFunction(name, { dir = defaultFunctionsDir(), stateFile = defaultStateFile() } = {}) {
  const state = loadState(stateFile);
  const module = await loadWaitFunction(name, dir);
  let result;
  try {
    result = await module.check({ state: state[name] ?? null });
  } catch (err) {
    throw new Error(`wait function "${name}" check() failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (result === null || typeof result !== "object") {
    throw new Error(`wait function "${name}" returned ${String(result)}; expected { fire, context, state }`);
  }
  state[name] = result.state !== undefined ? result.state : (state[name] ?? null);
  saveState(stateFile, state);
  return {
    fired: result.fire === true,
    context: normalizeContext(result.context),
    sessionFile: typeof result.sessionFile === "string" ? result.sessionFile : null,
    runId: normalizeRunId(result.runId),
    module,
  };
}

/**
 * re-run a check after a clean queue run, persisting its state without
 * firing. this consumes the agent's own edits to whatever the function
 * watches, avoiding an idle self-trigger loop.
 * @param {string} name
 * @param {{dir?: string, stateFile?: string}} [opts]
 */
export async function refreshWaitFunctionState(name, { dir = defaultFunctionsDir(), stateFile = defaultStateFile() } = {}) {
  const state = loadState(stateFile);
  const module = await loadWaitFunction(name, dir);
  let result;
  try {
    result = await module.check({ state: state[name] ?? null });
  } catch (err) {
    throw new Error(`wait function "${name}" refresh check() failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (result === null || typeof result !== "object") {
    throw new Error(`wait function "${name}" returned ${String(result)}; expected { fire, context, state }`);
  }
  if (result.state !== undefined) {
    state[name] = result.state;
    saveState(stateFile, state);
  }
}

/**
 * restore a function's state to its pre-fire value. used after enqueueing a
 * run: the queue owns the event until the run finishes, so a crash must not
 * silently consume it.
 * @param {string} name
 * @param {unknown} priorState
 * @param {{dir?: string, stateFile?: string}} [opts]
 */
export function restoreWaitFunctionState(name, priorState, { stateFile = defaultStateFile() } = {}) {
  const state = loadState(stateFile);
  state[name] = priorState ?? null;
  saveState(stateFile, state);
}

/**
 * delete a one-shot function and clear its state entry.
 * @param {string} name
 * @param {{dir?: string, stateFile?: string}} [opts]
 */
export function consumeOneShot(name, { dir = defaultFunctionsDir(), stateFile = defaultStateFile() } = {}) {
  try { fs.unlinkSync(path.join(dir, `${name}.js`)); } catch { /* already gone */ }
  const state = loadState(stateFile);
  if (name in state) {
    delete state[name];
    saveState(stateFile, state);
  }
}

/**
 * @typedef {Object} PendingRun
 * @property {number} queueId
 * @property {unknown} priorState
 * @property {boolean} oneshot
 * @property {string|null} runId
 * @property {string} firedAt
 */

/**
 * lazily resolve fired runs from earlier ticks. the queue is the source of
 * truth: pending/running -> wait; done with exit 0 -> refresh + consume
 * one-shot; done non-zero / failed / vanished -> forget the pending entry and
 * leave the pre-fire state alone so the event re-fires.
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   stateFile?: string,
 *   dir?: string,
 *   log?: (msg: string) => void,
 * }} opts
 * @returns {Promise<Array<{name: string, clean: boolean}>>}
 */
export async function processPendingRuns({
  db,
  stateFile = defaultStateFile(),
  dir = defaultFunctionsDir(),
  log = () => {},
}) {
  const state = loadState(stateFile);
  const runner = /** @type {Record<string, PendingRun>} */ (state[RUNNER_KEY] || {});
  const resolved = [];

  for (const [name, pending] of Object.entries(runner)) {
    const entry = getEntry(db, pending.queueId);
    if (!entry) {
      // no queue row: the run never made it in (db reset) or was pruned.
      // leave state stale so the function can fire again.
      delete runner[name];
      resolved.push({ name, clean: false });
      continue;
    }
    if (entry.status === "pending" || entry.status === "running") continue;
    const result = typeof entry.result === "string" ? entry.result : "";
    const clean = entry.status === "done" && /exited 0\s*$/.test(result);
    if (clean) {
      try {
        await refreshWaitFunctionState(name, { dir, stateFile });
        if (pending.oneshot) {
          consumeOneShot(name, { dir, stateFile });
          log(`[wait] ${name}: one-shot consumed after clean run`);
        }
      } catch (err) {
        log(`[wait] ${name}: refresh failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      log(`[wait] ${name}: run #${pending.queueId} did not finish cleanly (${entry.status}); will retry`);
    }
    delete runner[name];
    resolved.push({ name, clean });
  }

  if (resolved.length) {
    // reload: refreshWaitFunctionState/consumeOneShot may have rewritten the
    // function's own keys since our initial read.
    const current = loadState(stateFile);
    current[RUNNER_KEY] = runner;
    saveState(stateFile, current);
  }
  return resolved;
}

/**
 * @param {string|null} purpose
 * @param {string|null} context
 * @returns {string|null}
 */
function purposeContext(purpose, context) {
  if (!purpose) return context;
  return context ? `purpose: ${purpose}\n${context}` : `purpose: ${purpose}`;
}

/**
 * run all checks once. fires enqueue queue entries and leave a pending marker
 * tied to that queue id. with invoke=false nothing is enqueued (check-only).
 * @param {{
 *   db?: import('node:sqlite').DatabaseSync,
 *   cfg?: import('../types.js').DudeConfig,
 *   dir?: string,
 *   stateFile?: string,
 *   invoke?: boolean,
 *   enqueueImpl?: typeof enqueue,
 *   log?: (msg: string) => void,
 * }} [opts]
 * @returns {Promise<WaitTickResult[]>}
 */
export async function runWaitFunctions({
  db,
  cfg = loadConfig(),
  dir = cfg.waitFunctionsDir,
  stateFile = cfg.waitStateFile,
  invoke = true,
  enqueueImpl = enqueue,
  log = () => {},
} = {}) {
  if (!db) throw new Error("runWaitFunctions requires a queue db");
  const resolved = await processPendingRuns({ db, stateFile, dir, log });

  const state = loadState(stateFile);
  const runner = /** @type {Record<string, PendingRun>} */ (state[RUNNER_KEY] || {});
  /** @type {WaitTickResult[]} */
  const results = resolved.map((r) => ({ ...r, resolved: true }));

  for (const name of listWaitFunctions(dir)) {
    if (runner[name]) {
      results.push({ name, skippedPending: true });
      continue;
    }
    const priorState = state[name] ?? null;
    let outcome;
    try {
      outcome = await runWaitFunction(name, { dir, stateFile });
    } catch (err) {
      results.push({ name, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    /** @type {WaitTickResult} */
    const result = { name, fired: outcome.fired };
    if (outcome.fired && invoke) {
      const args = [...outcome.module.args];
      if (outcome.sessionFile) args.push("--resume-session", outcome.sessionFile);
      // a wait function created by a run continues that run: reuse its id so
      // the queue row, session dir, thread and reviewer lineage all agree.
      const runId = outcome.runId || outcome.module.runId ||
        runIdFromSessionFile(cfg, outcome.sessionFile);
      const queued = enqueueImpl(db, {
        source: "wait-runner",
        type: outcome.module.purpose ? "purpose" : "prompt",
        context: purposeContext(outcome.module.purpose, outcome.context),
        trigger: `wait function ${name} fired`,
        dedupeKey: `wait-runner:${name}`,
        args,
        ...(runId ? { runId } : {}),
      });
      // the queue now owns the event; keep the old state until it completes
      restoreWaitFunctionState(name, priorState, { stateFile });
      const next = loadState(stateFile);
      const pending = /** @type {Record<string, PendingRun>} */ (next[RUNNER_KEY] || {});
      pending[name] = {
        queueId: queued.id,
        priorState,
        oneshot: outcome.module.oneshot,
        runId: runId || null,
        firedAt: new Date().toISOString(),
      };
      next[RUNNER_KEY] = pending;
      saveState(stateFile, next);
      result.queueId = queued.id;
      if (runId) result.runId = runId;
      result.deduped = queued.deduped === true;
      log(`[wait] ${name}: FIRED -> queue #${queued.id}${runId ? ` run ${runId}` : ""}${queued.deduped ? " (deduped)" : ""}`);
    }
    results.push(result);
  }
  return results;
}

/**
 * on-demand cli. `--check-only` runs checks and persists state but never
 * enqueues a run. env overrides make it safe to test against a temp dir.
 */
export async function main(argv = process.argv.slice(2)) {
  const cfg = loadConfig();
  const invoke = !argv.includes("--check-only");
  const { openQueue } = await import("./queue.js");
  const db = openQueue(cfg.queueDb);
  try {
    const results = await runWaitFunctions({
      cfg,
      db,
      invoke,
      log: (m) => console.error(m),
    });
    for (const r of results) {
      if (r.error) console.error(`[wait] ${r.name}: ERROR ${r.error}`);
      else if (r.skippedPending) console.error(`[wait] ${r.name}: pending queue run; skipped`);
      else if (r.fired) console.error(`[wait] ${r.name}: FIRED${r.queueId ? ` -> queue #${r.queueId}` : ""}`);
      else console.error(`[wait] ${r.name}: not fired`);
    }
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && process.argv[1].endsWith("wait-runner.js");
if (isMain) {
  main().catch((err) => {
    console.error(`[wait] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
