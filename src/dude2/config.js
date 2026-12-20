/**
 * dude2 config — env-driven state paths (the nix rule).
 *
 * every dude2 state file path is overridable via env vars so the nix
 * homeManagerModule (services.dude2-agent) is the single source of truth
 * for where everything lives. defaults NEVER point at v1's paths: dude2
 * and dude v1 must coexist with zero shared mutable state.
 *
 * REQUIRED by the project objective (verbatim): "ensure 100% embed it
 * into the bones of this project (add to AGENTS.md) that we need to have
 * all state file paths tracked/configurable with nix."
 */

import path from "path";

/** every state path dude2 owns, as { envVar, default } */
export const PATH_SPECS = {
  configDir: { envVar: "DUDE2_CONFIG_DIR" },
  workspace: { envVar: "DUDE2_WORKSPACE" },
  // phase 1 parallel play: reusable per-run workspaces live here. distinct
  // from `workspace` (the legacy/manual single dir) so the pool can be
  // reaped and reset without touching a hand-run workspace.
  workspacesDir: { envVar: "DUDE2_WORKSPACES_DIR" },
  sessionDir: { envVar: "DUDE2_SESSION_DIR" },
  // the v1 agent binary dude2-run delegates to reads OBSIDIAN_DIR at module
  // load (tasks file paths) — it must be set or every run crashes instantly
  // (v1 run crash, 2026-11-13: pings to dude 2 died with ERR_INVALID_ARG_TYPE)
  obsidianDir: { envVar: "DUDE2_OBSIDIAN_DIR" },
  queueDb: { envVar: "DUDE2_QUEUE_DB" },
  agentsStateFile: { envVar: "DUDE2_AGENTS_STATE_FILE" },
  logDir: { envVar: "DUDE2_LOG_DIR" },
  discordSessionMap: { envVar: "DUDE2_DISCORD_SESSION_MAP" },
  watchStateFile: { envVar: "DUDE2_WATCH_STATE_FILE" },
  waitStateFile: { envVar: "DUDE2_WAIT_STATE_FILE" },
  waitFunctionsDir: { envVar: "DUDE2_WAIT_FUNCTIONS_DIR" },
  engThreadsFile: { envVar: "DUDE2_ENG_THREADS_FILE" },
  lastRunFile: { envVar: "DUDE2_LAST_RUN_FILE" },
  repliesDir: { envVar: "DUDE2_REPLIES_DIR" },
  queueDropDir: { envVar: "DUDE2_QUEUE_DROP_DIR" },
  presenceDir: { envVar: "DUDE2_PRESENCE_DIR" },
  logIndexDb: { envVar: "DUDE2_LOG_INDEX_DB" },
  reviewDb: { envVar: "DUDE2_REVIEW_DB" },
  desktopBridgeTokenFile: { envVar: "DUDE2_DESKTOP_BRIDGE_TOKEN_FILE" },
  tasksFile: { envVar: "DUDE2_TASKS_FILE" },
  projectsFile: { envVar: "DUDE2_PROJECTS_FILE" },
};

/** default config dir for a given HOME (deliberately distinct from v1) */
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function defaultConfigDir(env = process.env) {
  return path.join(env.HOME || "/tmp", ".config/dude2");
}

export const DEFAULT_CONFIG_DIR = defaultConfigDir();

/**
 * load the dude2 config from `env` (defaults to process.env).
 * every path env-overridable; every default under the dude2 config dir.
 */
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import('../types.js').DudeConfig}
 */
export function loadConfig(env = process.env) {
  const configDir = env.DUDE2_CONFIG_DIR || defaultConfigDir(env);
  /** @param {...string} parts */
  const under = /**
   */
  (...parts) => path.join(configDir, ...parts);
  const cfg = {
    configDir,
    workspace: env.DUDE2_WORKSPACE || path.join(env.HOME || "/tmp", "dude2-workspace"),
    workspacesDir: env.DUDE2_WORKSPACES_DIR || under("workspaces"),
    sessionDir: env.DUDE2_SESSION_DIR || under("sessions"),
    obsidianDir: env.DUDE2_OBSIDIAN_DIR || path.join(env.HOME || "/tmp", "vault"),
    queueDb: env.DUDE2_QUEUE_DB || under("queue.db"),
    agentsStateFile: env.DUDE2_AGENTS_STATE_FILE || under("agents-state.json"),
    logDir: env.DUDE2_LOG_DIR || under("logs"),
    discordSessionMap: env.DUDE2_DISCORD_SESSION_MAP || under("discord-message-sessions.json"),
    watchStateFile: env.DUDE2_WATCH_STATE_FILE || under("watch-state.json"),
    // event-driven future runs: user-authored wait functions are checked on
    // an interval by the dispatcher and enqueue normal runs (same runId,
    // workspace, pi session, thread and logging as any other queue input).
    waitStateFile: env.DUDE2_WAIT_STATE_FILE || under("wait-state.json"),
    waitFunctionsDir: env.DUDE2_WAIT_FUNCTIONS_DIR || under("wait-functions.d"),
    waitIntervalMs: positiveInt(env.DUDE2_WAIT_INTERVAL_MS, 15 * 60 * 1000),
    waitFunctionsEnabled: env.DUDE2_WAIT_FUNCTIONS_ENABLED !== "0",
    // engineering pipeline -> discord thread registry (one thread per project)
    engThreadsFile: env.DUDE2_ENG_THREADS_FILE || under("eng-threads.json"),
    lastRunFile: env.DUDE2_LAST_RUN_FILE || under("last-run.json"),
    repliesDir: env.DUDE2_REPLIES_DIR || under("replies"),
    queueDropDir: env.DUDE2_QUEUE_DROP_DIR || under("queue.d"),
    presenceDir: env.DUDE2_PRESENCE_DIR || under("api", "presence"),
    logIndexDb: env.DUDE2_LOG_INDEX_DB || null,
    // session reviewer (src/dude2/reviewer): sqlite annotation store, server
    // port/token, and extra (v1) session roots. the db is a mutable path, so
    // it obeys the nix rule like everything else.
    reviewDb: env.DUDE2_REVIEW_DB || under("review", "review.db"),
    reviewPort: nonNegativeInt(env.DUDE2_REVIEW_PORT, 4723),
    // rescan the session files this often while the reviewer runs (a finished
    // session used to stay invisible until a service restart).
    reviewSyncMs: positiveInt(env.DUDE2_REVIEW_SYNC_MS, 30_000),
    reviewToken: env.DUDE2_REVIEW_TOKEN || null,
    // desktop/android query bridge (src/dude2/desktop). loopback only; the
    // tailnet+Caddy gateway is the transport. token file is shared with the
    // reviewer token source when set (server-side only).
    desktopBridgePort: nonNegativeInt(env.DUDE2_DESKTOP_BRIDGE_PORT, 4725),
    desktopBridgeTokenFile: env.DUDE2_DESKTOP_BRIDGE_TOKEN_FILE || null,
    // mega-cheap model used once per new session to generate a short title;
    // falls back to the first user prompt then the run id when unavailable.
    desktopTitleModel: env.DUDE2_DESKTOP_TITLE_MODEL || "openrouter/free",
    desktopTitleModelProvider: env.DUDE2_DESKTOP_TITLE_MODEL_PROVIDER || "openrouter",
    // v1 import is ON by default (john 2026-11-30: "on by default but clearly
    // labeled as v1"), read-only. set DUDE2_REVIEW_EXTRA_SESSION_DIRS to a
    // colon list to override; an empty value disables v1 import entirely.
    reviewExtraSessionDirs: parseDirList(
      env.DUDE2_REVIEW_EXTRA_SESSION_DIRS,
      env.DUDE2_REVIEW_EXTRA_SESSION_DIRS === undefined
        ? [path.join(env.HOME || "/tmp", ".config/dude/sessions")]
        : [],
    ),
    tasksFile: env.DUDE2_TASKS_FILE || null,
    projectsFile: env.DUDE2_PROJECTS_FILE || null,
    // agent runtime knobs
    // deepseek v4.1 flash 1017: primary dude2 model (john 2026-11-29) — 1M ctx,
    // reasoning-capable, $0.15/$0.6 per M tokens (weekly peak pricing double).
    model: env.DUDE2_MODEL || "deepseek/deepseek-v4.1-flash-1017",
    modelProvider: env.DUDE2_MODEL_PROVIDER || "openrouter",
    fallbackModel: env.DUDE2_FALLBACK_MODEL || "openrouter/free",
    fallbackModelProvider: env.DUDE2_FALLBACK_MODEL_PROVIDER || "openrouter",
    maxConcurrentRuns: positiveInt(env.DUDE2_MAX_CONCURRENT_RUNS, 3),
    // how many times a lock-skipped (exit 75) queue entry is requeued before
    // the dispatcher gives up and marks it complete with a failure result.
    maxQueueRetries: positiveInt(env.DUDE2_MAX_QUEUE_RETRIES, 5),
    maxRuntimeMs: nonNegativeInt(env.DUDE2_MAX_RUNTIME_MS, 4 * 60 * 60 * 1000),
    discordToken: env.DUDE2_DISCORD_TOKEN || null,
    notifyChannelId: env.DUDE2_NOTIFY_CHANNEL_ID || env.DUDE_NOTIFY_CHANNEL_ID || null,
    pollIntervalMs: positiveInt(env.DUDE2_POLL_INTERVAL_MS, 2000),
    fileWatchEnabled: env.DUDE2_FILE_WATCH_ENABLED !== "0",
    fileWatchPollMs: positiveInt(env.DUDE2_FILE_WATCH_POLL_MS, 5000),
    fileQuietMs: nonNegativeInt(env.DUDE2_FILE_QUIET_MS, 7 * 60 * 1000),
    // the v1 agent binary dude2-run delegates to (reuses the battle-tested
    // hardening verbatim; injectable for e2e tests)
    runImpl: env.DUDE2_RUN_IMPL || null,
    // compaction (phase 3): tuned for the primary model's window by default; the
    // run writes these into the workspace .pi/settings.json pi reads
    compactionEnabled: env.DUDE2_COMPACTION_ENABLED !== "0",
    compactionReserveTokens: positiveInt(env.DUDE2_COMPACTION_RESERVE_TOKENS, 24_000),
    compactionKeepRecentTokens: positiveInt(env.DUDE2_COMPACTION_KEEP_RECENT_TOKENS, 32_000),
    // log export (phase 4): supabase first, disk-local fallback
    exportSupabaseUrl: env.DUDE2_EXPORT_SUPABASE_URL || null,
    exportSupabaseKey: env.DUDE2_EXPORT_SUPABASE_KEY || null,
    exportSupabaseTable: env.DUDE2_EXPORT_SUPABASE_TABLE || "langfuse_traces",
    exportDir: env.DUDE2_EXPORT_DIR || null, // resolved from logDir below
  };
  // defaults that derive from configDir
  if (!env.DUDE2_WORKSPACE) cfg.workspace = path.join(configDir, "workspace");
  if (!env.DUDE2_WORKSPACES_DIR) cfg.workspacesDir = path.join(configDir, "workspaces");
  if (!cfg.exportDir) cfg.exportDir = path.join(cfg.logDir, "export");
  if (!cfg.logIndexDb) cfg.logIndexDb = path.join(cfg.logDir, "index.db");
  // dude2 has its own task index so v1 and dude2 never process the same
  // checklist (john 2026-11-29: "make a separate dude2-tasks file like for
  // the ai-projects flow").
  if (!cfg.tasksFile) cfg.tasksFile = path.join(cfg.obsidianDir, "dude2-tasks.md");
  if (!cfg.projectsFile) cfg.projectsFile = path.join(cfg.obsidianDir, "ai-projects-dude2.md");
  return cfg;
}

/** colon-separated path list; empty string -> []; trims blanks.  * raw
*/
function parseDirList(raw, dflt) {
  if (raw === undefined) return dflt;
  if (raw === "") return [];
  return String(raw)
    .split(":")
    .map(/**
     */
    (p) => p.trim())
    .filter(Boolean);
}

/**
 */
function positiveInt(raw, dflt) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

/**
 * @param {string|undefined} raw
 * @param {number} dflt
 * @returns {number}
 */
function nonNegativeInt(raw, dflt) {
  if (raw == null || raw === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}

/**
 * the run-alongside-v1 invariant: dude2 must never touch v1's mutable
 * state. throws when any resolved dude2 path collides with v1's known
 * state locations (config dir, workspace, session dir, queue/state files).
 */
/**
 * @param {import('../types.js').DudeConfig} cfg
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {true}
 */
export function assertIsolation(cfg, env = process.env) {
  const v1Paths = new Set(/** @type {string[]} */ ([
    env.HOME ? path.join(env.HOME, ".config/dude") : null,
    env.DUDE_CONFIG_DIR,
    env.HOME ? path.join(env.HOME, "dude-workspace") : null,
    env.DUDE_WORKING_DIR,
    env.PI_SESSION_DIR,
    env.HOME ? path.join(env.HOME, ".config/dude/queue.db") : null,
    env.HOME ? path.join(env.HOME, ".config/dude/agents-state.json") : null,
  ].filter(/**
   */
  (p) => p != null)));
  const mine = [
    cfg.configDir, cfg.workspace, cfg.workspacesDir, cfg.sessionDir, cfg.queueDb, cfg.agentsStateFile,
    cfg.watchStateFile, cfg.waitStateFile, cfg.waitFunctionsDir, cfg.lastRunFile,
    cfg.repliesDir, cfg.queueDropDir, cfg.presenceDir, cfg.logIndexDb, cfg.reviewDb,
  ].filter((p) => p != null);
  for (const p of mine) {
    for (const v of v1Paths) {
      if (p === v || p.startsWith(v + path.sep) || v.startsWith(p + path.sep)) {
        throw new Error(
          `dude2/v1 state collision: "${p}" overlaps v1 path "${v}" — dude2 must never share mutable state with v1`,
        );
      }
    }
  }
  return true;
}
