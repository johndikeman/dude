/**
 * dude2 agent registry — who is running right now.
 *
 * the dispatcher publishes ~/.config/dude2/agents-state.json (path from
 * config, nix-overridable) describing every run it spawned:
 *
 *   { updatedAt, runs: [{ runId, pid, purpose, model, startedAt, status }] }
 *
 * this file feeds the discord presence summarizer and the orchestrator.
 * pure + fs-injectable so e2e/unit tests run it against a temp dir.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";

/**
 * @typedef {Pick<typeof fs, "readFileSync"|"writeFileSync"|"mkdirSync"|"renameSync">} FsModule
 */

/** default cap: 3 concurrent runs (design: tune empirically on the vps) */
export const DEFAULT_MAX_CONCURRENT = 3;

/**
 * @param {string} [prefix]
 * @returns {string}
 */
export function newRunId(prefix = "run") {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

/** read the state file; empty registry shape when missing/corrupt.
 * @param {string} file
 * @param {Pick<typeof fs, "readFileSync">} [fsMod]
 * @returns {import('../types.js').AgentState}
 */
export function readState(file, fsMod = fs) {
  try {
    const s = JSON.parse(fsMod.readFileSync(file, "utf8"));
    return { updatedAt: s.updatedAt ?? null, runs: Array.isArray(s.runs) ? s.runs : [] };
  } catch {
    return { updatedAt: null, runs: [] };
  }
}

/** write the state file atomically (tmp + rename).
 * @param {string} file
 * @param {import('../types.js').AgentState} state
 * @param {FsModule} [fsMod]
 */
export function writeState(file, state, fsMod = fs) {
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  fsMod.writeFileSync(tmp, payload);
  fsMod.renameSync(tmp, file);
}

/** register a new run. returns the updated state.
 * @param {string} file
 * @param {{runId:string, pid?:number|null, purpose?:string|null, model?:string|null}} run
 * @param {FsModule} [fsMod]
 * @returns {import('../types.js').AgentState}
 */
export function registerRun(file, { runId, pid = null, purpose = null, model = null }, fsMod = fs) {
  const state = readState(file, fsMod);
  state.runs = state.runs.filter(/**
   * @param {any} r
   */
  (r) => r.runId !== runId);
  state.runs.push({
    runId,
    pid,
    purpose,
    model,
    startedAt: new Date().toISOString(),
    status: "running",
  });
  writeState(file, state, fsMod);
  return state;
}

/** record the spawned child pid for a run (liveness reconciliation).  * @param {any} file
 * @param {any} runId
 * @param {any} pid
 * @param {any} fsMod
*/
export function setRunPid(file, runId, pid, fsMod = fs) {
  const state = readState(file, fsMod);
  const run = state.runs.find(/**
   * @param {any} r
   */
  (r) => r.runId === runId);
  if (run) {
    run.pid = pid ?? null;
    writeState(file, state, fsMod);
  }
  return state;
}

/** mark a run exited (kept in the file for a while; status = exit code).  * @param {any} file
 * @param {any} runId
 * @param {any} exitCode
 * @param {any} fsMod
*/
export function markExited(file, runId, exitCode, fsMod = fs) {
  const state = readState(file, fsMod);
  const run = state.runs.find(/**
   * @param {any} r
   */
  (r) => r.runId === runId);
  if (run) {
    run.status = exitCode === 0 ? "done" : "failed";
    run.exitCode = exitCode;
    run.endedAt = new Date().toISOString();
  }
  writeState(file, state, fsMod);
  return state;
}

/**
 * reconcile registry entries the current dispatcher has no live child for.
 *
 * when the dispatcher service is restarted (deploy: systemd SIGTERMs the
 * cgroup — dispatcher AND its in-flight run children), the new dispatcher
 * process starts with an empty runsByQueue while agents-state.json still
 * lists those runs as "running". nothing ever reaps them, so the discord
 * presence stays stuck on dead runIds forever.
 *
 * at startup the dispatcher passes every registered run here; the
 * `isAlive` callback (pid -> bool) decides each entry's fate:
 *   - live pid  -> left untouched (orphaned but running; canSpawn stays
 *     conservative)
 *   - null/dead pid -> marked failed with an interrupted note so presence
 *     and the orchestrator see the truth.
 *
 * returns the number of entries reconciled.
  * @param {any} file
 * @param {any} arg1
*/
export function reconcileStaleRuns(file, { isAlive = /**
 * @param {any} pid
 */(pid) => pid != null && process.kill(pid, 0), reason = "interrupted", fsMod = fs } = {}) {
  const state = readState(file, fsMod);
  let count = 0;
  for (const run of state.runs) {
    if (run.status !== "running") continue;
    let alive = false;
    try { alive = isAlive(run.pid); } catch { alive = false; }
    if (alive) continue;
    run.status = "failed";
    run.exitCode = null;
    run.endedAt = new Date().toISOString();
    run.note = `${reason}: killed by dispatcher restart; never exited cleanly`;
    count++;
  }
  if (count) writeState(file, state, fsMod);
  return count;
}

/** prune finished runs older than maxAgeMs so the file doesn't grow forever.  * @param {any} file
 * @param {any} maxAgeMs
 * @param {any} fsMod
*/
export function pruneFinished(file, maxAgeMs = 24 * 60 * 60 * 1000, fsMod = fs) {
  const state = readState(file, fsMod);
  const cutoff = Date.now() - maxAgeMs;
  state.runs = state.runs.filter(/**
   * @param {any} r
   */
  (r) => {
    if (r.status === "running") return true;
    const ended = r.endedAt ? Date.parse(r.endedAt) : 0;
    return ended > cutoff;
  });
  writeState(file, state, fsMod);
  return state;
}

/** currently-running runs.
 * @param {string} file
 * @param {FsModule} [fsMod]
 * @returns {import('../types.js').AgentRun[]}
 */
export function listRunning(file, fsMod = fs) {
  return readState(file, fsMod).runs.filter(/**
   * @param {any} r
   */
  (r) => r.status === "running");
}

/**
 * attach/update a free-form note on a run (dude2-api discord_presence
 * notes surface here; the presence cycler prefers them).
  * @param {any} file
 * @param {any} runId
 * @param {any} note
 * @param {any} fsMod
*/
export function setRunNote(file, runId, note, fsMod = fs) {
  const state = readState(file, fsMod);
  const run = state.runs.find(/**
   * @param {any} r
   */
  (r) => r.runId === runId);
  if (run) {
    run.note = String(note).slice(0, 200);
    writeState(file, state, fsMod);
  }
  return state;
}

/**
 * can the dispatcher spawn another run right now? respects the
 * concurrency cap (design default 3, env-overridable).
 * @param {string} file
 * @param {number} [maxConcurrent]
 * @param {FsModule} [fsMod]
 * @returns {boolean}
 */
export function canSpawn(file, maxConcurrent = DEFAULT_MAX_CONCURRENT, fsMod = fs) {
  return listRunning(file, fsMod).length < maxConcurrent;
}
