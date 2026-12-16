/**
 * dude2 run executor — how the dispatcher turns a queue entry into a
 * spawned, isolated agent run.
 *
 * phase 1 reuses v1's battle-tested agent binary (`dude-agent --once`)
 * verbatim: the hardening (tool-loop breaker, empty-response retry, stall
 * watchdog, crash guard, runtime cap, resume breadcrumbs) already lives
 * there and is proven. dude2-run wraps it with env-driven dude2 paths
 * (DUDE_CONFIG_DIR -> dude2 config dir, PI_SESSION_DIR -> per-run subdir)
 * so isolation comes from the environment, not a fork of the code.
 *
 * the executor is injectable (config.runImpl) so the e2e harness can swap
 * in a stub run impl and exercise the full dispatcher flow without a
 * model provider.
 */

import fs from "fs";
import path from "path";
import { buildTriggerDescriptor } from "../agent-prompt.js";

/**
 * build (cmd, env, opts) for spawning one run.
 * @param {ReturnType<typeof import("./config.js").loadConfig>} cfg dude2 config (loadConfig())
 * @param {import("./queue.js").QueueEntry & { runId: string, workspace?: string }} entry claimed queue entry
 * @param {{ runImplPath?: string|null }} [opts]
 */
export function buildRunInvocation(cfg, entry, opts = {}) {
  const impl = opts.runImplPath ?? cfg.runImpl ?? defaultV1AgentPath();
  const purpose = entry.type === "purpose" ? purposeFromEntry(entry) : null;
  const runSessionDir = path.join(cfg.sessionDir, entry.runId);
  const trigger = describeTrigger(entry);
  const triggerDescriptor = buildTriggerDescriptor(entry);

  const args = ["--once"];
  if (purpose) args.push("--purpose", purpose);
  if (entry.context) args.push("--context", entry.context);
  if (Array.isArray(entry.args)) args.push(...entry.args.map(String));

  /** @type {Record<string, string|undefined>} */
  const env = {
    ...process.env,
    // v1 binary reads these; point every one of them at dude2 state
    DUDE_CONFIG_DIR: cfg.configDir,
    // phase 1 parallel play: the dispatcher reserves a per-run workspace.
    // fall back to the legacy single workspace for manual/e2e invocations.
    DUDE_WORKING_DIR: entry.workspace || cfg.workspace,
    PI_SESSION_DIR: runSessionDir,
    // v1 index.js does path.join(process.env.OBSIDIAN_DIR, ...) at module
    // load — undefined here crashed every run (see task doc 2026-11-13)
    OBSIDIAN_DIR: cfg.obsidianDir,
    DUDE_MODEL: cfg.model,
    DUDE_MODEL_PROVIDER: cfg.modelProvider,
    DUDE_FALLBACK_MODEL: cfg.fallbackModel,
    DUDE_FALLBACK_MODEL_PROVIDER: cfg.fallbackModelProvider,
    DUDE_MAX_RUNTIME_MS: String(cfg.maxRuntimeMs),
    // dude2 markers the run can see for its own bookkeeping
    DUDE2_RUN_ID: entry.runId ?? "",
    DUDE2_QUEUE_ID: String(entry.id),
    ...(entry.workspace ? { DUDE2_WORKSPACE: entry.workspace } : {}),
    // what caused this run. v1's notify module uses TRIGGER_TEXT in its
    // start/finish pings and suppresses the pings entirely for discord-
    // triggered runs (the final reply is forwarded to the thread instead).
    DUDE2_TRIGGER_SOURCE: entry.source,
    DUDE2_TRIGGER_TEXT: trigger.text,
    // structured "how was i invoked" descriptor consumed by agent-prompt.js.
    // context (potentially huge) still travels separately via --context.
    DUDE2_TRIGGER: JSON.stringify(triggerDescriptor),
    DUDE2_NOTIFY: trigger.silent ? "off" : "on",
    DUDE2_DISCORD_CHANNEL_ID: entry.channelId || "",
    DUDE2_CONFIG_DIR: cfg.configDir,
    DUDE2_SESSION_DIR: cfg.sessionDir,
    DUDE2_OBSIDIAN_DIR: cfg.obsidianDir,
    DUDE2_LOG_DIR: cfg.logDir,
    DUDE2_QUEUE_DB: cfg.queueDb,
    DUDE2_AGENTS_STATE_FILE: cfg.agentsStateFile,
    DUDE2_DISCORD_SESSION_MAP: cfg.discordSessionMap,
    DUDE2_WATCH_STATE_FILE: cfg.watchStateFile,
    DUDE2_LAST_RUN_FILE: cfg.lastRunFile,
    DUDE2_REPLIES_DIR: cfg.repliesDir,
    DUDE2_QUEUE_DROP_DIR: cfg.queueDropDir,
    DUDE2_PRESENCE_DIR: cfg.presenceDir,
    DUDE2_LOG_INDEX_DB: cfg.logIndexDb ?? undefined,
    DUDE2_TASKS_FILE: cfg.tasksFile ?? undefined,
    DUDE2_PROJECTS_FILE: cfg.projectsFile ?? undefined,
    DUDE_PROJECTS_FILE: cfg.projectsFile ?? undefined,
  };
  env.DUDE_LAST_RUN_FILE = cfg.lastRunFile;

  // real parent/child lineage (2026-11-30): a spawned run records which run
  // called it, and — when the parent already has a pi session — the exact
  // parent session file, so the child's pi session header can carry
  // parentSession and the reviewer/tree gets real data instead of guessing.
  const parentRunId = entry.parentRunId ?? null;
  if (parentRunId) {
    env.DUDE2_PARENT_RUN_ID = parentRunId;
    const parentSession = resolveParentSessionFile(cfg, parentRunId);
    if (parentSession) env.DUDE2_PARENT_SESSION = parentSession;
  }

  return { cmd: process.execPath, args: [impl, ...args], env, runSessionDir, purpose };
}

/**
 * human-readable cause of a run + whether start/finish pings should be
 * silenced. explicitly-triggered discord runs are silent: john already sees
 * the thread/reply, so "dude run starting/finished" is just noise. every
 * other trigger names its actual source so scheduled pings are actionable.
 * an explicit entry.trigger (set by the watcher/drop/CLI) wins.
 */
/**
 * @param {Partial<import("./queue.js").QueueEntry>} [entry]
 * @returns {{ text: string, silent: boolean }}
 */
export function describeTrigger(entry = {}) {
  const explicit = typeof entry.trigger === "string" ? entry.trigger.trim() : "";
  const silent = entry.source === "discord";
  if (explicit) return { text: explicit, silent };
  switch (entry.source) {
    case "discord":
      return { text: "discord message", silent: true };
    case "file-watch":
      return { text: "index file edit", silent: false };
    case "file-drop":
      return { text: "called by another agent", silent: false };
    case "schedule":
      return { text: "scheduled cron", silent: false };
    case "wait-runner":
      return { text: "wait-runner update", silent: false };
    case "api":
      return { text: "api enqueue", silent: false };
    default:
      return { text: "scheduled run", silent: false };
  }
}

/**
 * newest-mtime pi session jsonl under sessions/<parentRunId>/. undefined when
 * the run dir is missing/empty (the child still gets DUDE2_PARENT_RUN_ID; it
 * just cannot name a session file yet).
 */
/**
 * @param {ReturnType<typeof import("./config.js").loadConfig>} cfg
 * @param {string|null} parentRunId
 * @param {{ fsMod?: typeof fs }} [opts]
 */
export function resolveParentSessionFile(cfg, parentRunId, { fsMod = fs } = {}) {
  if (!parentRunId) return undefined;
  const dir = path.join(cfg.sessionDir, parentRunId);
  let files = [];
  try {
    files = fsMod
      .readdirSync(dir)
      .filter(/**
       * @param {any} f
       */
      (f) => f.endsWith(".jsonl"))
      .map(/**
       * @param {any} f
       */
      (f) => {
        const full = path.join(dir, f);
        let mtimeMs = 0;
        try { mtimeMs = fsMod.statSync(full).mtimeMs; } catch { /* race: ignore */ }
        return { full, mtimeMs };
      });
  } catch {
    return undefined;
  }
  if (!files.length) return undefined;
  files.sort(/**
   * @param {any} a
   * @param {any} b
   */
  (a, b) => b.mtimeMs - a.mtimeMs || b.full.localeCompare(a.full));
  return files[0].full;
}

/**
 * pi SessionManager.create options for a run. extracted from src/index.js so
 * the lineage wiring is unit-testable without booting pi (test seam from the
 * test plan). absent env -> {} (pi's default: no parent).
  * @param {any} env
*/
export function sessionCreateOptions(env = process.env) {
  return env.DUDE2_PARENT_SESSION ? { parentSession: env.DUDE2_PARENT_SESSION } : {};
}

/**
 * @param {any} entry
 */
function purposeFromEntry(entry) {
  // queue entries may carry an explicit purpose marker in context lines
  // ("purpose: <name>") or use entry.runId-prefixed naming; default to the
  // generic prompt flow (no purpose flag) for plain prompts.
  const m = entry.context?.match(/^purpose:\s*(\S+)/m);
  return m ? m[1] : null;
}

/** resolve the bundled v1 dude-agent entry script (same package).
 * @returns {string}
 */
export function defaultV1AgentPath() {
  // src/dude2/run-executor.js -> package root/src/index.js
  return new URL("../index.js", import.meta.url).pathname;
}

/**
 * is this process's run finished? reads the run result file the v1 agent
 * writes on exit (src/run-result.js convention) — the dispatcher polls
 * child exit directly, so this is only a helper for tests/inspection.
 * @param {import('../types.js').DudeConfig} cfg
 * @param {string} _runId
 * @returns {string}
 */
/**
 * @param {ReturnType<typeof import("./config.js").loadConfig>} cfg
 * @param {string} runId
 */
export function resultFilePath(cfg, runId) {
  return cfg.lastRunFile ?? path.join(cfg.configDir, "last-run.json");
}
