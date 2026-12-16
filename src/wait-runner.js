/**
 * Wait runner — event-driven invocation of dude agent purposes.
 *
 * Instead of every agent purpose running on its own dumb systemd timer
 * (and burning tokens on empty cycles), each purpose can have a *wait
 * function*: a nodejs file named for the purpose flag it should invoke.
 * Each exports:
 *
 *   async check(ctx) -> { fire: boolean, context?: string, state?: any }
 *
 *   ctx.state — whatever this function returned as `state` last run
 *               (persisted in a json cache), or null on first run
 *   return `fire: true` when the agent should run NOW; `context` is an
 *   optional string passed to the agent via --context; `state` is the
 *   new cache value stored for the next check.
 *
 * One systemd timer runs `dude-wait` frequently (every 15 minutes); it
 * runs all checks and, for any that fire, invokes:
 *
 *   dude-agent --once --purpose <name> --context "<context>"
 *
 * independent of the systemd schedule for each purpose. A purpose with no
 * wait function simply keeps its regular timer. context may be a string,
 * an object of key->value (rendered as "key: value" lines) or an array of
 * strings (joined). functions may export `oneshot: true` to be deleted
 * after their first successful fire. a lock file prevents overlapping
 * ticks and skipped runs while another agent run is in flight.
 */

import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { pathToFileURL, fileURLToPath } from "url";
import { isAgentRunning } from "./agent-lock.js";
import { maxRuntimeMs, stageRuntimeMs } from "./runtime-cap.js";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * @typedef {Record<string, any>} WaitState
 * @typedef {{fire?: boolean, context?: unknown, state?: unknown}} WaitCheckResult
 * @typedef {{check: (ctx: {state: unknown}) => WaitCheckResult|Promise<WaitCheckResult>, purpose: string|null, oneshot: boolean, args: string[]}} WaitFunctionModule
 * @typedef {{dir?: string, stateFile?: string}} WaitOptions
 * @typedef {{name: string, fired?: boolean, context?: string|null, skippedBusy?: boolean, error?: string, invoked?: {detached: boolean, unit: string, firedAt: string}|{exitCode?: number|null, error?: string}, rebaselined?: boolean, oneshotConsumed?: boolean}} WaitResult
 * @typedef {{project: string, stage: string, unit: string}} LastStage
 * @typedef {(cmd: string, args: string[], opts?: import('child_process').SpawnOptions) => import('child_process').ChildProcess} SpawnFn
 * @typedef {(cmd: string, args: string[]) => Promise<{stdout: string|Buffer}>} ExecFn
 */

/** systemd RuntimeMaxSec for detached wait-fired agent runs (passed as
 * --property; the --runtime-maxsec shorthand was removed in systemd 259).
 * matches the in-agent runtime cap (slightly larger so the cap's graceful
 * abort gets a chance before systemd kills the cgroup). 0/null disables. */
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number|null}
 */
export function defaultRuntimeMaxSec(env = process.env) {
  const ms = maxRuntimeMs(env);
  return ms > 0 ? Math.ceil(ms / 1000) : null;
}

/** systemd RuntimeMaxSec for STAGE units — env-overridable via
 * DUDE_STAGE_MAX_RUNTIME_MS, default 12h (see runtime-cap.js for why:
 * the 4h default cap killed live-hardware stage runs before they could
 * post their summary — silent deaths 2026-11-26/27). the in-agent cap
 * for stage runs (src/index.js) is armed slightly SMALLER than this so
 * the graceful abort+release path fires before systemd kills the cgroup. */
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number|null}
 */
export function stageRuntimeMaxSec(env = process.env) {
  const ms = stageRuntimeMs(env);
  return ms > 0 ? Math.ceil(ms / 1000) : null;
}
import { readLastRun, newerThan, defaultLastRunFile } from "./run-result.js";

const DEFAULT_FUNCTIONS_DIR = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "wait-functions",
);

export function defaultStateFile() {
  return process.env.DUDE_WAIT_STATE_FILE ||
    path.join(
      process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
      "wait-state.json",
    );
}

/**
 * @param {string} file
 * @returns {WaitState}
 */
export function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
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

export function defaultLockFile() {
  return process.env.DUDE_WAIT_LOCK_FILE ||
    path.join(
      process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
      "wait-lock.json",
    );
}

/**
 * acquire an exclusive lock for a wait-runner tick. prevents two ticks
 * (or a tick and a fired agent run still in flight) from stepping on one
 * another, and stops self-trigger cascades when a long agent run overlaps
 * the next timer fire.
 *
 * lock file format: { pid, startedAt }. rules:
 *   - no lock file            -> create it, we hold the lock
 *   - file exists, pid alive  -> someone else is running: return null (skip)
 *   - file exists, pid dead   -> stale (e.g. OOM kill): take over
 *   - file older than STALE_MS regardless -> take over (clock drift safety)
 */
export const LOCK_STALE_MS = 2 * 60 * 60 * 1000; // 2h: longer than any sane agent run

/**
 * @param {any} file
 * @param {any} arg1
 */
export function acquireLock(file = defaultLockFile(), { staleMs = LOCK_STALE_MS, now = Date.now() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(file, "utf8"));
    // an existing lock whose pid is alive means another tick/run holds it.
    // check process liveness (signal 0); node throws EPERM for a live pid
    // owned by another user, which still means "alive".
    let alive = false;
    try {
      process.kill(existing.pid, 0);
      alive = true;
    } catch (err) {
      alive = err instanceof Error && /** @type {NodeJS.ErrnoException} */ (err).code === "EPERM";
    }
    const age = now - (existing.startedAt || 0);
    if (alive && age < staleMs) return null; // skip this tick
  } catch {
    existing = null; // missing/corrupt file: treat as no lock
  }
  const lock = { pid: process.pid, startedAt: now };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lock));
  try {
    // rename is atomic-ish; if another process raced us and created its
    // own lock after we read, its rename will have overwritten ours —
    // for a single-user systemd timer this race is vanishingly rare and
    // the pid-liveness check above is the real guard.
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed ok */ }
  }
  return lock;
}

/** release the lock (only if we still hold it). non-fatal on failure.  * @param {any} file
*/
export function releaseLock(file = defaultLockFile()) {
  try {
    const lock = JSON.parse(fs.readFileSync(file, "utf8"));
    if (lock.pid === process.pid) fs.unlinkSync(file);
  } catch { /* already gone / unreadable: nothing to do */ }
}

/**
 * normalize a wait function's context value to a plain string for
 * --context. functions may return a string, an object of key->string
 * (rendered as "key: value" lines), or an array of strings (joined).
 * this is the "expanded context values" interface — richer payloads
 * without changing the single --context flag.
 */
/**
 * @param {unknown} context
 * @returns {string|null}
 */
export function normalizeContext(context) {
  if (context == null) return null;
  if (typeof context === "string") return context;
  if (Array.isArray(context)) {
    return context.map(normalizeContext).filter(Boolean).join("\n") || null;
  }
  if (typeof context === "object") {
    const lines = Object.entries(/** @type {Record<string, unknown>} */ (context))
      .filter(/**
       * @param {any} arg0
       */
      ([, v]) => v != null && v !== "")
      .map(/**
       * @param {any} arg0
       */
      ([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
    return lines.join("\n") || null;
  }
  return String(context);
}

/**
 * the effective functions dirs: the bundled one (nix store, read-only)
 * plus a user-writable drop dir at $DUDE_CONFIG_DIR/wait-functions.d where
 * agents install their own custom/one-shot wait functions. both are
 * scanned; later dirs win on name collision (user dir comes last).
  * @param {any} bundledDir
*/
export function listFunctionDirs(bundledDir = process.env.DUDE_WAIT_FUNCTIONS_DIR || DEFAULT_FUNCTIONS_DIR) {
  const userDir = process.env.DUDE_WAIT_USER_FUNCTIONS_DIR ||
    path.join(
      process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
      "wait-functions.d",
    );
  // ensure the drop dir exists so agent runs can write wait functions into
  // it without racing the dir-creation
  try { fs.mkdirSync(userDir, { recursive: true }); } catch { /* read-only env: dir check below still applies */ }
  return fs.existsSync(userDir) ? [bundledDir, userDir] : [bundledDir];
}

/** list wait function names (files *.js across all functions dirs, minus .js) */
/**
 * @param {string} [dir]
 * @returns {string[]}
 */
export function listWaitFunctions(dir) {
  const dirs = dir ? [dir] : listFunctionDirs();
  const names = new Set();
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      if (f.endsWith(".js")) names.add(f.replace(/\.js$/, ""));
    }
  }
  return [...names];
}

/**
 * load one wait function module by name (searched across all functions
 * dirs, user dir last so it wins). modules may export `purpose` to
 * override which agent flag is invoked (default: the file name; set
 * `purpose: null` to invoke the main dude agent). export `oneshot: true`
 * to have the function deleted after its first successful fire.
 * export `args: ["--some-flag"]` to append extra CLI flags to the agent
 * invocation (e.g. the resume oneshot passes --resume-interrupted).
 */
/**
 * @param {string} name
 * @param {string} [dir]
 * @returns {Promise<WaitFunctionModule>}
 */
export async function loadWaitFunction(name, dir) {
  const dirs = dir ? [dir] : listFunctionDirs();
  let file = null;
  for (const d of dirs) {
    const candidate = path.join(d, `${name}.js`);
    if (fs.existsSync(candidate)) file = candidate;
  }
  if (!file) {
    throw new Error(`wait function "${name}" not found in: ${dirs.join(", ")}`);
  }
  const mod = await import(pathToFileURL(file).href);
  const fn = mod.check ?? mod.default?.check;
  if (typeof fn !== "function") {
    throw new Error(`wait function "${name}" (${file}) must export check()`);
  }
  return {
    check: fn,
    purpose: mod.purpose !== undefined ? (mod.purpose === null ? null : String(mod.purpose)) : name,
    oneshot: mod.oneshot === true,
    args: Array.isArray(mod.args) ? mod.args.map(String) : [],
  };
}

/**
 * run a single wait function check.
 * returns { fired, context, module } — module is the loaded wait-function
 * info (purpose/oneshot/args), loaded BEFORE check() because a check may
 * legitimately delete its own function file (one-shot retire).
 */
/**
 * @param {string} name
 * @param {{ dir?: string, stateFile?: string }} [opts]
 */
export async function runWaitFunction(name, { dir, stateFile } = {}) {
  const statePath = stateFile || defaultStateFile();
  const state = loadState(statePath);
  const module = await loadWaitFunction(name, dir);
  let result;
  try {
    result = await module.check({ state: state[name] ?? null });
  } catch (err) {
    throw new Error(`wait function "${name}" check() failed: ${err instanceof Error ? err.message : err}`);
  }
  if (result === null || typeof result !== "object") {
    throw new Error(`wait function "${name}" returned ${result}; expected { fire, context, state }`);
  }
  result = { ...result, context: normalizeContext(result.context) };
  // persist state for next run (explicit `state` takes precedence; else
  // store a timestamp so the next check knows this one ran)
  state[name] = result.state !== undefined ? result.state : (state[name] ?? null);
  saveState(statePath, state);
  return { fired: !!result.fire, context: result.context || null, module };
}

/**
 * re-run a wait function's check() and persist the returned state WITHOUT
 * invoking the agent. used after a fired agent run completes: the agent
 * typically edits whatever the wait function watches (e.g. appends its log
 * to ai-tasks.md), and without this refresh the next tick sees that
 * self-written change as "new" and fires again — an idle self-fire loop.
 *
 * a refresh failure is non-fatal (logged, original state kept).
 */
/**
 * @param {string} name
 * @param {{ dir?: string, stateFile?: string }} [opts]
 */
export async function refreshWaitFunctionState(name, { dir, stateFile } = {}) {
  const statePath = stateFile || defaultStateFile();
  const state = loadState(statePath);
  const { check } = await loadWaitFunction(name, dir);
  let result;
  try {
    result = await check({ state: state[name] ?? null });
  } catch (err) {
    throw new Error(`wait function "${name}" refresh check() failed: ${err instanceof Error ? err.message : err}`);
  }
  if (result === null || typeof result !== "object") {
    throw new Error(`wait function "${name}" returned ${result}; expected { fire, context, state }`);
  }
  if (result.state !== undefined) {
    state[name] = result.state;
    saveState(statePath, state);
  }
  return { fired: !!result.fire, context: result.context || null };
}

/**
 * one-shot waits: a wait function module may export `oneshot: true` (or
 * return `oneshot: true` from check()). after such a function FIRES and
 * its agent run completes cleanly, the runner deletes the function file
 * and clears its persisted state — the wait is consumed. used when an
 * agent builds a custom "wake me when X happens, once" trigger for a
 * future version of itself (see the wait-functions skill).
 */
/**
 * @param {string} name
 * @param {{ dir?: string, stateFile?: string }} [opts]
 */
export function consumeOneShot(name, { dir, stateFile } = {}) {
  const dirs = dir ? [dir] : listFunctionDirs();
  for (const d of dirs) {
    try { fs.unlinkSync(path.join(d, `${name}.js`)); } catch { /* not here */ }
  }
  if (stateFile) {
    const state = loadState(stateFile);
    if (name in state) {
      delete state[name];
      saveState(stateFile, state);
    }
  }
  return true;
}

/**
 * restore a wait function's persisted state to a previous value. used by
 * the detached-fire path: runWaitFunction persists the function's new
 * state (post-fire hash) the moment a check fires, BEFORE the agent run
 * happens. if that detached run later dies uncleanly, processPendingRe-
 * baselines clears the pending entry but the new state would remain — the
 * event would be consumed with no agent run ever happening (a silently
 * starved task). so after a successful detached spawn we roll the
 * function's state back to its pre-check value; the pending-rebaseline
 * refresh re-saves the current state after a clean run. on an unclean run
 * the pre-fire state survives -> the function re-fires next tick (retry
 * semantics) instead of losing the event.
 */
/**
 * @param {string} name
 * @param {any} priorState
 * @param {{ dir?: string, stateFile?: string }} [opts]
 */
export function restoreWaitFunctionState(name, priorState, { dir, stateFile } = {}) {
  const statePath = stateFile || defaultStateFile();
  const state = loadState(statePath);
  state[name] = priorState !== undefined ? priorState : null;
  saveState(statePath, state);
}

/* ------------------------------------------------------------------ */
/* pending stage dispatch — the eng-orchestrator's stage runs.        */
/* ------------------------------------------------------------------ */

/**
 * the eng-orchestrator (a model-driven agent) used to hand-roll systemd-run
 * commands to launch stage runs. that was fragile: (a) systemd-run units
 * inherit NOTHING, so the stage run crashed on missing env (OBSIDIAN_DIR,
 * DUDE_CONFIG_DIR — seen live 2026-11-08); (b) `dude-agent` from PATH
 * / hardcoded nix store paths go stale across deploys, so the stage run
 * loaded an OLD build and died with "unknown purpose" (seen live 2026-11-08
 * 20:32: the offgridusb-parallel testing-design stage never ran and the
 * pipeline was stuck). instead the orchestrator now WRITES a pending-stage
 * file and the wait-runner tick (this tick, same process as regular wait
 * functions) dispatches it through the same robust spawnDetachedAgent path
 * used for every wait-fired run: env forwarding, current build, lock
 * semantics (skipped when an agent is in flight, re-fired next tick).
 */

export function defaultPendingStageFile() {
  return process.env.DUDE_PENDING_STAGE_FILE ||
    path.join(
      process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
      "pending-stage.json",
    );
}

/**
 * @param {string} [file]
 * @returns {{project: string, stage: string}|null}
 */
export function readPendingStage(file = defaultPendingStageFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const { project, stage } = parsed;
    if (typeof project !== "string" || !project.trim()) return null;
    if (typeof stage !== "string" || !stage.trim()) return null;
    return { project: project.trim(), stage: stage.trim() };
  } catch {
    return null;
  }
}

/**
 * @param {any} file
 */
export function clearPendingStage(file = defaultPendingStageFile()) {
  try { fs.unlinkSync(file); } catch { /* already gone */ }
}

export function defaultLastStageFile() {
  return process.env.DUDE_LAST_STAGE_FILE ||
    path.join(
      process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
      "last-stage.json",
    );
}

/** remember the most recently dispatched stage run so a later tick can
 * detect a timeout kill (Result=timeout) and re-queue it. */
/**
 * @param {{project: string, stage: string, unit: string}} last
 * @param {string} [file]
 */
export function recordLastStage({ project, stage, unit }, file = defaultLastStageFile()) {
  fs.writeFileSync(file, JSON.stringify({
    project, stage, unit, dispatchedAt: new Date().toISOString(),
  }));
}

/**
 * @param {string} [file]
 * @returns {LastStage|null}
 */
export function readLastStage(file = defaultLastStageFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const { project, stage, unit } = parsed;
    if (typeof project !== "string" || !project.trim()) return null;
    if (typeof stage !== "string" || !stage.trim()) return null;
    if (typeof unit !== "string" || !unit.trim()) return null;
    return { project: project.trim(), stage: stage.trim(), unit: unit.trim() };
  } catch {
    return null;
  }
}

const execFileAsync = promisify(execFile);

/** systemd Result of a (user) transient unit: "success"/"failed"/
 * "timeout"/... — null when the unit doesn't exist or systemctl fails. */
/**
 * @param {string} unit
 * @param {ExecFn} [execFn]
 * @returns {Promise<string|null>}
 */
export async function stageUnitResult(unit, execFn = execFileAsync) {
  try {
    const { stdout } = await execFn("systemctl", ["show", "--user", "-p", "Result", "--value", unit]);
    const value = String(stdout).trim();
    return value || null;
  } catch {
    return null;
  }
}

/** timeout-aware re-dispatch: if the most recent stage unit exited via the
 * wall-clock cap (Result=timeout / exit 124) and nothing is already queued,
 * write the pending-stage file so the next tick re-fires it. the fresh
 * stage run resumes from the project doc's pipeline state (checkpointed by
 * the SKILL.md standing orders), so a mid-run kill never strands the
 * pipeline waiting forever. returns what was re-queued, or null. */
/**
 * @param {{
 *   pendingFile?: string,
 *   lastFile?: string,
 *   execFn?: typeof execFileAsync,
 *   log?: (message: string) => void,
 * }} [opts]
 */
export async function redispatchTimedOutStage({ pendingFile = defaultPendingStageFile(), lastFile = defaultLastStageFile(), execFn, log = console.error } = {}) {
  if (readPendingStage(pendingFile)) return null; // something already queued
  const last = readLastStage(lastFile);
  if (!last) return null;
  const result = await stageUnitResult(last.unit, execFn);
  if (result !== "timeout") return null;
  fs.writeFileSync(pendingFile, JSON.stringify({ project: last.project, stage: last.stage }));
  log(`[wait] stage ${last.unit} exited via runtime cap (Result=timeout); re-queued ${last.project}/${last.stage} for re-dispatch`);
  return { requeued: true, project: last.project, stage: last.stage, unit: last.unit };
}

/** systemd-safe unit name for a stage run */
/**
 * @param {string} project
 * @param {string} stage
 * @returns {string}
 */
export function stageUnitName(project, stage) {
  return `dude-eng-${project}-${stage}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
}

/**
 * dispatch a stage run written by the eng-orchestrator. fires only when
 * no agent is running (same busyCheck as wait functions); the orchestrator
 * re-fires via the ai-projects wait function on the next tick otherwise.
 * on successful spawn, clears the pending file and logs the dispatch.
 */
/**
 * @param {{ stateFile?: string, spawnFn?: SpawnFn }} [opts]
 */
export async function dispatchPendingStage({ stateFile, spawnFn } = {}) {
  const stage = readPendingStage();
  if (!stage) return null;
  if (isAgentRunning()) {
    return { dispatched: false, skippedBusy: true, project: stage.project, stage: stage.stage };
  }
  const agentEntry = fileURLToPath(new URL("./index.js", import.meta.url));
  const args = [
    agentEntry, "--once", "--purpose", "eng-orchestrator",
    "--context", `project=${stage.project} stage=${stage.stage}`,
  ];
  const unit = stageUnitName(stage.project, stage.stage);
  // stage runs get their own (longer) wall-clock cap: DUDE_STAGE_MAX_RUNTIME_MS,
  // default 12h — the regular 4h cap killed live-hardware stage runs silently
  // (offgridusb-2.0 UA, 2026-11-26/27)
  const detached = await spawnDetachedAgent({ args, unit, spawnFn, runtimeMaxSec: stageRuntimeMaxSec() });
  if (!detached.ok) {
    console.error(`[wait] stage dispatch failed (${detached.error}); keeping pending file for retry`);
    return { dispatched: false, error: detached.error, project: stage.project, stage: stage.stage };
  }
  clearPendingStage();
  recordLastStage({ project: stage.project, stage: stage.stage, unit });
  console.error(`[wait] stage dispatch: ${unit} started`);
  return { dispatched: true, unit, project: stage.project, stage: stage.stage };
}

/** cli-visible env override: DUDE_WAIT_DETACH=off forces synchronous spawns */
export function detachEnabled() {
  if (process.env.DUDE_WAIT_DETACH === "off") return false;
  // systemd user session present?
  try { return fs.existsSync(`/run/user/${typeof process.getuid === "function" ? process.getuid() : -1}`); } catch { return false; }
}

const SYSTEMD_RUN_BIN = process.env.DUDE_SYSTEMD_RUN || "systemd-run";

/**
 * spawn an agent run in its own transient systemd user unit so it does
 * NOT die with the wait service (a deploy restarting dude-wait.service
 * must not kill in-flight runs — seen live 2026-09-21, exit 255 after
 * 28min). the tick returns in ~seconds, so tick starvation is gone too.
 *
 * the transient unit inherits NOTHING from this service, so we forward
 * the whole current environment via --setenv (the service env carries
 * 1p-resolved credentials, paths, DUDE_* vars — a child spawned the old
 * sync way would get exactly the same thing via inheritance).
 *
 * returns { ok: true, unit } after the systemd-run CLIENT has exited
 * successfully (the client is tiny and exits once the unit is started;
 * the agent process itself is now systemd's, not ours). returns
 * { ok: false, error } if spawning fails or systemd-run rejects the
 * unit (caller falls back to the synchronous path).
 */
/**
 * @param {{args: string[], spawnFn?: SpawnFn, unit: string, runtimeMaxSec?: number|null}} opts
 * @returns {Promise<{ok: true, unit: string}|{ok: false, error: string}>}
 */
export function spawnDetachedAgent({ args, spawnFn, unit, runtimeMaxSec = defaultRuntimeMaxSec() }) {
  const setenv = Object.entries(process.env)
    .filter(/**
     * @param {any} arg0
     */
    ([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && v != null)
    .map(/**
     * @param {any} arg0
     */
    ([k, v]) => `--setenv=${k}=${v}`);
  const argv = [
    "--user", "--collect", "--quiet",
    `--unit=${unit}`,
    `--description=dude-agent wait-fired run (${unit})`,
    // lock-skip exits 75 (EX_TEMPFAIL) on purpose; without this the
    // transient unit is marked failed and degrades the systemd user
    // session (breaks HM activation during deploys, 2026-10-31).
    "--property=SuccessExitStatus=75",
    // wall-clock kill for the transient unit (incident 2026-09-24: a
    // wait-fired run held the agent lock for 13h). belt-and-suspenders
    // with the in-agent runtime cap — systemd kills the whole cgroup,
    // including any browser children the run left behind. null/0 disables.
    // systemd 259 removed the --runtime-maxsec shorthand (found live
    // 2026-11-02: "unrecognized option" → every detached spawn fell back
    // to sync, so deploys could SIGTERM in-flight runs again); the
    // property form works across systemd versions.
    ...(runtimeMaxSec ? [`--property=RuntimeMaxSec=${runtimeMaxSec}`] : []),
    ...setenv,
    process.execPath, // interpreter
    ...args,          // agent entry + flags — was previously DROPPED, so
                      // every detached fire ran bare `node` (silent REPL
                      // exit on /dev/null stdin) and reported ok:true
  ];
  return new Promise(/**
   * @param {any} resolve
   */
  (resolve) => {
    let stderr = "";
    const child = (spawnFn || spawn)(SYSTEMD_RUN_BIN, argv, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"], // capture the client's stderr
    });
    child.stderr?.on?.("data", /**
     * @param {any} d
     */
    (/** @type {Buffer|string} */ d) => { stderr += String(d); });
    child.on("error", /**
     * @param {any} e
     */
    (e) => resolve({ ok: false, error: e.message }));
    child.on("exit", /**
     * @param {any} code
     */
    (code) => {
      // note: this is the systemd-run CLIENT's exit — it returns once the
      // transient unit is started; the agent inside lives on independently
      if (code === 0) resolve({ ok: true, unit });
      else resolve({ ok: false, error: `systemd-run exited ${code}: ${stderr.trim().slice(0, 500)}` });
    });
  });
}

/** runner-owned metadata slot in the shared wait-state.json */
const RUNNER_KEY = "_runner";

/**
 * record that a detached agent run was spawned for `name` at `firedAt`.
 * the run's outcome is learned lazily on a later tick (see
 * processPendingRebaselines): the agent writes last-run.json on exit.
 */
/**
 * @param {string} name
 * @param {{ firedAt?: string, oneshotName?: string|null, stateFile?: string }} [opts]
 */
export function recordPendingRebaseline(name, { firedAt, oneshotName = null, stateFile } = {}) {
  const statePath = stateFile || defaultStateFile();
  const state = loadState(statePath);
  const runner = state[RUNNER_KEY] || {};
  runner[name] = { firedAt, oneshotName };
  state[RUNNER_KEY] = runner;
  saveState(statePath, state);
}

/**
 * lazily resolve pending re-baselines from previous ticks' detached runs.
 * runs at the START of each tick, before checks. a pending entry resolves
 * when NO agent is running anymore and we know the outcome:
 *   - last-run.json newer than firedAt, exit 0  → refresh state (clean;
 *     consume the oneshot if there was one)
 *   - newer result, exit != 0 (incl. 75 busy)   → clear pending WITHOUT
 *     refreshing: state stays stale so the function re-fires next tick
 *   - no newer result                            → agent died uncleanly
 *     before writing (SIGKILL etc.): same as failure
 *   - an agent is still running                  → keep pending, skip
 */
/**
 * @param {{ dir?: string, stateFile?: string }} [opts]
 */
export async function processPendingRebaselines({ dir, stateFile } = {}) {
  const statePath = stateFile || defaultStateFile();
  const state = loadState(statePath);
  const runner = state[RUNNER_KEY] || {};
  const names = Object.keys(runner);
  const resolved = [];
  for (const name of names) {
    const entry = runner[name];
    if (isAgentRunning()) break; // still in flight (or another run): don't touch anything
    const last = newerThan(readLastRun(), entry.firedAt);
    const clean = last && last.exitCode === 0;
    if (clean) {
      try {
        await refreshWaitFunctionState(name, { dir, stateFile });
      } catch (err) {
        console.error(`[wait] pending rebaseline refresh failed for ${name}: ${err instanceof Error ? err.message : err}`);
      }
      if (entry.oneshotName) {
        consumeOneShot(entry.oneshotName, { dir, stateFile });
        console.error(`[wait] ${name}: one-shot consumed after detached run`);
      }
    }
    delete runner[name];
    resolved.push({ name, clean: !!clean, hadResult: !!last });
  }
  if (resolved.length) {
    const cur = loadState(statePath);
    cur[RUNNER_KEY] = runner;
    saveState(statePath, cur);
  }
  return resolved;
}

/** names currently owned by a detached in-flight-or-unresolved run */
/**
 * @param {{ stateFile?: string }} [opts]
 */
export function pendingRebaselineNames({ stateFile } = {}) {
  const state = loadState(stateFile || defaultStateFile());
  return Object.keys(state[RUNNER_KEY] || {});
}

/**
 * run all wait functions; for every one that fires, invoke the agent.
 *
 * detached mode (default): the run goes into its own transient systemd
 * user unit; the tick records a pending-rebaseline entry and moves on,
 * a later tick resolves the outcome via last-run.json.
 *
 * sync mode (fallback / DUDE_WAIT_DETACH=off / explicit spawnFn): the
 * run is a synchronous child and the runner re-baselines + consumes
 * one-shots directly after it exits.
 *
 * returns summary array.
 */
/**
 * @param {{
 *   dir?: string,
 *   stateFile?: string,
 *   invoke?: boolean,
 *   spawnFn?: SpawnFn,
 *   busyCheck?: boolean,
 *   forceDetached?: boolean,
 * }} [opts]
 */
export async function runAllWaitFunctions({ dir, stateFile, invoke = true, spawnFn, busyCheck = true, forceDetached = false } = {}) {
  const names = listWaitFunctions(dir);
  /** @type {any[]} */
  const results = [];
  for (const name of names) {
    // if an agent run is already in flight (scheduled timer run, PM
    // purpose, discord trigger...), don't even run the check: running it
    // would persist new state and consume the event, while the fired agent
    // would just skip itself (exit 75). skipping the check leaves state
    // untouched so the function re-fires on the next tick.
    if (busyCheck && invoke && isAgentRunning()) {
      results.push({ name, skippedBusy: true });
      continue;
    }
    // also skip functions owned by an unresolved detached run — its
    // agent may be mid-flight even if the lock isn't visible yet
    if (busyCheck && invoke && pendingRebaselineNames({ stateFile }).includes(name)) {
      results.push({ name, skippedBusy: true });
      continue;
    }
    /** @type {{fired: boolean, context: string|null, module: WaitFunctionModule}} */
    let outcome;
    // snapshot the function's pre-check state BEFORE running the check —
    // runWaitFunction persists post-fire state the moment a check fires
    const priorState = loadState(stateFile || defaultStateFile())[name] ?? null;
    try {
      outcome = await runWaitFunction(name, { dir, stateFile });
    } catch (err) {
      results.push({ name, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    /** @type {WaitResult} */
    const entry = { name, fired: outcome.fired, context: outcome.context };
    if (outcome.fired && invoke) {
      const _spawn = spawnFn || spawn;
      const { purpose, args: extraArgs } = outcome.module;
      const args = ["--once"];
      if (purpose) args.push("--purpose", purpose);
      if (outcome.context) args.push("--context", outcome.context);
      for (const a of extraArgs || []) args.push(String(a));
      // resolve the agent entry relative to THIS module (robust against
      // being invoked through the dude-wait bin symlink, where
      // process.argv[1] doesn't end in wait-runner.js)
      const agentEntry = fileURLToPath(new URL("./index.js", import.meta.url));
      const unit = `dude-agent-wait-${name}`;
      let detached = null;
      if (forceDetached || (!spawnFn && detachEnabled())) {
        detached = await spawnDetachedAgent({ args: [agentEntry, ...args], unit, spawnFn });
      }
      if (detached && detached.ok) {
        // rewind the state the check just saved — see restoreWaitFunctionState
        restoreWaitFunctionState(name, priorState, { dir, stateFile });
      }
      if (detached && detached.ok) {
        // hand outcome resolution to a later tick: the run is in its own
        // cgroup now, outliving this service (deploy restarts can't kill it)
        const firedAt = new Date().toISOString();
        recordPendingRebaseline(name, {
          firedAt,
          oneshotName: outcome.module.oneshot ? name : null,
          stateFile,
        });
        entry.invoked = { detached: true, unit, firedAt };
        results.push(entry);
        continue;
      }
      if (detached && !detached.ok) {
        console.error(`[wait] ${name}: detached spawn failed (${detached.error}); falling back to sync`);
      }
      const child = _spawn(process.execPath, [agentEntry, ...args], {
        stdio: "ignore",
        detached: false,
      });
      entry.invoked = await new Promise(/**
       * @param {any} resolve
       */
      (resolve) => {
        child.on("exit", /**
         * @param {any} code
         */
        (code) => resolve({ exitCode: code }));
        child.on("error", /**
         * @param {any} e
         */
        (e) => resolve({ error: e.message }));
      });
      if (entry.invoked && "exitCode" in entry.invoked && entry.invoked.exitCode === 0) {
        // re-baseline the function's state so the agent's own writes to the
        // watched thing don't re-trigger it on the next tick
        try {
          await refreshWaitFunctionState(name, { dir, stateFile });
          entry.rebaselined = true;
        } catch (err) {
          console.error(`[wait] ${err instanceof Error ? err.message : err}`);
        }
        // one-shot: the wait is consumed after a clean run
        if (outcome.module.oneshot) {
          consumeOneShot(name, { dir, stateFile });
          entry.oneshotConsumed = true;
          console.error(`[wait] ${name}: one-shot consumed (function removed)`);
        }
      }
    }
    results.push(entry);
  }
  return results;
}

/** cli entry  * @param {any} argv
*/
export async function main(argv = process.argv.slice(2)) {
  const invoke = !argv.includes("--check-only");
  // single-instance lock: if another tick (or a fired agent run) is still
  // in flight, skip this tick entirely instead of stacking agent runs.
  const lockFile = defaultLockFile();
  const lock = acquireLock(lockFile);
  if (!lock) {
    console.error(`[wait] another run holds ${lockFile}; skipping tick`);
    return;
  }
  const cleanup = () => releaseLock(lockFile);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });
  try {
    // lazily resolve the fate of earlier ticks' detached runs BEFORE
    // checking functions (their outcomes affect whether things re-fire)
    if (invoke) {
      await processPendingRebaselines({});
      // timeout-aware re-dispatch: a stage unit killed by its wall-clock cap
      // gets re-queued so the pipeline resumes instead of waiting forever
      const redisp = await redispatchTimedOutStage({});
      if (redisp) console.error(`[wait] ${redisp.unit}: timed out, re-queued ${redisp.project}/${redisp.stage}`);
      // stage runs queued by the eng-orchestrator (pending-stage file)
      // go through the same robust detached spawn as wait-fired runs
      const stage = await dispatchPendingStage({});
      if (stage?.skippedBusy) console.error(`[wait] stage dispatch ${stage.project}/${stage.stage}: skipped (agent run in progress; will re-fire next tick)`);
    }
    const results = await runAllWaitFunctions({ invoke });
    for (const r of results) {
      if (r.error) console.error(`[wait] ${r.name}: ERROR ${r.error}`);
      else if (r.skippedBusy) console.error(`[wait] ${r.name}: skipped (agent run in progress; will re-fire next tick)`);
      else if (r.oneshotConsumed) console.error(`[wait] ${r.name}: FIRED (one-shot consumed)`);
      else if (r.fired) console.error(`[wait] ${r.name}: FIRED (invoked)`);
      else console.error(`[wait] ${r.name}: not fired`);
    }
  } finally {
    cleanup();
  }
}

// allow `node src/wait-runner.js` direct invocation
const isMain = process.argv[1] && process.argv[1].endsWith("wait-runner.js");
if (isMain) {
  main().catch(/**
   * @param {any} e
   */
  (e) => {
    console.error(`[wait] fatal: ${e.message}`);
    process.exit(1);
  });
}
