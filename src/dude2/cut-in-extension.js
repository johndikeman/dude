/**
 * dude2 cut-in extension (phase 1 parallel play).
 *
 * a discord message in a live run's thread is not a new prompt: it should
 * interrupt that run at the next safe boundary (after the current assistant
 * turn's tool calls, before the next LLM call). pi's `context` hook fires
 * exactly there, so the dispatcher writes a small json file and this
 * extension appends it to the next model context as a user message.
 *
 * crash-safety: files are renamed to `<name>.consumed` before they are
 * injected, so a duplicate context event cannot deliver the same message
 * twice. a run's control dir is `$DUDE2_CONFIG_DIR/api/cut-in/<runId>/`.
 *
 * the same channel can carry `kind: "stop"` (ctx.abort()) for cancel.
 *
 * pure helpers are exported for tests; the default export is the pi hook.
 */

import fs from "fs";
import path from "path";

// within one dispatcher process, filenames must sort in write order even when
// several cut-ins arrive in the same millisecond. across processes the
// timestamp prefix still keeps things roughly ordered.
let cutInSeq = 0;

/** where cut-in messages for all runs live.  * @param {any} cfgDir
 * @param {any} env
*/
export function cutInRoot(cfgDir, env = process.env) {
  return env.DUDE2_CUT_IN_DIR || path.join(cfgDir, "api", "cut-in");
}

/** per-run control dir.  * @param {any} cfgDir
 * @param {any} runId
 * @param {any} env
*/
export function cutInDir(cfgDir, runId, env = process.env) {
  return path.join(cutInRoot(cfgDir, env), runId);
}

/**
 * write a cut-in file for a live run. fs-injectable.
 * returns the file path.
  * @param {any} cfgDir
 * @param {any} arg1
 * @param {any} fsMod
 * @param {any} env
*/
export function fileCutIn(cfgDir, { runId, text, kind = "message", opId = null, author = null }, fsMod = fs, env = process.env) {
  if (!runId) throw new Error("fileCutIn: runId is required");
  if (kind === "message" && (!text || typeof text !== "string")) {
    throw new Error("fileCutIn: text is required for a message cut-in");
  }
  const dir = cutInDir(cfgDir, runId, env);
  fsMod.mkdirSync(dir, { recursive: true });
  const payload = {
    runId,
    kind,
    text: text ?? null,
    author,
    opId,
    ts: new Date().toISOString(),
  };
  const file = path.join(
    dir,
    `${Date.now()}-${String(++cutInSeq).padStart(6, "0")}-${process.pid}-${Math.floor(Math.random() * 1e6)}.json`,
  );
  fsMod.writeFileSync(file, JSON.stringify(payload));
  return file;
}

/**
 * atomically claim every unconsumed cut-in for a run, oldest first.
 * each file is renamed to `.consumed` before being returned. corrupt files
 * are quarantined (renamed `.bad`) so one bad write can't wedge the run.
  * @param {any} dir
 * @param {any} fsMod
*/
export function takeCutIns(dir, fsMod = fs) {
  let names = [];
  try {
    names = fsMod.readdirSync(dir).filter(/**
     * @param {any} f
     */
    (f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let payload;
    try {
      payload = JSON.parse(fsMod.readFileSync(full, "utf8"));
    } catch {
      try { fsMod.renameSync(full, `${full}.bad`); } catch { /* best-effort */ }
      continue;
    }
    try {
      fsMod.renameSync(full, `${full}.consumed`);
    } catch {
      continue; // another process got it, or the fs is unhappy
    }
    out.push(payload);
  }
  return out;
}

/** append a cut-in as a plain user message (same shape pi's session uses).  * @param {any} items
 * @param {any} now
*/
export function cutInMessages(items, now = Date.now()) {
  return items
    .filter(/**
     * @param {any} item
     */
    (item) => item && item.kind !== "stop" && typeof item.text === "string")
    .map(/**
     * @param {any} item
     */
    (item) => ({
      role: "user",
      content: item.text,
      timestamp: now,
    }));
}

/**
 * pi extension entry. only active inside a dude2 run; the dispatcher gives
 * each run its own control dir via DUDE2_RUN_ID.
  * @param {any} pi
*/
export default function register(pi) {
  const cfgDir = process.env.DUDE2_CONFIG_DIR;
  const runId = process.env.DUDE2_RUN_ID;
  if (!cfgDir || !runId) return;

  const dir = cutInDir(cfgDir, runId);
  pi.on("context", /**
   * @param {any} event
   * @param {any} ctx
   */
  async (event, ctx) => {
    const items = takeCutIns(dir);
    if (!items.length) return;

    // stop/abort is delivered via the same channel. abort now; the run's
    // normal shutdown/presence path takes over.
    if (items.some(/**
     * @param {any} item
     */
    (item) => item.kind === "stop")) {
      try { ctx?.abort?.(); } catch { /* already idle/aborted */ }
      return;
    }

    const extra = cutInMessages(items);
    if (!extra.length) return;
    return { messages: [...event.messages, ...extra] };
  });
}
