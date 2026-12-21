#!/usr/bin/env node
import "dotenv/config";
// must be installed before anything that touches discord.js — a raw ws
// 'error' event with no listener kills the process mid-run (2026-11-03)
import { installCrashGuard } from "./crash-guard.js";
installCrashGuard();
import { Client, GatewayIntentBits, Partials } from "discord.js";
import fs from "fs";
import path from "path";
import stripAnsi from "strip-ansi";
import { isDudeTrigger } from "./discord-trigger.js";
import { startTypingLoop } from "./typing.js";
import {
  acquireScheduledPresence,
  releaseScheduledPresence,
  getScheduledPresenceClient,
} from "./scheduled-presence.js";
import {
  setAgentStatus,
  clearAgentStatus,
  attachStatusReady,
} from "./status.js";
import {
  MAX_EMPTY_RESPONSE_RETRIES,
  nudgePrompt,
  shouldNudge,
} from "./empty-response-retry.js";
import {
  LOOP_BREAK_GRACE,
  LOOP_THRESHOLD,
  createToolLoopDetector,
  loopAbortSummary,
  loopBreakPrompt,
} from "./loop-detect.js";
import { pathToFileURL } from "url";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { loadPurpose, parsePurposeArgs } from "./purpose.js";
import { resolveDefaultSkillPaths } from "./default-skills.js";
import {
  sendNotify,
  startedMessage,
  finishedMessage,
  finalReplyMessage,
  resolveRunTrigger,
  shouldNotifyRun,
} from "./notify.js";
import {
  readLock,
  acquireLock,
  acquireLockOrExit,
  releaseLock,
} from "./agent-lock.js";
import { startRuntimeCap, maxRuntimeMs, runtimeCapMsForRun } from "./runtime-cap.js";
import {
  createStallWatchdog,
  stallMs as stallWatchdogMs,
  diagMs as stallDiagMs,
  maxStallRetries,
  stallNudgePrompt,
  isStallProgressEvent,
} from "./stall-watchdog.js";
import { isAutoRetryFailure, retryErrorText } from "./auto-retry.js";
import { buildAgentPrompt, triggerFromEnv } from "./agent-prompt.js";
import { persistSystemPrompt } from "./system-prompt-record.js";
import {
  writeBreadcrumb,
  readBreadcrumbs,
  clearBreadcrumb,
  clearBreadcrumbEntry,
  writeResumeOneShot,
  planResume,
  buildResumePrompt,
  appendSessionMarker,
} from "./interrupted.js";
import { writeRunResult } from "./run-result.js";
import { createRequire } from "module";
import { fileDiscordSend } from "./dude2/api-extension.js";
import { sessionCreateOptions } from "./dude2/run-executor.js";
import { stampSessionVersion } from "./dude2/version.js";

const require = createRequire(import.meta.url);

/**
 * @import {AgentSession, AgentSessionEvent} from '@earendil-works/pi-coding-agent'
 */

/** @param {unknown} e */
function errText(e) {
  return e instanceof Error ? (e.stack || e.message) : String(e);
}

// resolve bundled pi extension entry points (provider extensions etc.) so the
// resource loader picks them up in every session
import { globalPiExtensionPaths } from "./agent-extensions.js";
import { fileURLToPath } from "url";
const ADDITIONAL_EXTENSION_PATHS = ["pi-gemini-batch", ...globalPiExtensionPaths()]
  .map(/**
   */
  (pkg) => {
    try {
      if (path.isAbsolute(pkg)) return pkg;
      return require.resolve(pkg); // absolute path to package main (src/index.js)
    } catch {
      return null;
    }
  })
  .filter(Boolean);
// dude2 runs (spawned via dude2-run, DUDE2_RUN_ID set) get the dude2-api
// extension: discord_send / spawn_run / discord_presence / op_read /
// session_query (phase 2 capability layer) + tuned compaction (phase 3)
if (process.env.DUDE2_RUN_ID) {
  ADDITIONAL_EXTENSION_PATHS.push(
    fileURLToPath(new URL("./dude2/api-extension.js", import.meta.url)),
    fileURLToPath(new URL("./dude2/compaction-extension.js", import.meta.url)),
    // phase 1 parallel play: discord follow-ups cut into a live run at the
    // next tool-call boundary instead of queueing a second session.
    fileURLToPath(new URL("./dude2/cut-in-extension.js", import.meta.url)),
  );
}

import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  truncateLine,
} from "@earendil-works/pi-coding-agent";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Message],
});
// belt-and-suspenders: keep the long-running client's ws errors from ever
// surfacing as unhandled events (the crash guard above also catches them)
client.on("error", /**
 */(e) => log(`discord client ws error: ${errText(e)}`));

/** @returns {{workingDir: string, configDir: string, piSessionDir: string, tasksFile: string, tasksDir: string, agentLogFile: string, logFile: string}} */
const getPaths = () => {
  const workingDir = /** @type {string} */ (process.env.DUDE_WORKING_DIR);
  const configDir = /** @type {string} */ (process.env.DUDE_CONFIG_DIR);
  const piSessionDir = /** @type {string} */ (process.env.PI_SESSION_DIR);
  const obsidianDir = /** @type {string} */ (process.env.OBSIDIAN_DIR);
  return {
    workingDir,
    configDir,
    piSessionDir,
    tasksFile: process.env.DUDE2_TASKS_FILE || path.join(obsidianDir, "ai-tasks.md"),
    tasksDir: path.join(obsidianDir, "tasks"),
    agentLogFile: path.join(obsidianDir, "agent-log.md"),
    logFile: path.join(configDir, "agent.log"),
  };
};

let MODEL_CODE = process.env.DUDE_MODEL || "z-ai/glm-5.3-flash";
let MODEL_PROVIDER = process.env.DUDE_MODEL_PROVIDER || "openrouter";
let FALLBACK_MODEL_CODE = process.env.DUDE_FALLBACK_MODEL || "openrouter/free";
let FALLBACK_MODEL_PROVIDER =
  process.env.DUDE_FALLBACK_MODEL_PROVIDER || "openrouter";
let USE_FALLBACK_ON_QUOTA_ERROR = true;

/** @param {string} msg - the message to log */
function log(msg) {
  const { logFile } = getPaths();
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(logFile, line + "\n");
  } catch (e) {}
}

let isRunning = false;
let emptyResponseRetries = 0; // nudges issued for the current run
// llm-stall watchdog state for the current run (src/stall-watchdog.js):
// a silently-hung llm request used to just sit there until the runtime
// cap hard-killed it, with zero feedback (incident 2026-10-29, session
// 01a1888d: 41 minutes of nothing after a tool result). the watchdog
// aborts the hung session and we re-prompt it here, capped.
let stallRetries = 0;
let stallAbortPending = false; // watchdog fired; waiting for the abort to settle
/** @type {object|null} */
let lastStallDiag = null; // verbose diag payload from the most recent stall fire
/** @type {(() => void)|null} */
let stopStallWatchdog = null;
// per-run event-loop delay monitor (stall diagnostics); stopped on run end
/** @type {(() => void)|null} */
let stopLoopMonitor = null;
let currentRunningTask = null;
let pausedTaskInfo = null; // Store info about paused tasks for status display
let lastRunHitQuotaLimit = false;

// the live session (set by runCycle, cleared on run end) — used by the
// SIGTERM handler to mark the session + write the resume breadcrumb
/** @type {AgentSession|null} */
let activeSession = null;
/** @type {string|null} */
let activePurpose = null;
let interruptHandled = false;
// wall-clock cap stop-fn for the current run (see runtime-cap.js); armed
// in runCycle, disarmed by releaseLockAndStopCap() on run end
/** @type {(() => boolean)|null} */
let stopRuntimeCap = null;

/**
 * how long a spawned dude2 run (DUDE2_RUN_ID set) waits for the parent's
 * agent lock before giving up (exit 75 -> dispatcher requeues). spawned runs
 * are launched while the parent orchestrator still holds the lock, so an
 * instant exit would silently drop the stage (incident 2026-11-29: the
 * testing-design stage run exited 75 during the gather run's final seconds).
 */
function lockWaitMs() {
  if (!process.env.DUDE2_RUN_ID) return 0;
  const raw = process.env.DUDE2_LOCK_WAIT_MS;
  const parsed = raw == null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 120_000;
}

/** end-of-run lock release that also disarms the wall-clock cap */
function releaseLockAndStopCap() {
  if (stopRuntimeCap) {
    try {
      stopRuntimeCap();
    } catch {
      /* nothing */
    }
    stopRuntimeCap = null;
  }
  // clear the discord presence so john can tell at a glance the run is over
  if (stopStallWatchdog) {
    try {
      stopStallWatchdog();
    } catch {
      /* nothing */
    }
    stopStallWatchdog = null;
  }
  // stop the per-run event-loop delay monitor (stall diagnostics)
  if (stopLoopMonitor) {
    try {
      stopLoopMonitor();
    } catch {
      /* nothing */
    }
    stopLoopMonitor = null;
  }
  clearAgentStatus(client, log);
  // scheduled runs hold a persistent presence client (see
  // scheduled-presence.js) — release it so the presence clears and the
  // one-shot process can exit cleanly
  void releaseScheduledPresence({ log });
  releaseLock();
}

/**
 * graceful SIGTERM: deploys restart dude-wait.service (and the purpose
 * services), which SIGTERMs the whole cgroup and kills in-flight agent
 * runs mid-work. instead of dying silently:
 *   - mark the pi session with an `interrupted` custom entry
 *   - drop a breadcrumb (interrupted.json) naming the session file
 *   - write a one-shot resume wait function that re-invokes the agent on
 *     the next tick with --resume-interrupted
 *   - release the agent lock and exit 0 (so the runner re-baselines the
 *     fired wait function and doesn't blindly re-fire it)
 *
 * note the resumed session still gets killed again on the NEXT deploy —
 * but each resume continues its own session, so work converges instead
 * of being forked. systemd gives us a grace window (TimeoutStopSec=90s).
 */
/** @param {string} sig */
function handleInterruptSignal(sig) {
  if (interruptHandled) return;
  interruptHandled = true;
  try {
    if (activeSession && isRunning) {
      const bc = writeBreadcrumb({
        reason: sig,
        sessionFile: activeSession.sessionFile ?? null,
        purpose: activePurpose,
        channelId: process.env.DUDE2_DISCORD_CHANNEL_ID || null,
        runId: process.env.DUDE2_RUN_ID || null,
      });
      try {
        appendSessionMarker(activeSession, "interrupted", {
          reason: sig,
          ts: bc.ts,
          note: "session ended abnormally; see interrupted.json + resume oneshot",
        });
      } catch (e) {
        log(`interrupt: session marker write failed: ${errText(e)}`);
      }
      try {
        const f = writeResumeOneShot({
          reason: sig,
          ts: bc.ts,
          sessionFile: bc.sessionFile,
          purpose: bc.purpose,
          runId: bc.runId,
        });
        log(`interrupt: wrote resume one-shot ${f}`);
      } catch (e) {
        log(`interrupt: resume oneshot write failed: ${errText(e)}`);
      }
      log(
        `interrupt: ${sig} during agent run; breadcrumb written (session=${bc.sessionFile ?? "?"})`,
      );
    }
  } catch (e) {
    log(
      `interrupt: breadcrumb handling failed: ${errText(e)}`,
    );
  }
  releaseLock();
  process.exit(sig === "SIGINT" ? 130 : 0);
}
process.on("SIGTERM", () => handleInterruptSignal("SIGTERM"));
process.on("SIGINT", () => handleInterruptSignal("SIGINT"));

// always record how we exited so the wait runner's lazy re-baseline can
// tell clean runs from failed ones for detached spawns
process.on("exit", /**
 */(code) => {
  writeRunResult({
    exitCode: interruptHandled ? 0 : code,
    sessionFile: activeSession?.sessionFile ?? null,
    purpose: activePurpose,
  });
});

/** @returns {string} */
function getDiscordSessionMapPath() {
  return path.join(/** @type {string} */ (getPaths().configDir), "discord-message-sessions.json");
}

/** @returns {Record<string, {sessionFile: string, timestamp: string}>} */
function loadDiscordSessionMap() {
  const file = getDiscordSessionMapPath();
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      log(`error loading discord session map: ${errText(e)}`);
    }
  }
  return {};
}

/** @param {Record<string, {sessionFile: string, timestamp: string}>} map */
function saveDiscordSessionMap(map) {
  try {
    fs.writeFileSync(getDiscordSessionMapPath(), JSON.stringify(map, null, 2));
  } catch (e) {
    log(`error saving discord session map: ${errText(e)}`);
  }
}

/**
 * @param {Record<string, {sessionFile: string, timestamp: string}>} map
 * @param {number} [maxAgeDays]
 * @returns {Record<string, {sessionFile: string, timestamp: string}>}
 */
function cleanupOldDiscordSessionEntries(map, maxAgeDays = 30) {
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  /** @type {Record<string, {sessionFile: string, timestamp: string}>} */
  const cleaned = {};
  for (const [key, value] of Object.entries(map)) {
    if (value.timestamp && new Date(value.timestamp).getTime() > cutoff) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

// runCycle can start before the gateway is up (watcher/scheduled triggers
// fire right after client.login()), so queued presence updates get applied here
attachStatusReady(client, log);

client.once("ready", async () => {
  log(`Logged in as ${client.user?.tag}!`);
  log(`Current working directory: ${getPaths().workingDir}`);
});

client.on("messageCreate", /**
 */async (message) => {
  try {
    await handleMessage(message);
  } catch (e) {
    // a runCycle throw after the lock was acquired (model resolution,
    // session creation, prompt build...) must not leak the agent lock —
    // a leaked lock with an alive discord-service pid blocks every other
    // trigger until the 6h age-stale takeover (seen 2026-09-28).
    releaseLockAndStopCap();
    log(`error handling message ${message.id}: ${errText(e)}`);
  }
});

/**
 * non-discord runs (scheduled cron + wait-fired --once, incl. purposes)
 * used to be totally silent on discord — john asked to ping there when
 * such a run starts and finishes. both helpers are fire-and-forget: a
 * discord hiccup must never delay or crash the run (see notify.js).
 */
/**
 * @param {{trigger: string, purpose?: string|null, context?: string|null}} opts
 */
async function notifyRunStart({ trigger, purpose, context }) {
  if (!shouldNotifyRun()) return;
  try {
    if (process.env.DUDE2_RUN_ID) {
      fileDiscordSend(process.env.DUDE2_CONFIG_DIR, {
        runId: process.env.DUDE2_RUN_ID,
        text: startedMessage({ trigger, purpose, context }),
        channelId: process.env.DUDE2_DISCORD_CHANNEL_ID || null,
      });
      return;
    }
    // scheduled runs hold a persistent presence client (acquireScheduledPresence
    // has usually already run by the time the start ping fires) — reuse it so
    // pings don't spin up throwaway clients; falls back to the main service
    // client inside the discord service, or a throwaway in one-shot runs.
    await sendNotify({
      existingClient: (await acquireScheduledPresence({ log }).catch(() => null))?.client || getScheduledPresenceClient() || client,
      content: startedMessage({ trigger, purpose, context: context ? { summary: context } : null }),
      paths: getPaths(),
      log,
    });
  } catch (e) {
    log(`notify: start ping failed: ${errText(e)}`);
  }
}

/**
 * @param {{
 *   outcome: string,
 *   trigger,
 *   summary?: string,
 *   err?,
 *   sessionFile?: string|null,
 * }} opts
 */
async function notifyRunFinish({ outcome, trigger, summary, err, sessionFile }) {
  if (!shouldNotifyRun()) {
    // discord-triggered runs stay silent for start/finish pings, but the
    // session's final reply (and any error) must still land in the thread.
    // without this the trigger-aware silence fix ate the run's only output.
    if (process.env.DUDE2_RUN_ID) {
      try {
        const text = finalReplyMessage({ outcome, summary, err });
        if (text) {
          fileDiscordSend(process.env.DUDE2_CONFIG_DIR, {
            runId: process.env.DUDE2_RUN_ID,
            text,
            channelId: process.env.DUDE2_DISCORD_CHANNEL_ID || null,
          });
        }
      } catch (e) {
        log(`notify: final reply failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return;
  }
  try {
    if (process.env.DUDE2_RUN_ID) {
      fileDiscordSend(process.env.DUDE2_CONFIG_DIR, {
        runId: process.env.DUDE2_RUN_ID,
        text: finishedMessage({ outcome, trigger, summary, err, sessionFile }),
        channelId: process.env.DUDE2_DISCORD_CHANNEL_ID || null,
      });
      return;
    }
    const msg = await sendNotify({
      existingClient: getScheduledPresenceClient() || client,
      content: finishedMessage({ outcome, trigger, summary, err, sessionFile }),
      paths: getPaths(),
      log,
    });
    // map the message so john can reply-to it to continue the session
    if (msg?.id && sessionFile) {
      const map = loadDiscordSessionMap();
      map[msg.id] = {
        sessionFile,
        timestamp: new Date().toISOString(),
      };
      saveDiscordSessionMap(cleanupOldDiscordSessionEntries(map));
    }
  } catch (e) {
    log(`notify: finish ping failed: ${errText(e)}`);
  }
}

/** this triggers a one-off run of the agent, separate from the periodic cron job
 * 
 @param {import('discord.js').Message} message - the discord message that triggered the agent run */
async function handleMessage(message) {
  // Ignore bot messages
  if (message.author.bot) return;

  log(
    `discord message from ${message.author.tag} (${message.channelId}, dm=${!message.guild})`,
  );

  // Check if this is a reply to a bot message
  // Fetch the referenced message with a hard timeout - this REST call can
  // hang (rate limits, lost REST connection) and would deadlock the handler.
  const referencedMessage = message.reference
    ? await Promise.race([
        message.fetchReference(),
        new Promise(/**
         */
        (resolve) => setTimeout(() => resolve(null), 5000)),
      ]).catch(() => null)
    : null;

  // or if user directly tagged the bot (works in DMs too)
  const taggedBotDirectly = message.mentions.has(client.user?.id ?? "");

  // only a reply to THIS bot counts. the old `author.bot` check fired on
  // replies to dude2 (or any other bot) in shared channels, so dude1 kept
  // answering messages meant for dude2.
  const repliedToBot = referencedMessage?.author?.id === client.user?.id;
  const isDM = !message.guild;

  // Trigger on a reply to one of the bot's messages, a direct tag,
  // or any non-bot DM.
  if (!isDudeTrigger({
    referencedAuthorId: referencedMessage?.author?.id ?? null,
    selfId: client.user?.id ?? null,
    mentionedSelf: taggedBotDirectly,
    isDm: isDM,
  })) {
    log(
      `ignoring message ${message.id}: repliedToBot=${repliedToBot} taggedBot=${taggedBotDirectly}`,
    );
    return;
  }

  /** @type {string|null} */
  let sessionFileToResume = null;
  if (repliedToBot && referencedMessage) {
    const map = loadDiscordSessionMap();
    const entry = map[referencedMessage.id];
    if (entry?.sessionFile && fs.existsSync(entry.sessionFile)) {
      sessionFileToResume = entry.sessionFile;
      log(
        `found session to resume for message ${referencedMessage.id}: ${sessionFileToResume}`,
      );
    } else if (entry?.sessionFile) {
      log(`session file no longer exists for message ${referencedMessage.id}`);
    }
  }

  runCycle(message, sessionFileToResume).catch(/**
   */
  (e) =>
    log(`runCycle: failed: ${errText(e)}`),
  );
}

/** this triggers a one-off run of the agent, separate from the periodic cron job
 * @import {OmitPartialGroupDMChannel, Message} from 'discord.js'
 @param {import('discord.js').Message|null} [message] - the discord message that triggered the agent run
 * @param {string|null} [sessionFileToResume]
 */
async function runCycle(message = null, sessionFileToResume = null) {
  isRunning = true;
  emptyResponseRetries = 0;
  stallRetries = 0;
  stallAbortPending = false;
  lastStallDiag = null;
  lastRunHitQuotaLimit = false;
  // wall-clock cap: a runaway run must never hold the agent lock
  // indefinitely (incident 2026-09-24: a wait-fired run held the lock for
  // 13h while every pm/discord/wait cycle was skipped). the cap aborts
  // the session at the soft cap and hard-kills (exit 124) after grace.
  // releaseLockAndStopCap() below disarms it when the run ends.
  stopRuntimeCap = startRuntimeCap({
    ms: runtimeCapMsForRun(),
    log,
    session: null, // session doesn't exist yet; re-armed with it below
    releaseFn: () => releaseLock(),
  });
  // cross-process guard: only one agent run at a time (a scheduled timer
  // run must not overlap a wait-fired or discord-triggered run — they'd
  // step on each other's task-file edits and sessions). --once invocations
  // exit 75 so upstream runners treat it as "retry later", not "failed";
  // the long-running discord service just skips the message-triggered run.
  const isOneShotRun =
    process.argv.includes("--once") ||
    process.argv.includes("--cron") ||
    process.argv.includes("--run");
  if (isOneShotRun) {
    acquireLockOrExit({ log, waitMs: lockWaitMs() });
  } else if (!acquireLock()) {
    const holder = readLock();
    log(
      `runCycle: another agent run is in progress (pid ${holder?.pid ?? "?"}, started ${holder?.startedAt ?? "?"}${holder?.purpose ? `, purpose ${holder.purpose}` : ""}); skipping this trigger.`,
    );
    isRunning = false;
    return;
  }
  log(
    `runCycle: starting (${message ? "discord-triggered" : "scheduled"})${sessionFileToResume ? " [resumed]" : ""}`,
  );
  // show a presence in discord while the run is active so john can tell
  // at a glance a session is running (cleared by releaseLockAndStopCap)
  setAgentStatus(client, log);
  // scheduled (--once) runs never log in the main client, so the queued
  // presence above would never apply — acquire a persistent presence client
  // (presence + typing indicator in the notify channel) for the whole run.
  // fire-and-forget: a discord hiccup must never delay the run.
  if (!message && !process.env.DUDE2_RUN_ID) {
    void acquireScheduledPresence({ log });
  }

  // keep a "typing..." indicator visible in the channel for the whole run
  const stopTyping = message ? startTypingLoop(message.channel, { log }) : null;

  // Resolve all paths once and validate the critical ones up front so a
  // missing env var surfaces a clear error instead of an opaque
  // "Cannot read properties of undefined (reading 'startsWith')" deeper
  // inside the pi runtime.
  const paths = getPaths();
  const cwd = paths.workingDir;
  if (!cwd) {
    throw new Error(
      "DUDE_WORKING_DIR is not set; cannot create agent session without a working directory",
    );
  }
  if (!paths.configDir) {
    throw new Error(
      "DUDE_CONFIG_DIR is not set; cannot create agent session without a config directory",
    );
  }
  if (!paths.piSessionDir) {
    throw new Error(
      "PI_SESSION_DIR is not set; cannot create agent session without a session directory",
    );
  }
  log(`runCycle: working directory = ${cwd}`);

  // session resume: --resume-interrupted is SIGTERM recovery (opens the
  // explicit --resume-session or the breadcrumb, uses the recovery prompt,
  // clears the breadcrumb). a bare --resume-session (wait-runner
  // continuation, discord callback, desktop follow-up) also opens that
  // session, but as ordinary continuation: no breadcrumb handling and no
  // "interrupted" recovery prompt.
  const interruptedFlag = process.argv.includes("--resume-interrupted");
  const breadcrumbs = interruptedFlag ? readBreadcrumbs({ configDir: paths.configDir }) : [];
  const resumePlan = planResume({
    argv: process.argv,
    breadcrumb: breadcrumbs[0] || null,
  });
  let resumeInfo = null;
  if (resumePlan.wanted) {
    if (resumePlan.target) {
      sessionFileToResume = resumePlan.target.sessionFile;
      if (resumePlan.interrupted) {
        resumeInfo = resumePlan.target;
        log(
          `runCycle: resuming interrupted run from ${resumePlan.target.sessionFile} (killed at ${resumePlan.target.ts})`,
        );
      } else {
        log(`runCycle: resuming session from ${resumePlan.target.sessionFile}`);
      }
    } else {
      log(
        resumePlan.interrupted
          ? "runCycle: --resume-interrupted set but no valid breadcrumb/session; running normally"
          : "runCycle: --resume-session set but session file missing; running normally",
      );
    }
    if (resumePlan.consumeBreadcrumb) {
      // consume only the breadcrumb this run opened; another killed run may
      // still be waiting in the same directory for its own resume.
      const used = breadcrumbs.find(/**
       */
      (b) => resumePlan.target && b.sessionFile === resumePlan.target.sessionFile) || breadcrumbs[0];
      if (used) clearBreadcrumbEntry(paths.configDir, used);
      else clearBreadcrumb(paths.configDir);
    }
  }

  // purpose support: dude-agent --once --purpose <name> [--context "..."]
  // loads a purpose-specific prompt + skills for special-purpose runs
  // (e.g. prediction-markets). the discord/watch path never passes --purpose.
  const { purpose: purposeName, context } = parsePurposeArgs(process.argv);
  const runTrigger = resolveRunTrigger({ purpose: purposeName });

  // john: ping discord when a NON-discord-triggered run starts + finishes
  // (scheduled cron + wait-fired --once runs used to be silent there).
  // explicitly-triggered discord runs (DUDE2_NOTIFY=off) stay silent; other
  // dude2 runs name their actual cause via DUDE2_TRIGGER_TEXT.
  if (!message) {
    void notifyRunStart({
      trigger: runTrigger,
      purpose: purposeName,
      context,
    });
  }

  // every run gets the packaged skills (not just purpose runs): without
  // this, main-agent runs (discord one-offs, scheduled cycles) had no web
  // tools at all — research questions silently fell back to model knowledge
  // (see 2026-10-27 colibri/solar sessions: "no web access this run").
  const defaultSkillPaths = resolveDefaultSkillPaths(/** @type {string} */ (process.env.PI_SKILLS));

  /** @type {import('./types.js').Purpose|null} */
  let purpose = null;
  if (purposeName) {
    purpose = await loadPurpose(purposeName, undefined, context ?? undefined);
    // skill paths may be bare names resolved against the packaged skills dir
    const skillsDir = process.env.PI_SKILLS;
    if (skillsDir && purpose) {
      purpose.skillPaths = (purpose.skillPaths ?? []).map(/**
       */
      (p) =>
        p.startsWith("/") ? p : `${skillsDir.replace(/\/$/, "")}/${p}`,
      );
    }
    log(
      `runCycle: loaded purpose "${purposeName}" (${purpose?.skillPaths?.length ?? 0} extra skills)${context ? " with trigger context" : ""}`,
    );
  }

  const trigger = triggerFromEnv(process.env);
  const prompt = buildAgentPrompt({ paths, trigger, purpose, context, message });

  let lastAssistantMessage = "";

  log("runCycle: creating model runtime...");
  const runtime = await ModelRuntime.create({
    allowModelNetwork: true,
    modelRefreshTimeoutMs: 15_000,
  });

  log("runCycle: model runtime created");

  // Use the configured primary model; if the previous run exhausted a
  // quota/credit limit and a fallback is configured, switch to it.
  let modelProvider = MODEL_PROVIDER;
  let modelCode = MODEL_CODE;
  if (
    lastRunHitQuotaLimit &&
    USE_FALLBACK_ON_QUOTA_ERROR &&
    FALLBACK_MODEL_CODE
  ) {
    log(
      `runCycle: primary model ${MODEL_PROVIDER}/${MODEL_CODE} hit quota limit last run, using fallback ${FALLBACK_MODEL_PROVIDER}/${FALLBACK_MODEL_CODE}`,
    );
    modelProvider = FALLBACK_MODEL_PROVIDER;
    modelCode = FALLBACK_MODEL_CODE;
  }
  log(`runCycle: requesting model ${modelProvider}/${modelCode}`);
  const model = runtime.getModel(modelProvider, modelCode);
  if (!model) {
    throw new Error(
      `Model ${modelProvider}/${modelCode} is not configured in pi's model catalog`,
    );
  }
  log(`runCycle: model resolved: ${model.id} (${model.provider})`);

  /** @type {string[]} */
  const additionalExtensionPaths = ADDITIONAL_EXTENSION_PATHS.filter(/**
   */
  (p) => p !== null);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: paths.configDir,
    appendSystemPromptOverride: /**
     */
    (base) => [...base, prompt],
    // load npm-packaged pi extensions (gemini batch provider, etc.)
    additionalExtensionPaths,
    // skills pulled into the session: packaged defaults for every run,
    // plus purpose-specific extras on top
    ...(defaultSkillPaths.length || (purpose?.skillPaths?.length ?? 0)
      ? {
          additionalSkillPaths: [
            ...defaultSkillPaths,
            ...(purpose?.skillPaths ?? []),
          ],
        }
      : {}),
  });

  // load the loader's resources (extensions, skills) before the session
  // is built from them. pi's sdk only reload()s when it constructs its own
  // loader — with a loader passed in, getExtensions() would otherwise
  // return an empty result forever and no extension tools would register.
  // live incident 2026-11-13: dude2 runs exited 0 but replies never reached
  // discord because discord_send (dude2 api-extension) never registered.
  await resourceLoader.reload();
  log(
    `runCycle: resources loaded (${resourceLoader.getExtensions().extensions.length} extensions, ` +
      `${resourceLoader.getExtensions().errors.length} errors)`,
  );

  // Use default tools for custom cwd
  log("runCycle: creating agent session...");
  let sessionManager;
  if (sessionFileToResume) {
    sessionManager = SessionManager.open(
      sessionFileToResume,
      paths.piSessionDir,
    );
    log(`runCycle: opened existing session ${sessionFileToResume}`);
    // resumed sessions already have a header on disk: record the current
    // revision as an extra entry instead of trying to mutate the header.
    const version = stampSessionVersion(sessionManager, { mode: "resume", log });
    if (version) log(`runCycle: stamped resumed session with dudeVersion=${version}`);
  } else {
    sessionManager = SessionManager.create(
      cwd,
      paths.piSessionDir,
      sessionCreateOptions(process.env),
    );
    // new sessions carry the running dude revision in the header, so the
    // reviewer can split runs before/after a code change.
    const version = stampSessionVersion(sessionManager, { mode: "create", log });
    if (version) log(`runCycle: stamped new session with dudeVersion=${version}`);
    log(`runCycle: created new session in ${paths.piSessionDir}`);
  }
  const { session } = await createAgentSession({
    cwd,
    resourceLoader,
    sessionManager,
    model,
    thinkingLevel: "low",
  });
  activeSession = session;
  activePurpose = purposeName;
  persistSystemPrompt({ session, sessionManager, log });
  // re-arm the runtime cap now that the session exists, so the soft cap
  // can abort it (the pre-session cap could only hard-kill).
  if (stopRuntimeCap) stopRuntimeCap();
  stopRuntimeCap = startRuntimeCap({
    ms: runtimeCapMsForRun(),
    log,
    session,
    releaseFn: () => releaseLock(),
  });
  log(
    `runCycle: agent session created (sessionFile=${session.sessionFile ?? "<none>"}, model=${MODEL_PROVIDER}/${MODEL_CODE})`,
  );
  // llm-stall watchdog: if the backend silently hangs a request (no
  // streaming chunks, no settle, no error — incident 2026-10-29), abort
  // it after the stall threshold so the run can be nudged to continue
  // instead of sitting frozen until the runtime cap hard-kills it.
  if (stopStallWatchdog) {
    try { stopStallWatchdog(); } catch { /* nothing */ }
    stopStallWatchdog = null;
  }
  // stall diagnostics: the 2026-11-09 incident's root cause stayed open
  // because the decisive facts (were events still arriving? was the node
  // event loop blocked?) died with the crashed process. record them
  // per-run so every watchdog diag/fire line answers those questions
  // from the persistent log alone.
  /** @type {Record<string, number>} */
  const eventCounts = {};
  /** @type {string|null} */
  let lastEventAt = null;
  const loopDelay = monitorEventLoopDelay({ resolution: 200 });
  loopDelay.enable();
  if (stopLoopMonitor) {
    try { stopLoopMonitor(); } catch { /* nothing */ }
  }
  stopLoopMonitor = () => loopDelay.disable();
  const stallDiagnostics = () => {
    const lagMs = Math.round(loopDelay.max / 1e6);
    return (
      `events=${JSON.stringify(eventCounts)} ` +
      `lastEventAt=${lastEventAt ?? "none"} ` +
      `loopLagMax=${lagMs}ms`
    );
  };
  const watchdog = createStallWatchdog({
    stallMs: stallWatchdogMs(),
    diagMs: stallDiagMs(),
    log,
    getDiagnostics: stallDiagnostics,
    onStall: /**
     */
    (diag) => {
      if (!isRunning) return; // run already ending; abort race
      stallAbortPending = true;
      stallRetries += 1;
      lastStallDiag = diag;
      log(
        `llm stall watchdog: aborting stalled session (nudge ${stallRetries}/${maxStallRetries()} will follow) ` +
          `diag=${JSON.stringify(diag)}`,
      );
      try {
        session.abort().catch(/**
         */
        (e) => {
          log(`stall abort failed: ${errText(e)}`);
        });
      } catch (e) {
        log(`stall abort threw: ${errText(e)}`);
      }
    },
  });
  stopStallWatchdog = () => watchdog.stop();

  // -----------------------------------------------------------------
  // tool-loop breaker.
  // glm-5.3-flash has been observed repeating the exact same tool call
  // hundreds of times in a row (session 01a059cf, 2026-08-31: 813x
  // `node test_gd.js 2>&1`, ~1hr wasted). steer a break-the-loop nudge
  // on first detection; abort the session if it keeps looping.
  // -----------------------------------------------------------------
  const loopDetector = createToolLoopDetector();
  let loopSteerIssued = false; // break-the-loop message injected
  let loopAborted = false; // session aborted due to persistent loop
  /** @type {string|null} */
  let loopSignature = null;
  let loopRepeats = 0;

  // https://github.com/earendil-works/pi/blob/74786a748f5314cc2127ebbcfa2d732e9b8433f5/packages/coding-agent/src/core/agent-session.ts#L143
  session.subscribe(/**
   */
  async (/** @type {AgentSessionEvent} */ event) => {
    // per-run event census for stall diagnostics (see stallDiagnostics)
    eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;
    lastEventAt = new Date().toISOString();
    // every agent event is watchdog activity EXCEPT provider auto-retry
    // events: a retry with exponential backoff is NOT progress (incident
    // 2026-11-06, session 01a1b2d2: a flapping llm connection retried for
    // ~25min; every auto_retry_start fed the watchdog and reset the idle
    // clock, so the stall guard never fired and the run died with the
    // session mid-task). log retries loudly instead so post-mortems have
    // data — this run produced zero diagnostics between 15:56 and exit.
    try {
      if (isStallProgressEvent(event.type)) {
        watchdog.feed(event.type);
      } else if (event.type === "auto_retry_start") {
        log(
          `provider auto-retry attempt ${event.attempt}/${event.maxAttempts} ` +
            `in ${Math.round((event.delayMs || 0) / 1000)}s: ${(event.errorMessage || "unknown").slice(0, 200)} ` +
            `(not feeding stall watchdog — backoff counts as idle)`,
        );
      } else if (event.type === "auto_retry_end") {
        log(
          `provider auto-retry ended attempt ${event.attempt}: ${event.success ? "success" : `failed: ${(event.finalError || "unknown").slice(0, 200)}`}`,
        );
      }
    } catch {
      /* watchdog must never break the event pipeline */
    }
    switch (event.type) {
      case "message_update":
        break;
      case "tool_execution_start": {
        if (loopAborted) break;
        try {
          const { isLoop, repeats, signature } = loopDetector.observe(
            event.toolName,
            event.args,
          );
          if (!isLoop) break;
          loopSignature = signature;
          loopRepeats = repeats;
          if (!loopSteerIssued) {
            loopSteerIssued = true;
            log(
              `tool loop detected: ${signature} x${repeats}; steering break-the-loop nudge`,
            );
            session.steer(loopBreakPrompt(signature, repeats)).catch(/**
             */
            (e) => {
              log(`loop-break steer failed: ${errText(e)}`);
            });
          } else if (repeats >= LOOP_THRESHOLD + LOOP_BREAK_GRACE) {
            loopAborted = true;
            // prevent the empty-response nudge from re-prompting the
            // aborted session (it would likely re-enter the same loop)
            emptyResponseRetries = MAX_EMPTY_RESPONSE_RETRIES;
            log(
              `tool loop persists after nudge (${signature} x${repeats}); aborting session`,
            );
            session.abort().catch(/**
             */
            (e) => {
              log(`loop-breaker abort failed: ${errText(e)}`);
            });
          }
        } catch (e) {
          log(`loop detector error: ${errText(e)}`);
        }
        break;
      }
      case "agent_settled": {
        lastAssistantMessage = session.getLastAssistantText() ?? "";
        const err = session.modelRuntime.getError();

        // loop breaker terminated the run; report and bail out before the
        // empty-response nudge logic can re-prompt the dead session.
        if (loopAborted) {
          isRunning = false;
          releaseLockAndStopCap();
          currentRunningTask = null;
          stopTyping?.();
          log("pi finished: terminated by loop breaker.");
          if (message) {
            const reply = await message.reply(
              `${loopAbortSummary(loopSignature ?? "(unknown)", loopRepeats || LOOP_THRESHOLD)}\nsession file: ${session.sessionFile ?? "<none>"}`,
            );
            if (session.sessionFile) {
              const map = loadDiscordSessionMap();
              map[reply.id] = {
                sessionFile: session.sessionFile ?? undefined,
                timestamp: new Date().toISOString(),
              };
              saveDiscordSessionMap(cleanupOldDiscordSessionEntries(map));
            }
          } else {
            void notifyRunFinish({
              outcome: "loop-abort",
              trigger: runTrigger,
              summary: loopAbortSummary(
                loopSignature ?? "(unknown)",
                loopRepeats || LOOP_THRESHOLD,
              ),
              sessionFile: session.sessionFile ?? undefined,
            });
          }
          break;
        }

        // llm-stall recovery: the watchdog aborted a silently-hung llm
        // request (no data, no error for the full stall threshold). if we
        // have retries left, re-prompt the session to continue instead of
        // ending the run mid-task (incident 2026-10-29, session 01a1888d).
        if (
          stallAbortPending &&
          stallRetries <= maxStallRetries()
        ) {
          stallAbortPending = false;
          watchdog.reset();
          log(
            `stall recovery: re-prompting session to continue (stall nudge ${stallRetries}/${maxStallRetries()})`,
          );
          session.prompt(stallNudgePrompt(stallRetries, lastStallDiag || {})).catch(/**
           */
          (e) => {
            log(`stall nudge prompt failed: ${errText(e)}`);
            isRunning = false;
            releaseLockAndStopCap();
            stopTyping?.();
          });
          break;
        }

        // the primary model occasionally returns a completely empty
        // response; pi settles and the run just dies (sometimes mid-task,
        // right after a tool result). nudge the still-open session to
        // continue instead of ending the run.
        if (
          shouldNudge({
            lastAssistantText: lastAssistantMessage,
            error: err,
            attemptsSoFar: emptyResponseRetries,
          })
        ) {
          emptyResponseRetries += 1;
          log(
            `empty model response (settled with no output); nudging session to continue (${emptyResponseRetries}/${MAX_EMPTY_RESPONSE_RETRIES})`,
          );
          session.prompt(nudgePrompt(emptyResponseRetries)).catch(/**
           */
          (e) => {
            log(`nudge prompt failed: ${errText(e)}`);
            isRunning = false;
            releaseLockAndStopCap();
            stopTyping?.();
          });
          break;
        }

        isRunning = false;
        releaseLockAndStopCap();
        currentRunningTask = null;
        // Check if this was a quota pause
        log("pi finished successfully.");

        stopTyping?.();
        if (message) {
          if (lastRunHitQuotaLimit) {
            // auto_retry_end already replied with the failure details.
            log("run ended due to quota limit; failure already surfaced");
          } else if (!lastAssistantMessage && !err) {
            const reply = await message.reply(
              "pi exited without output or error?",
            );
            if (session.sessionFile) {
              const map = loadDiscordSessionMap();
              map[reply.id] = {
                sessionFile: session.sessionFile ?? undefined,
                timestamp: new Date().toISOString(),
              };
              saveDiscordSessionMap(cleanupOldDiscordSessionEntries(map));
            }
          } else {
            const finalResponse =
              (lastAssistantMessage ? lastAssistantMessage : "") +
              "\n" +
              (err ? err : "");
            const cleanedOutput = stripAnsi(finalResponse.trim());
            const truncatedOutput =
              cleanedOutput.length > 1900
                ? "..." + cleanedOutput.slice(-1900)
                : cleanedOutput;
            const reply = await message.reply(
              truncatedOutput ||
                "pi exited with either some output or some error but we failed to surface it.",
            );
            if (session.sessionFile) {
              const map = loadDiscordSessionMap();
              map[reply.id] = {
                sessionFile: session.sessionFile ?? undefined,
                timestamp: new Date().toISOString(),
              };
              saveDiscordSessionMap(cleanupOldDiscordSessionEntries(map));
              log(
                `saved session mapping: reply ${reply.id} -> ${session.sessionFile}`,
              );
            }
          }
        } else {
          // non-discord run: ping discord with the run outcome (summary
          // stays short — finishedMessage truncates). the session-file
          // mapping lets john reply-to the ping to continue the session.
          void notifyRunFinish({
            outcome: lastRunHitQuotaLimit ? "failed" : "ok",
            trigger: runTrigger,
            summary: lastAssistantMessage || undefined,
            err: err || undefined,
            sessionFile: session.sessionFile ?? undefined,
          });
        }
        break;
      }
      case "auto_retry_end": {
        // pi emits auto_retry_end with success:true when a provider retry
        // RECOVERED — the retried response streams normally and the agent
        // loop continues on its own. treating that as a terminal failure
        // ended the run mid-task and crashed on truncateLine(undefined)
        // inside the discord reply (incident 2026-11-09, session 01a1c288:
        // "pi failed: undefined" → TypeError → crash-guard exit 1).
        if (!isAutoRetryFailure(event)) break;
        stopTyping?.();
        isRunning = false;
        releaseLockAndStopCap();
        emptyResponseRetries = MAX_EMPTY_RESPONSE_RETRIES;
        currentRunningTask = null;
        pausedTaskInfo = null;
        const finalError = retryErrorText(event.finalError);
        log(`pi failed: ${finalError}`);
        if (/402|credit|quota|insufficient/i.test(finalError)) {
          lastRunHitQuotaLimit = true;
          log("quota/credit limit detected.");
        }
        if (message) {
          const reply = await message.reply(
            `pi has failed: ${truncateLine(finalError, 1999).text}`,
          );
          if (session.sessionFile) {
            const map = loadDiscordSessionMap();
            map[reply.id] = {
              sessionFile: session.sessionFile ?? undefined,
              timestamp: new Date().toISOString(),
            };
            saveDiscordSessionMap(cleanupOldDiscordSessionEntries(map));
            log(
              `saved session mapping: reply ${reply.id} -> ${session.sessionFile}`,
            );
          }
        } else {
          void notifyRunFinish({
            outcome: "failed",
            trigger: runTrigger,
            err: finalError,
            sessionFile: session.sessionFile ?? undefined,
          });
        }
        break;
      }
    }
  });

  // Actually kick off the agent run - without this the session sits idle.
  const promptToSend = resumeInfo
    ? buildResumePrompt(resumeInfo)
    : sessionFileToResume && message
      ? `current date: ${new Date().toLocaleString("en-US")}\n\nuser ${message.author?.tag || ""} sent a follow-up via discord:\n${message.content}`
      : prompt;
  log("runCycle: sending prompt to agent...");
  session.prompt(promptToSend).catch(/**
   */
  async (e) => {
    stopTyping?.();
    isRunning = false;
    releaseLockAndStopCap();
    log(`runCycle: prompt failed: ${errText(e)}`);
    if (message) {
      const reply = await message.reply(
        `agent failed to start: ${errText(e)}`,
      );
      if (session.sessionFile) {
        const map = loadDiscordSessionMap();
        map[reply.id] = {
          sessionFile: session.sessionFile ?? undefined,
          timestamp: new Date().toISOString(),
        };
        saveDiscordSessionMap(cleanupOldDiscordSessionEntries(map));
        log(
          `saved session mapping: reply ${reply.id} -> ${session.sessionFile}`,
        );
      }
    } else {
      void notifyRunFinish({
        outcome: "failed",
        trigger: runTrigger,
        err: e?.message || e,
        sessionFile: session?.sessionFile,
      });
    }
  });
}

const isOneShot =
  process.argv.includes("--once") ||
  process.argv.includes("--cron") ||
  process.argv.includes("--run");

if (isOneShot) {
  log("Starting one-off scheduled agent cycle...");
  runCycle().catch(/**
   */
  (e) => {
    releaseLockAndStopCap();
    log(`runCycle: failed: ${errText(e)}`);
    // one-shot runs are non-discord-triggered: john asked for a discord
    // ping on start + finish, so a setup throw (before the session exists
    // and the session-event finish pings can fire) must surface here too.
    void notifyRunFinish({
      outcome: "failed",
      trigger: resolveRunTrigger({ purpose: parsePurposeArgs(process.argv).purpose }),
      err: e?.message || e,
    });
  });
} else if (process.env.DISCORD_TOKEN) {
  client.login(process.env.DISCORD_TOKEN);
} else {
  log(
    "No DISCORD_TOKEN provided and --once not specified. Running single cycle...",
  );
  runCycle().catch(/**
   */
  (e) => {
    releaseLockAndStopCap();
    log(`runCycle: failed: ${errText(e)}`);
  });
}
