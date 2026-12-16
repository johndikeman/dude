/**
 * cross-process agent lock.
 *
 * prevents multiple dude-agent instances from running at the same time
 * (scheduled timer run + wait-fired run + discord-triggered run stepping
 * on one another's sessions/task-file edits).
 *
 * a lock file at $DUDE_CONFIG_DIR/agent-lock.json holds
 *   { pid, startedAt, purpose? }
 *
 * rules:
 *   - no file / corrupt file        -> acquire
 *   - file present, holder pid dead -> stale (crash/OOM): take over
 *   - file present, pid alive       -> busy
 *
 * exit code 75 (EX_TEMPFAIL) is used when an invocation is skipped due to
 * the lock — callers (wait runner, timers) treat non-zero as "retry/leave
 * state alone" rather than "failed".
 */

import fs from "fs";
import path from "path";

/** exit code for "skipped because another agent holds the lock" */
export const LOCK_SKIPPED_EXIT_CODE = 75;

/**
 * a lock older than this is considered stale EVEN IF the holder pid is
 * alive. this covers a run that's hung instead of dead: pid checks alone
 * never reclaim the lock, so one runaway run could starve every other
 * scheduled cycle indefinitely (incident 2026-09-24: a wait-fired run
 * held the lock for 13h while every pm/discord/wait cycle skipped).
 *
 * must be comfortably larger than any legitimate run — the runtime cap
 * (src/runtime-cap.js, 4h default) kills hung runs well before this.
 */
export const DEFAULT_MAX_LOCK_AGE_MS = 6 * 60 * 60 * 1000;

export function maxLockAgeMs(env = process.env) {
  const raw = env.DUDE_AGENT_LOCK_MAX_AGE_MS;
  if (raw == null || raw === "") return DEFAULT_MAX_LOCK_AGE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_LOCK_AGE_MS;
  return parsed;
}

export function defaultLockFile() {
  if (process.env.DUDE_AGENT_LOCK_FILE) return process.env.DUDE_AGENT_LOCK_FILE;
  // phase 1 parallel play: spawned dude2 runs (DUDE2_RUN_ID set) get a
  // per-run lock, so distinct runs can overlap. the lock's original purpose
  // was protecting one shared session dir + task-file edits; each run now
  // owns its own session dir and workspace slot. manual/v1 invocations keep
  // the old global lock.
  const runId = process.env.DUDE2_RUN_ID;
  if (runId) {
    const dir = process.env.PI_SESSION_DIR ||
      path.join(
        process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
        "locks",
      );
    return path.join(dir, `agent-lock-${runId}.json`);
  }
  return path.join(
    process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
    "agent-lock.json",
  );
}

/** @param {number} pid */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user — still alive
    return err instanceof Error && /** @type {NodeJS.ErrnoException} */ (err).code === "EPERM";
  }
}

/**
 * read and parse the lock file; returns null if missing/corrupt/stale.
 * stale means: holder pid dead, OR lock age exceeds maxLockAgeMs() with a
 * parseable startedAt (hung-holder takeover). a lock with a missing or
 * unparseable startedAt is never stale by age (can't judge) — pid
 * liveness remains the guard for those.
 */
export function readLock(file = defaultLockFile(), { maxAgeMs = maxLockAgeMs(), now = Date.now() } = {}) {
  try {
    const lock = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof lock.pid !== "number" || !isPidAlive(lock.pid)) return null;
    const started = lock.startedAt ? Date.parse(lock.startedAt) : NaN;
    if (Number.isFinite(started) && now - started > maxAgeMs) return null;
    return lock;
  } catch {
    return null;
  }
}

/** true if some live agent process holds the lock right now */
export function isAgentRunning(file = defaultLockFile()) {
  return readLock(file) !== null;
}

/**
 * try to acquire the lock. returns the lock object on success, or null if
 * another live agent holds it. a dead holder's lock is taken over.
 */
export function acquireLock({ purpose = null, file = defaultLockFile(), now = new Date().toISOString() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = readLock(file);
  if (existing) return null; // alive holder -> busy
  const lock = { pid: process.pid, startedAt: now, purpose };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lock, null, 2));
  // atomic-ish publish; unlink the tmp only if rename failed
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing */ }
    throw err;
  }
  return lock;
}

/** release the lock, but only if we still hold it. non-fatal on failure. */
export function releaseLock(file = defaultLockFile()) {
  try {
    const lock = JSON.parse(fs.readFileSync(file, "utf8"));
    if (lock.pid === process.pid) fs.unlinkSync(file);
  } catch {
    /* already gone or unreadable: nothing to do */
  }
}

/**
 * convenience for --once style invocations: acquire, and if busy either wait
 * (waitMs > 0) or log + exit 75 so upstream runners know to retry later rather
 * than treat it as a failure. registers an exit hook so the lock is always
 * released when the process dies.
 *
 * spawned dude2 runs (DUDE2_RUN_ID set) pass a waitMs because they are
 * launched by a parent agent that still holds the lock — exiting 75 instantly
 * would mark the child's queue entry done and silently drop the stage. waiting
 * lets the child start as soon as the parent releases.
 */
export function acquireLockOrExit({
  purpose = null,
  log = console.error,
  file = defaultLockFile(),
  waitMs = 0,
  pollMs = 1000,
} = {}) {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const lock = acquireLock({ purpose, file });
    if (lock) {
      process.on("exit", () => releaseLock(file));
      return lock;
    }
    const holder = readLock(file);
    if (Date.now() >= deadline) {
      log(
        `agent lock held (pid ${holder?.pid ?? "?"}, started ${holder?.startedAt ?? "?"}); skipping this run (${LOCK_SKIPPED_EXIT_CODE})`,
      );
      process.exit(LOCK_SKIPPED_EXIT_CODE);
    }
    log(
      `agent lock held (pid ${holder?.pid ?? "?"}, started ${holder?.startedAt ?? "?"}); waiting up to ${Math.max(0, deadline - Date.now())}ms for it to clear`,
    );
    // synchronous sleep: this helper is called from the sync part of
    // runCycle before the async session work begins, so we cannot await.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}
