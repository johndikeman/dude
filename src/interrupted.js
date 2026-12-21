/**
 * interrupted-run support.
 *
 * when a deploy restarts dude-wait.service, systemd SIGTERMs the whole
 * cgroup and an in-flight agent run dies mid-work. recovery has three
 * pieces (all written on SIGTERM, before the agent exits):
 *
 *   1. session marker: an `interrupted` custom entry appended to the pi
 *      session jsonl, so the transcript says "this session ended
 *      abnormally" instead of just stopping mid-message.
 *   2. per-run breadcrumbs (~/.config/dude/interrupted.d/<key>.json):
 *      { ts, reason, sessionFile, purpose, runId }. one file per run, so a
 *      cgroup SIGTERM hitting several agents at once cannot overwrite the
 *      others. `dude-agent --resume-interrupted` opens the session named on
 *      the command line (or the newest breadcrumb) and tells the model to
 *      finish/close out the prior run's half-done work.
 *   3. a resume ONE-SHOT wait function in wait-functions.d/ (fixed name
 *      so re-kills overwrite rather than pile up): fires the next tick
 *      with --resume-interrupted, self-deletes if the breadcrumb is gone
 *      or TTL-expired (24h) so a crash loop can't accumulate corpses.
 */

import fs from "fs";
import path from "path";

export const RESUME_ONESHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const RESUME_ONESHOT_NAME = "resume-interrupted";

/**
 * @param {string} [configDir]
 * @returns {string}
 */
export function breadcrumbFile(configDir = process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude")) {
  return path.join(configDir, "interrupted.json");
}

/**
 * per-run breadcrumb directory. a single SIGTERM can hit several agent
 * runs in the same cgroup, and they all write at nearly the same instant.
 * one shared file means the last writer erases everyone else; one file per
 * run (keyed by runId, falling back to the session path) keeps them all.
 * @param {string} [configDir]
 * @returns {string}
 */
export function breadcrumbDir(configDir = process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude")) {
  return path.join(configDir, "interrupted.d");
}

/** filesystem-safe key for a breadcrumb: run id preferred, then session file. */
export function breadcrumbKey(bc) {
  const raw = bc?.runId || bc?.sessionFile || bc?.ts || "unknown";
  return String(raw).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 200);
}

function breadcrumbEntryFile(configDir, bc) {
  return path.join(breadcrumbDir(configDir), `${breadcrumbKey(bc)}.json`);
}

function parseBreadcrumb(file) {
  try {
    const bc = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!bc || typeof bc.ts !== "string" || Number.isNaN(Date.parse(bc.ts))) return null;
    // non-enumerable so callers can pass the object around without leaking
    // the implementation path into prompts/logs.
    Object.defineProperty(bc, "__file", { value: file, enumerable: false });
    return bc;
  } catch {
    return null;
  }
}

export function userFunctionsDir() {
  return process.env.DUDE_WAIT_USER_FUNCTIONS_DIR ||
    path.join(
      process.env.DUDE_CONFIG_DIR || path.join(process.env.HOME || "/tmp", ".config/dude"),
      "wait-functions.d",
    );
}

/**
 * append an `interrupted` custom entry to a pi session, across pi
 * API versions. the session object's marker API has moved around:
 *   - pi 0.84.x: session.appendEntry(customType, data)
 *   - older/other builds: session.appendCustomEntry or
 *     session.sessionManager.appendCustomEntry
 * seen live 2026-09-28 (deploy restart during a discord-triggered run):
 * "activeSession.appendCustomEntry is not a function" — non-fatal
 * thanks to the caller's try/catch, but the session then had no
 * interrupted marker. this tries every known spelling and throws only
 * when none exist, so the caller can still log it.
 */
/**
 * @param {{appendEntry?: Function, appendCustomEntry?: Function, sessionManager?: {appendCustomEntry?: Function}}} session
 * @param {string} customType
 * @param {unknown} data
 */
export function appendSessionMarker(session, customType, data) {
  let lastErr;
  if (typeof session.appendEntry === "function") {
    try { return session.appendEntry(customType, data); } catch (err) { lastErr = err; }
  }
  if (typeof session.appendCustomEntry === "function") {
    try { return session.appendCustomEntry(customType, data); } catch (err) { lastErr = err; }
  }
  if (typeof session.sessionManager?.appendCustomEntry === "function") {
    try { return session.sessionManager.appendCustomEntry(customType, data); } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error(`no custom-entry append API on pi session (tried appendEntry/appendCustomEntry/sessionManager)`);
}

/** write the interrupted breadcrumb. returns the breadcrumb object.
 * channelId/runId let recovery put the resume back into the same discord
 * thread instead of spawning a fresh one.
 * @param {{
 *   reason?: string,
 *   sessionFile?: string|null,
 *   purpose?: string|null,
 *   channelId?: string|null,
 *   runId?: string|null,
 *   configDir?: string,
 * }} [opts]
 */
export function writeBreadcrumb({ reason, sessionFile, purpose = null, channelId = null, runId = null, configDir } = {}) {
  const bc = {
    ts: new Date().toISOString(),
    reason: String(reason || "unknown"),
    sessionFile: sessionFile || null,
    purpose: purpose || null,
    channelId: channelId || null,
    runId: runId || null,
  };
  const file = breadcrumbEntryFile(configDir, bc);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // atomic write: a restart mid-write must not leave a half JSON file that
  // consumes the only recovery breadcrumb.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(bc, null, 2));
  fs.renameSync(tmp, file);
  return bc;
}

/**
 * all live breadcrumbs, newest first. reads the per-run directory plus the
 * legacy single `interrupted.json` so an upgrade mid-incident still recovers.
 * @param {{ configDir?: string, ttlMs?: number, now?: number }} [opts]
 */
export function readBreadcrumbs({ configDir, ttlMs = RESUME_ONESHOT_TTL_MS, now = Date.now() } = {}) {
  /** @type {any[]} */
  const all = [];
  const add = (file) => {
    const bc = parseBreadcrumb(file);
    if (!bc) return;
    if (now - Date.parse(bc.ts) > ttlMs) return;
    all.push(bc);
  };

  add(breadcrumbFile(configDir));
  try {
    for (const f of fs.readdirSync(breadcrumbDir(configDir))) {
      if (f.endsWith(".json") && !f.includes(".tmp")) add(path.join(breadcrumbDir(configDir), f));
    }
  } catch { /* no dir yet */ }

  // a legacy breadcrumb and a per-run one can describe the same session;
  // keep the newest for each session (or run when no session file).
  const bySession = new Map();
  for (const bc of all) {
    const key = bc.sessionFile || bc.runId || bc.__file;
    const prev = bySession.get(key);
    if (!prev || Date.parse(bc.ts) > Date.parse(prev.ts)) bySession.set(key, bc);
  }
  return [...bySession.values()].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

/**
 * newest breadcrumb; null when missing/corrupt/stale past TTL. kept for
 * callers that only need one target (manual --resume-interrupted), but
 * recovery should use readBreadcrumbs().
 * @param {{ configDir?: string, ttlMs?: number, now?: number }} [opts]
 */
export function readBreadcrumb({ configDir, ttlMs = RESUME_ONESHOT_TTL_MS, now = Date.now() } = {}) {
  return readBreadcrumbs({ configDir, ttlMs, now })[0] || null;
}

/** delete one breadcrumb after its resume has been enqueued. */
export function clearBreadcrumbEntry(configDir, bc) {
  if (!bc) return;
  const file = bc.__file || breadcrumbEntryFile(configDir, bc);
  try { fs.unlinkSync(file); } catch { /* already gone */ }
  // also drop a legacy file if it refers to the same interruption.
  try {
    const legacyFile = breadcrumbFile(configDir);
    const legacy = parseBreadcrumb(legacyFile);
    if (legacy && (legacy.sessionFile || legacy.runId) &&
        (legacy.sessionFile === bc.sessionFile || legacy.runId === bc.runId)) {
      fs.unlinkSync(legacyFile);
    }
  } catch { /* best-effort */ }
}

/** delete all breadcrumbs (legacy callers / manual recovery).
 * @param {string} [configDir]
 */
export function clearBreadcrumb(configDir) {
  if (configDir && typeof configDir === "object") ({ configDir } = configDir);
  try { fs.unlinkSync(breadcrumbFile(configDir)); } catch { /* gone */ }
  try {
    for (const f of fs.readdirSync(breadcrumbDir(configDir))) {
      if (f.endsWith(".json")) fs.unlinkSync(path.join(breadcrumbDir(configDir), f));
    }
  } catch { /* gone */ }
}

/**
 * write the resume one-shot wait function. fixed name → at most one
 * pending resume; a newer kill overwrites the older one. returns the
 * path written.
 * @param {{reason?: string, ts?: string, sessionFile?: string|null, purpose?: string|null, dir?: string, configDir?: string}} [opts]
 */
/**
 * @param {{
 *   reason?: string,
 *   ts?: string,
 *   sessionFile?: string|null,
 *   purpose?: string|null,
 *   runId?: string|null,
 *   dir?: string,
 *   configDir?: string,
 * }} [opts]
 */
export function writeResumeOneShot({ reason, ts, sessionFile, purpose = null, runId = null, dir = userFunctionsDir(), configDir } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${RESUME_ONESHOT_NAME}.js`);
  const ctx = `previous agent run was interrupted by ${reason} at ${ts}; resume that session, verify any half-finished work (uncommitted files, open PRs, task-doc notes), and finish or cleanly close it out`;
  const body = `// AUTO-GENERATED by a SIGTERM-interrupted agent run (${ts}). one-shot:
// fires the next wait tick with --resume-interrupted, then retires.
export const oneshot = true;
export const purpose = null;
export const args = ["--resume-interrupted"];
${runId ? `export const runId = ${JSON.stringify(runId)};\n` : ""}

import fs from "fs";
import path from "path";

const BREADCRUMB = ${JSON.stringify(breadcrumbFile(configDir))};
const BREADCRUMB_DIR = ${JSON.stringify(breadcrumbDir(configDir))};
const TTL_MS = ${RESUME_ONESHOT_TTL_MS};
const MY_NAME = ${JSON.stringify(RESUME_ONESHOT_NAME)};

function loadBreadcrumbs() {
  const found = [];
  const add = (file) => {
    try {
      const bc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!bc || typeof bc.ts !== "string") return;
      if (Date.now() - Date.parse(bc.ts) > TTL_MS) return;
      found.push({ bc, file });
    } catch { /* none */ }
  };
  add(BREADCRUMB);
  try {
    for (const f of fs.readdirSync(BREADCRUMB_DIR)) {
      if (f.endsWith(".json") && !f.includes(".tmp")) add(path.join(BREADCRUMB_DIR, f));
    }
  } catch { /* no dir */ }
  return found.sort((a, b) => Date.parse(b.bc.ts) - Date.parse(a.bc.ts));
}

export async function check() {
  const found = loadBreadcrumbs();
  if (!found.length) {
    // nothing to resume: retire quietly instead of firing an idle run
    try { fs.unlinkSync(path.join(${JSON.stringify(dir)}, MY_NAME + ".js")); } catch { /* gone */ }
    return { fire: false, state: { retired: true } };
  }
  // consume the newest breadcrumb; if this resume run is itself killed, the
  // SIGTERM handler writes a fresh breadcrumb + oneshot. other entries stay
  // for the dispatcher's multi-run recovery loop.
  const file = found[0].file;
  try { fs.unlinkSync(file); } catch { /* gone */ }
  return { fire: true, context: ${JSON.stringify(ctx)}, state: { resumedAt: new Date().toISOString() } };
}
`;
  fs.writeFileSync(file, body);
  return file;
}

/**
 * resolve the session a `--resume-interrupted` run should open.
 *
 * the dispatcher passes `--resume-session <file>` explicitly because it
 * consumes the breadcrumb when it enqueues the resume (and a second
 * interruption before the child starts could overwrite the breadcrumb with
 * a different session). fall back to the breadcrumb for manual/v1-style
 * invocations. returns `{ sessionFile, ts }` or null when neither names an
 * existing file.
*/
export function resolveResumeTarget(/** @type {{argv?:string[], breadcrumb?:{sessionFile?:string|null, ts?:string|null}|null, exists?:(f:string)=>boolean}} */ { argv = process.argv, breadcrumb = null, exists = fs.existsSync } = {}) {
    /**
   */
const argValue = /**
 */(flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : null;
  };
  const target = argValue("--resume-session") || breadcrumb?.sessionFile || null;
  if (!target || !exists(target)) return null;
  return {
    sessionFile: target,
    ts: breadcrumb?.ts || argValue("--resume-ts") || "unknown time",
  };
}

/**
 * decide how a run should resume from its argv. `--resume-interrupted` is
 * SIGTERM recovery: it may fall back to the breadcrumb, uses the interrupted
 * recovery prompt, and consumes the breadcrumb. a bare `--resume-session`
 * (wait-runner continuation, discord thread callback, desktop follow-up)
 * opens that explicit session as normal context continuation: it never reads
 * or clears the breadcrumb and does not claim the run was interrupted.
 * @param {{
 *   argv?: string[],
 *   breadcrumb?: {sessionFile?:string|null, ts?:string|null}|null,
 *   exists?: (f:string)=>boolean,
 * }} [opts]
 */
export function planResume({ argv = process.argv, breadcrumb = null, exists = fs.existsSync } = {}) {
  const interrupted = argv.includes("--resume-interrupted");
  const explicitSession = argv.includes("--resume-session");
  if (!interrupted && !explicitSession) {
    return { wanted: false, interrupted: false, consumeBreadcrumb: false, target: null };
  }
  const target = resolveResumeTarget({
    argv,
    breadcrumb: interrupted ? breadcrumb : null,
    exists,
  });
  return {
    wanted: true,
    interrupted,
    consumeBreadcrumb: interrupted,
    target,
  };
}

/** prompt used when a run resumes an interrupted session.  * breadcrumb
*/
export function buildResumePrompt(breadcrumb, now = new Date()) {
  return `Current date: ${now.toLocaleString("en-US")}

your previous run was interrupted (SIGTERM, almost certainly a deploy restarting dude-wait.service) at ${breadcrumb?.ts ?? "unknown time"}. you have been resumed into that session's transcript: everything above is YOUR OWN prior context.

first order of business:
- read the transcript above and figure out exactly where you were killed mid-work
- look for half-finished state: uncommitted edits, feature branches, open PRs, half-edited task docs, stray temp files in the workspace
- either finish that work properly, or roll it back / leave a clean note explaining what's left
- when done, log a one-line "recovered from interruption" note in the usual places

do not start brand-new tasks before closing out the interrupted work.`;
}
