#!/usr/bin/env node
/**
 * dude2 dispatcher — the one long-running spine of dude v2.
 *
 * owns:
 *   - the generic input queue (sqlite): discord messages, wait-runner
 *     one-shots, file drops, api calls — all normalized to queue entries
 *   - the agent registry: spawns `dude2-run` child processes per entry,
 *     tracks them, publishes agents-state.json (presence + orchestrator)
 *   - discord presence cycling (whimsical status from the registry)
 *   - concurrency cap (default 3 concurrent runs)
 *
 * discord replies to the bot in a run's thread re-prompt that same
 * session via the runId mapping in the queue (us2.1: context lines
 * carry "run: <runId>").
 *
 * injectable seams for the e2e harness:
 *   - gateway factory (createGateway) — the real discord.js client or a
 *     recording stub
 *   - spawnRun — the child process spawner or a stub
 *
 * usage: dude2-dispatch [--once]   (--once: drain the queue then exit;
 *                                   default: run the poll loop forever)
 */

import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { loadConfig, assertIsolation } from "./config.js";
import {
  openQueue,
  enqueue,
  claimNext,
  complete,
  requeue,
  dedupeKeyFor,
  latestRunForChannel,
  attachRun,
  attachChannel,
  findResumeForSession,
  refreshResumeEntry,
  failOrphanedRunning,
} from "./queue.js";
import {
  registerRun,
  markExited,
  canSpawn,
  pruneFinished,
  reconcileStaleRuns,
  newRunId,
  setRunPid,
  setRunNote,
  listRunning,
} from "./registry.js";
import {
  readBreadcrumbs,
  clearBreadcrumbEntry,
  buildResumePrompt,
  RESUME_ONESHOT_NAME,
} from "../interrupted.js";
import { buildRunInvocation } from "./run-executor.js";
import { sessionIdFromPath } from "./reviewer/parse.js";
import { startPresenceCycler } from "./presence.js";
import { pollWatchFiles } from "./file-watcher.js";
import { runWaitFunctions } from "./wait-runner.js";
import { LOCK_SKIPPED_EXIT_CODE } from "../agent-lock.js";
import { reserveWorkspace, releaseWorkspace, reapWorkspaces } from "./workspaces.js";
import { fileCutIn } from "./cut-in-extension.js";
import { newestSessionFile } from "./desktop/quick.js";
import {
  openLogIndex,
  appendEntry,
  recordRunStart,
  recordRunEnd,
  recordSessionRef,
} from "./logging.js";

/**
 * @typedef {import('node:child_process').ChildProcess & {finished?: boolean}} SpawnedChild
 * @typedef {{sendReply: (args: {channelId:string, text:string, runId?:string}) => unknown}} Gateway
 */

const cfg = loadConfig();

/** single log line with a source tag, to file + stdout (sourced logging,
 * phase-1 form; full jsonl/logging system is phase 4)
 * @param {import('../types.js').DudeConfig} cfg2
 * @param {string} source
 * @param {string} msg
 */
export function logLine(cfg2, source, msg) {
  const line = `[${new Date().toISOString()}] [${source}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(cfg2.logDir, { recursive: true });
    fs.appendFileSync(path.join(cfg2.logDir, "dispatcher.log"), line + "\n");
  } catch {
    /* best-effort */
  }
}

/**
 * @param {string} source
 * @param {string} message
 */
const log = (source, message) => logLine(cfg, source, message);

/**
 * recovery after an unclean dispatcher shutdown (deploy SIGTERM'ing the
 * cgroup mid-run). two problems this fixes:
 *
 * 1. STALE PRESENCE — agents-state.json entries left "running" by dead
 *    runs never get reaped by the new dispatcher process, so the discord
 *    presence stays stuck on "herding N agents (run-xxx)" forever. we
 *    reconcile every running entry: live pids are adopted (left alone),
 *    everything else is marked failed with an interrupted note.
 *
 * 2. LOST RESUME — the v1 agent's SIGTERM handler writes a breadcrumb
 *    (~/.config/dude2/interrupted.json) plus a wait-functions.d one-shot
 *    for --resume-interrupted. dude2 now has a wait loop, but the
 *    dispatcher still owns interrupted-run recovery (and can preserve the
 *    thread), so we consume the breadcrumb ourselves: enqueue a resume
 *    prompt (with the --resume-interrupted flag, so the run reopens the
 *    interrupted session) and retire the now-redundant v1 one-shot file.
 *
 * idempotent: safe to call at every startup; also exported for tests.
*/
export function recoverInterrupted({ config, db, log }) {
  // 1. presence: reconcile stale "running" registry entries (only at
  // startup — a live dispatcher tracks its own children in reapFinished)
  const reconciled = reconcileStaleRuns(config.agentsStateFile);
  if (reconciled > 0) log("dispatcher", `interrupted-run recovery: reconciled ${reconciled} stale running entr${reconciled === 1 ? "y" : "ies"} in agents-state`);

  // 2. orphaned queue rows: a cgroup SIGTERM can leave `running` rows for
  // runs the new dispatcher did not spawn. fail them now so they stop
  // blocking visibility (and so a fresh resume is not deduped against a
  // dead row). rows for adopted live pids stay running.
  try {
    const liveRunIds = listRunning(config.agentsStateFile).map(/**
     */
    (r) => r.runId);
    const orphaned = failOrphanedRunning(db, liveRunIds, { excludeTriggers: ["resume after interrupted run"] });
    if (orphaned > 0) log("dispatcher", `interrupted-run recovery: failed ${orphaned} orphaned running queue row${orphaned === 1 ? "" : "s"}`);
  } catch (e) {
    log("dispatcher", `interrupted-run recovery: orphan queue cleanup failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
  }

  // 3. resume: consume every per-run breadcrumb and enqueue a resume for
  // each. two agents killed in the same millisecond used to overwrite one
  // shared interrupted.json; per-run files keep both recoverable.
  const bcs = readBreadcrumbs({ configDir: config.configDir });
  for (const bc of bcs) {
    try {
      const args = ["--resume-interrupted"];
      if (bc.sessionFile) args.push("--resume-session", bc.sessionFile);
      if (bc.ts) args.push("--resume-ts", bc.ts);
      const context = buildResumePrompt(bc);

      // A deploy can restart the service twice a few seconds apart. the
      // first restart recovers the original run, starts a resume, and the
      // second restart kills that resume too (writing another breadcrumb for
      // the SAME session). reusing the in-flight resume entry avoids a
      // duplicate queue entry, duplicate SIGTERM recovery, and a fresh
      // discord thread; the entry keeps the thread it already owns.
      const existing = findResumeForSession(db, bc.sessionFile);
      if (existing) {
        const stillRunning = existing.status === "running" &&
          listRunning(config.agentsStateFile).some(/**
           */
          (r) => r.runId === existing.runId);
        if (stillRunning) {
          log("dispatcher", `interrupted-run recovery: resume #${existing.id} already running for ${bc.sessionFile}; not enqueuing another`);
        } else {
          refreshResumeEntry(db, existing.id, {
            context,
            args,
            channelId: bc.channelId || null,
            runId: bc.runId || null,
          });
          log("dispatcher", `interrupted-run recovery: reusing resume #${existing.id} for session killed ${bc.ts}`);
        }
      } else {
        enqueue(db, {
          source: "file-drop",
          type: "prompt",
          context,
          args,
          channelId: bc.channelId || null,
          // resume the same run, not a fresh id: the session dir, thread and
          // reviewer lineage should all keep pointing at the interrupted run.
          ...(bc.runId ? { runId: bc.runId } : {}),
          trigger: "resume after interrupted run",
          // per-session key: a new interruption must not be deduped against
          // an older pending resume for a different session.
          dedupeKey: `resume-interrupted:${bc.sessionFile || bc.ts}`,
        });
        log("dispatcher", `interrupted-run recovery: enqueued resume of session killed ${bc.ts}`);
      }
      clearBreadcrumbEntry(config.configDir, bc);
    } catch (e) {
      log("dispatcher", `interrupted-run recovery: resume enqueue failed for ${bc.sessionFile || bc.ts} (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 4. cleanup orphaned resume rows that had no breadcrumb to revive them.
  try {
    const liveRunIds = listRunning(config.agentsStateFile).map(/**
     */
    (r) => r.runId);
    const leftover = failOrphanedRunning(db, liveRunIds);
    if (leftover > 0) log("dispatcher", `interrupted-run recovery: failed ${leftover} orphaned running queue row${leftover === 1 ? "" : "s"}`);
  } catch { /* best-effort */ }

  // 5. cleanup: the dispatcher already enqueued the resume, so the v1-style
  // resume one-shot is redundant; retire it if present
  try {
    const oneshot = path.join(config.configDir, "wait-functions.d", `${RESUME_ONESHOT_NAME}.js`);
    if (fs.existsSync(oneshot)) {
      fs.unlinkSync(oneshot);
      log("dispatcher", "interrupted-run recovery: retired redundant v1 resume one-shot from wait-functions.d");
    }
  } catch { /* best-effort */ }
}

/**
 * ingest a raw discord message object into the queue. exported for the
 * gateway + e2e. discord replies in a run's thread map back to that
 * runId (us2.1); everything else is a fresh prompt.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{channelId:string, content:string, messageId:string, author?:string|null, threadToRun?:Record<string,string>, threadContent?:string|null}} input
 */
export function ingestDiscordMessage(db, {
  channelId,
  content,
  messageId,
  author = null,
  threadToRun = {},
  threadContent = null,
  sessionFile = null,
}) {
  const existingRun = threadToRun[channelId] ?? null;
  const context = [];
  if (existingRun) context.push(`run: ${existingRun}`);
  if (content) context.push(content);
  // a reply in an active thread should carry the conversation that led to
  // it, not just the latest line. the gateway fetches this before the new
  // message, so the current content is not duplicated.
  if (threadContent) {
    context.push(
      "",
      "## discord thread content (oldest first)",
      "<discord_history>",
      threadContent,
      "</discord_history>",
    );
  }
  const entry = {
    source: "discord",
    type: existingRun ? "callback" : "prompt",
    context: context.join("\n") || null,
    runId: existingRun,
    channelId,
    author,
    // a follow-up in a finished run's thread continues that run's latest
    // pi session instead of starting clean (2026-12-21 continuity bug).
    ...(existingRun && sessionFile
      ? { args: ["--resume-session", sessionFile] }
      : {}),
    dedupeKey: dedupeKeyFor("discord", messageId),
  };
  return enqueue(db, entry);
}

/**
 * route an inbound discord message. a reply in an ACTIVE run's thread is a
 * cut-in (delivered at the next llm boundary by the run's extension), never
 * a queued callback — that would race the live session. a finished/dead run
 * falls back to today's resume-in-thread behavior.
 *
 * exported for the real gateway; pure db/fs + registry so it is testable.
*/
export function routeDiscordMessage({ config, db, msg }) {
  const existingRun = msg.channelId ? latestRunForChannel(db, msg.channelId) : null;
  const live = existingRun
    ? listRunning(config.agentsStateFile).some(/**
     */
    (r) => r.runId === existingRun)
    : false;

  const command = /^\s*(?:dude[ ,:]+)?(stop|abort|cancel)\s*$/i.exec(msg.content ?? "");
  if (live && (msg.content || command)) {
    const file = fileCutIn(config.configDir, {
      runId: existingRun,
      kind: command ? "stop" : "message",
      text: command ? null : msg.content,
      opId: msg.messageId ?? null,
      author: msg.author ?? null,
    });
    log("dispatcher", `cut-in queued for live run ${existingRun} (${command ? "stop" : "message"}: ${file})`);
    return { cutIn: true, runId: existingRun, file };
  }

  const sessionFile = existingRun && config.sessionDir
    ? newestSessionFile(config.sessionDir, existingRun)
    : null;
  return {
    cutIn: false,
    ...ingestDiscordMessage(db, {
      ...msg,
      threadToRun: existingRun ? { [msg.channelId]: existingRun } : {},
      sessionFile,
    }),
  };
}

/**
 * ingest a file drop (v1 pending-stage.json pattern): {"project": "...",
 * "stage": "..."} or a freeform {context, purpose} object. the file is
 * consumed (deleted) after ingest.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} filePath
 */
export function ingestFileDrop(db, filePath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (e) {
    log("dispatcher", `file drop ${filePath} unreadable: ${e instanceof Error ? e.message : e}`);
    return null;
  }
  const entry = {
    source: "file-drop",
    type: raw.purpose ? "purpose" : "prompt",
    channelId: raw.channelId ?? null,
    author: raw.author ?? null,
    trigger: raw.trigger ?? "called by another agent",
    parentRunId: raw.parentRunId ?? null,
    context: raw.purpose && !/^purpose:\s*\S+/m.test(raw.context ?? "")
      ? `purpose: ${raw.purpose}\n${raw.context ?? ""}`
      : (raw.context ?? JSON.stringify(raw)),
  };
  const res = enqueue(db, entry);
  try {
    fs.unlinkSync(filePath);
  } catch {
    /* already gone */
  }
  log("dispatcher", `file drop ingested: ${filePath} -> queue #${res.id}`);
  return res;
}

/**
 * which self-contained discord thread an engineering run belongs to.
 * engineering pipeline runs (purpose eng-orchestrator) get one thread per
 * project; supervisor runs without a project share the "engineering" thread.
 * non-engineering entries return null (they keep the old behavior).
*/
export function engineeringThreadKey(entry) {
  if (!entry) return null;
  const context = entry.context || "";
  const isEng = entry.type === "purpose" && /^purpose:\s*eng-orchestrator\b/m.test(context);
  if (!isEng) return null;
  const project =
    /^project=([^\s]+)/m.exec(context)?.[1] ||
    /^project:\s*([^\s]+)/m.exec(context)?.[1] ||
    null;
  return project ? `project:${project}` : "engineering";
}

/** read/write the engineering thread registry (key -> discord channel id).  * file
*/
export function readEngineeringThreads(file, fsMod = fs) {
  try {
    const parsed = JSON.parse(fsMod.readFileSync(file, "utf8"));
    return parsed?.threads ?? {};
  } catch {
    return {};
  }
}

/**
 */
export function writeEngineeringThreads(file, threads, fsMod = fs) {
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fsMod.writeFileSync(tmp, JSON.stringify({ threads }, null, 2));
  fsMod.renameSync(tmp, file);
}

/**
 * the seed (name + first message) for a one-run session thread. the initial
 * message is what discord hangs the thread off, so keep it short and useful —
 * it names the trigger, not the whole context (which can be a 100KB checklist).
*/
export function sessionThreadSeed(entry = {}) {
  const purpose = entry.context?.match(/^purpose:\s*(\S+)/m)?.[1] ?? null;
  const label = (entry.trigger?.trim() || (purpose ? `purpose ${purpose}` : null) || entry.source || "agent session")
    .replace(/\s+/g, " ")
    .trim();
  const name = `dude: ${label}`.slice(0, 100);
  const lines = [
    `### dude session: **${label}**`,
    `source: \`${entry.source || "unknown"}\`${entry.type ? ` · type: \`${entry.type}\`` : ""}`,
    "this thread collects this run and any agent sessions it spawns. reply here to continue the session.",
  ];
  const snippet = String(entry.context ?? "").trim().split("\n")[0].trim();
  if (snippet) lines.push("", `> ${snippet.slice(0, 300)}`);
  return { name, initialMessage: lines.join("\n") };
}

/**
 * make sure an engineering entry has a thread channelId before spawn. creates
 * (and seeds) the thread on first use, then reuses it for every later stage.
 * best-effort: a missing gateway/permission must never block the run (it just
 * falls back to the configured notify channel, as before).
*/
export async function prepareEngineeringThread(entry, { config, gateway, fsMod = fs }) {
  const key = engineeringThreadKey(entry);
  if (!key) return entry;
  const file = config.engThreadsFile;
  if (!file) return entry;

  const threads = readEngineeringThreads(file, fsMod);
  if (threads[key]?.channelId) return { ...entry, channelId: threads[key].channelId };

  const parentChannelId = config.notifyChannelId || entry.channelId || null;
  if (!parentChannelId || !gateway?.createThread) return entry;

  const label = key.startsWith("project:") ? key.slice("project:".length) : "engineering";
  const name = `dude eng: ${label}`;
  const initialMessage = key.startsWith("project:")
    ? `### dude engineering: **${label}**\nthis thread collects every run in the \`${label}\` engineering pipeline (gather -> testing-design -> implement -> test).`
    : `### dude engineering\nthis thread collects engineering supervisor runs and their dispatches.`;

  try {
    const created = await gateway.createThread({ parentChannelId, name, initialMessage });
    if (!created?.channelId) return entry;
    threads[key] = {
      channelId: created.channelId,
      parentChannelId,
      name,
      createdAt: new Date().toISOString(),
    };
    writeEngineeringThreads(file, threads, fsMod);
    return { ...entry, channelId: created.channelId };
  } catch {
    return entry;
  }
}

/**
 * give every non-engineering run without a channel its own self-contained
 * discord thread. discord prompts already arrive in a thread; child runs and
 * file-watch/schedule runs inherit or create one. engineering keeps its
 * stable per-project threads (one pipeline = one thread across stages).
 * best-effort: thread creation failure falls back to the notify channel.
*/
export async function prepareSessionThread(entry, { config, gateway, fsMod = fs }) {
  if (engineeringThreadKey(entry)) {
    return prepareEngineeringThread(entry, { config, gateway, fsMod });
  }
  if (entry.channelId) return entry;
  const parentChannelId = config.notifyChannelId || null;
  if (!parentChannelId || !gateway?.createThread) return entry;
  const seed = sessionThreadSeed(entry);
  try {
    const created = await gateway.createThread({ parentChannelId, ...seed });
    if (!created?.channelId) return entry;
    return { ...entry, channelId: created.channelId };
  } catch {
    return entry;
  }
}

/**
 * the dispatcher core. wires queue -> registry -> spawn, with injectable
 * gateway + spawner so e2e runs it against mocks.
 * @param {{
 *   config?: ReturnType<typeof import("./config.js").loadConfig>,
 *   db?,
 *   spawnRunImpl?: Function,
 *   gateway?,
 *   logDb?,
 * }} [opts]
 */
export function createDispatcher({
  config = cfg,
  db,
  spawnRunImpl,
  gateway = null, // { sendReply({channelId, text}) } when discord is wired
  logDb = null, // unified logging sqlite (phase 4); auto-opened when null
} = {}) {
  const spawnImpl = spawnRunImpl ?? spawnRun;
  /** @type {Record<string, string>} */
  const threadToRun = {}; // channelId -> runId (us2.1 mapping)
  /** @type {Record<string,{runId:string, child:SpawnedChild}>} */
  /** @type {Record<string, {runId:string, child}>} */
  const runsByQueue = {}; // queueId -> {runId, child}
  /** @type {Record<string,string>} */
  /** @type {Record<string, string>} */
  const channelByRun = {}; // runId -> channelId (reply forwarding)
  /** @type {Record<string, (() => void)|undefined>} */
  const typingByQueue = {}; // queueId -> stop function (whole-run typing)
  const logIndex = logDb ?? openLogIndex(config);

    /**
   */
function spawnEntry(entry) {
    const runId = entry.runId || newRunId();
    if (!canSpawn(config.agentsStateFile, config.maxConcurrentRuns)) {
      log("dispatcher", `concurrency cap (${config.maxConcurrentRuns}) reached; requeueing #${entry.id}`);
      return null;
    }
    // phase 1 parallel play: every run owns a workspace slot from the pool.
    // it is released (free or dirty) when the child exits. a crash is
    // reaped by reapWorkspaces().
    const reserved = reserveWorkspace(db, {
      root: config.workspacesDir || path.join(config.configDir, "workspaces"),
      runId,
    });
    attachRun(db, entry.id, runId);
    registerRun(config.agentsStateFile, {
      runId,
      purpose: entry.type === "purpose" ? (entry.context?.match(/^purpose:\s*(\S+)/m)?.[1] ?? null) : null,
      model: config.model,
    });
    const runChannelId = entry.channelId || config.notifyChannelId || null;
    const inv = buildRunInvocation(config, {
      ...entry,
      runId,
      channelId: runChannelId,
      workspace: reserved.path,
    });
    log("dispatcher", `dispatching queue #${entry.id} as run ${runId} (${inv.args.join(" ")})`);
    recordRunStart(config, logIndex, {
      runId,
      purpose: entry.type === "purpose" ? inv.purpose : null,
      parentRunId: entry.parentRunId ?? null,
      parentSessionId: inv.env.DUDE2_PARENT_SESSION ? sessionIdFromPath(inv.env.DUDE2_PARENT_SESSION) : null,
    });
    const child = spawnImpl(inv, { runId, entry });
    if (child == null) {
      // no process was started, so the slot was never used
      releaseWorkspace(db, { runId, exitCode: 0, note: "spawn failed" });
      return null;
    }
    if (child.pid) setRunPid(config.agentsStateFile, runId, child.pid);
    // capture run stdout/stderr -> per-run jsonl as pi-stdout entries
    captureRunOutput(config, logIndex, runId, child);
    runsByQueue[entry.id] = { runId, child };
    if (runChannelId && gateway?.startTyping) {
      typingByQueue[entry.id] = gateway.startTyping(runChannelId);
    }
    // discord prompt inputs remember their channel so replies re-prompt
    // the same session (us2.1) and outbound replies land in-thread
    if (runChannelId) {
      threadToRun[runChannelId] = runId;
      channelByRun[runId] = runChannelId;
    }
    return { runId, child };
  }

  async function drainOne() {
    const entry = claimNext(db);
    if (!entry) return false;
    // every run gets a self-contained thread: engineering runs reuse one
    // stable thread per project, everything else gets a fresh session thread.
    // this is async (discord thread creation), so the tick/reap loop awaits it.
    const prepared = await prepareSessionThread(entry, { config, gateway });
    if (prepared.channelId && prepared.channelId !== entry.channelId) {
      // remember the thread on the queue row: a reply there re-prompts this
      // session even after a dispatcher restart.
      attachChannel(db, entry.id, prepared.channelId);
    }
    const spawned = spawnEntry(prepared);
    if (!spawned) {
      // cap hit: put it back for the next tick (not lost, just deferred)
      requeue(db, entry.id);
      return false;
    }
    return true;
  }

  function reapFinished() {
    for (const [queueId, { runId, child }] of Object.entries(runsByQueue)) {
      if (!child || child.finished) continue;
      if (child.exitCode !== null || child.signalCode) {
        child.finished = true;
        const exitCode = child.exitCode ?? 1;
        markExited(config.agentsStateFile, runId, exitCode);
        if (exitCode === LOCK_SKIPPED_EXIT_CODE) {
          // the child was skipped because another run held the agent lock
          // (spawn_run races the parent orchestrator's own lock). this is a
          // TEMPORARY condition, not a failure: put the entry back so the
          // next tick retries once the parent has released the lock. cap the
          // retries so a permanently-blocked entry fails loudly instead of
          // spinning forever.
          const retries = requeue(db, Number(queueId), `run ${runId} skipped: agent lock held (exit ${exitCode})`);
          if (retries > config.maxQueueRetries) {
            complete(db, Number(queueId), `run ${runId} exited ${exitCode} after ${retries} retries (agent lock)`);
            log("dispatcher", `run ${runId} still lock-skipped after ${retries} retries; giving up on queue #${queueId}`);
          } else {
            log("dispatcher", `run ${runId} lock-skipped (exit ${exitCode}); requeued #${queueId} (retry ${retries}/${config.maxQueueRetries})`);
          }
        } else {
          complete(db, Number(queueId), `run ${runId} exited ${exitCode}`);
        }
        releaseWorkspace(db, {
          runId,
          exitCode,
          note: exitCode === 0 ? null : `run exited ${exitCode}`,
        });
        recordRunEnd(config, logIndex, { runId, exitCode });
        recordSessionRefFromDir(config, logIndex, runId);
        typingByQueue[queueId]?.();
        delete typingByQueue[queueId];
        delete runsByQueue[queueId];
        log("dispatcher", `run ${runId} finished (exit ${exitCode})`);
      }
    }
    pruneFinished(config.agentsStateFile);
  }

  /**
   * forward run-filed outbound replies to discord. a run (or its api
   * extension, phase 2) drops $DUDE2_CONFIG_DIR/replies/<runId>.json =
   * {runId, text}; the dispatcher — which owns the discord client —
   * sends it into the run's channel/thread and consumes the file.
   */
  function reapReplies() {
    const repliesDir = config.repliesDir ?? path.join(config.configDir, "replies");
    let files = [];
    try {
      files = fs.readdirSync(repliesDir).filter(/**
       */
      (f) => f.endsWith(".json"));
    } catch {
      return;
    }
    for (const f of files) {
      const full = path.join(repliesDir, f);
      try {
        const reply = JSON.parse(fs.readFileSync(full, "utf8"));
        const channelId = reply.channelId || channelByRun[reply.runId];
        if (gateway?.sendReply && channelId && reply.text) {
          gateway.sendReply({ channelId, text: reply.text, runId: reply.runId });
          log("dispatcher", `reply forwarded for run ${reply.runId} -> channel ${channelId}`);
        } else if (!channelId || !reply.text) {
          log("dispatcher", `malformed reply file ${f} (dropped)`);
        } else if (!gateway?.sendReply) {
          log("dispatcher", `reply for run ${reply.runId} held (no gateway)`);
          continue; // keep the file; retry when the gateway is up
        }
        fs.unlinkSync(full);
      } catch (e) {
        log("dispatcher", `reply file ${f} unreadable: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /**
   * reapPresence: fold run-filed presence notes ($DUDE2_CONFIG_DIR/
   * api/presence/<runId>.json from the dude2-api discord_presence tool)
   * into the registry so the presence cycler surfaces them on discord.
   */
  function reapPresence() {
    const dir = config.presenceDir ?? path.join(config.configDir, "api", "presence");
    let files = [];
    try {
      files = fs.readdirSync(dir).filter(/**
       */
      (f) => f.endsWith(".json"));
    } catch {
      return;
    }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        const note = JSON.parse(fs.readFileSync(full, "utf8"));
        if (note.runId && note.text) {
          setRunNote(config.agentsStateFile, note.runId, note.text);
          log("dispatcher", `presence note for ${note.runId}: "${note.text}"`);
        }
        fs.unlinkSync(full);
      } catch (e) {
        log("dispatcher", `presence file ${f} unreadable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** free slots whose run is no longer live (crash/restart recovery). */
  function reapWorkspacePool() {
    const live = new Set(listRunning(config.agentsStateFile).map(/**
     */
    (r) => r.runId));
    const n = reapWorkspaces(db, { isRunAlive: /**
     */
    (runId) => live.has(runId) });
    if (n > 0) log("dispatcher", `workspace pool: quarantined ${n} slot${n === 1 ? "" : "s"} from dead runs`);
    return n;
  }

  return {
    drainOne,
    reapFinished,
    reapReplies,
    reapPresence,
    reapWorkspaces: reapWorkspacePool,
    spawnRun: spawnEntry,
    threadToRun,
    /** @param {{channelId:string, content:string, messageId:string}} msg */
    ingestDiscordMessage: /**
     */
    (msg) => {
      // a reply in a live run's thread is a cut-in (see routeDiscordMessage);
      // a dead run's thread falls back to a queued resume callback.
      return routeDiscordMessage({ config, db, msg });
    },
    /** @param {string} f */
    ingestFileDrop: /**
     */
    (f) => ingestFileDrop(db, f),
  };
}

/** the real spawner: detached child per run (cgroup caps land in phase 1 nix).
 * stdout/stderr are piped so the dispatcher can source-tag them into the
 * unified run log (phase 4); stub spawners used in e2e may not emit them.  * inv
*/
export function spawnRun(inv) {
  const child = spawn(inv.cmd, inv.args, {
    env: inv.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  });
  child.unref?.();
  return child;
}

/** feed run stdout/stderr lines into the unified log as pi-stdout.
 * @param {import("../types.js").DudeConfig} config
 * @param {import('node:sqlite').DatabaseSync} logIndex
 * @param {string} runId
 * @param {SpawnedChild} child
 */
export function captureRunOutput(config, logIndex, runId, child) {
  /**
   * @param {NodeJS.ReadableStream|null|undefined} stream
   */
  const drain = (stream) => {
    if (!stream) return;
    let buf = "";
    stream.setEncoding("utf8");
    stream.on("data", /**
     */
    (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trimEnd();
        buf = buf.slice(idx + 1);
        if (line) appendEntry(config, logIndex, { runId, source: "pi-stdout", kind: "stdout", text: line });
      }
    });
  };
  drain(child.stdout);
  drain(child.stderr);
}

/** after a run exits, point the log at its pi session transcript.  * config
*/
function recordSessionRefFromDir(config, logIndex, runId) {
  const dir = path.join(config.sessionDir, runId);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(/**
     */
    (f) => f.endsWith(".jsonl"));
  } catch {
    return;
  }
  const latest = files.sort().pop();
  if (latest) recordSessionRef(config, logIndex, { runId, sessionFile: path.join(dir, latest) });
}

// ---- CLI entry -----------------------------------------------------------

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith("dispatcher.js");

if (isMain) {
  assertIsolation(cfg);
  const once = process.argv.includes("--once");
  fs.mkdirSync(cfg.configDir, { recursive: true });
  fs.mkdirSync(cfg.sessionDir, { recursive: true });
  const db = openQueue(cfg.queueDb);
  const enqueuePurposeAt = process.argv.indexOf("--enqueue-purpose");
  if (enqueuePurposeAt !== -1) {
    const purpose = process.argv[enqueuePurposeAt + 1];
    if (!purpose) throw new Error("--enqueue-purpose requires a purpose name");
    const contextAt = process.argv.indexOf("--context");
    const context = contextAt === -1 ? "" : process.argv[contextAt + 1];
    const result = enqueue(db, {
      source: "schedule", type: "purpose",
      trigger: "scheduled cron",
      context: `purpose: ${purpose}\n${context ?? ""}`,
      dedupeKey: `schedule:${purpose}:${new Date().toISOString()}`,
    });
    log("schedule", `enqueued ${purpose} as queue #${result.id}`);
    db.close();
    process.exit(0);
  }

  // optional discord gateway (real token or none in tests). created BEFORE
  // the dispatcher so its sendReply hook can be injected; message ingest
  // goes straight into the queue (module fn), so no circular dependency.
  let gateway = null;
  let stopPresence = () => {};
  if (cfg.discordToken && !once) {
    try {
      const { createGateway } = await import("./discord-gateway.js");
      const gw = await createGateway(cfg, {
        isTrackedThread: /**
         */
        (channelId) => Boolean(latestRunForChannel(db, channelId)),
        onMessage: /**
         */
        (msg) => {
          // live run thread -> cut-in; finished run -> queued resume
          routeDiscordMessage({ config: cfg, db, msg });
        },
      });
      gateway = gw;
      stopPresence = startPresenceCycler({
        client: gw.client,
        stateFile: cfg.agentsStateFile,
        log: /**
         */
        (m) => log("presence", m),
      });
      log("dispatcher", "discord gateway connected");
    } catch (e) {
      // graceful: presence/discord must never block dispatching
      log("dispatcher", `discord gateway unavailable (non-fatal): ${e instanceof Error ? e.message : e}`);
    }
  }

  const dispatcher = createDispatcher({ config: cfg, db, gateway });

  let tickBusy = false;
  const tick = () => {
    if (tickBusy) return;
    tickBusy = true;
    void reapAndDrain().finally(() => { tickBusy = false; });
  };
  async function reapAndDrain() {
    dispatcher.reapFinished();
    dispatcher.reapReplies();
    dispatcher.reapPresence();
    dispatcher.reapWorkspaces();
    // keep draining while under the cap and entries remain
    while (await dispatcher.drainOne()) {
      if (!canSpawn(cfg.agentsStateFile, cfg.maxConcurrentRuns)) break;
    }
  }

  // file-drop dir ($DUDE2_CONFIG_DIR/queue.d/*.json) — the pending-stage
  // pattern, generalized
  const dropDir = cfg.queueDropDir ?? path.join(cfg.configDir, "queue.d");
  const pollDrops = () => {
    try {
      for (const f of fs.readdirSync(dropDir)) {
        if (f.endsWith(".json")) dispatcher.ingestFileDrop(path.join(dropDir, f));
      }
    } catch {
      /* dir may not exist yet */
    }
  };

  if (once) {
    pollDrops();
    await reapAndDrain();
    // give spawned children a moment, then exit (they are tracked in the
    // registry; a later --once tick reaps them)
    setTimeout(() => process.exit(0), 500).unref?.();
  } else {
    // long-running dispatcher: after an unclean shutdown (deploy restart),
    // reconcile stale registry entries and enqueue any pending resume.
    // NOT in --once mode: detached stage runs legitimately outlive a
    // --once tick, so their "running" entries are not stale there.
    recoverInterrupted({ config: cfg, db, log });
    dispatcher.reapWorkspaces();
    log("dispatcher", `dude2 dispatcher up (config=${cfg.configDir}, cap=${cfg.maxConcurrentRuns})`);
    const timer = setInterval(tick, cfg.pollIntervalMs);
    timer.unref?.();
    const dropTimer = setInterval(pollDrops, cfg.pollIntervalMs);
    dropTimer.unref?.();
    if (cfg.waitFunctionsEnabled) {
      let waitBusy = false;
      const waitTick = () => {
        if (waitBusy) return;
        waitBusy = true;
        void runWaitFunctions({
          cfg,
          db,
          log: (m) => log("wait", m),
        }).then((results) => {
          for (const r of results) {
            if (r.error) log("wait", `${String(r.name)}: ERROR ${String(r.error)}`);
            else if (r.skippedPending) log("wait", `${String(r.name)}: pending queue run; skipped`);
            else if (r.fired) log("wait", `${String(r.name)}: fired -> queue #${String(r.queueId)}`);
          }
        }).catch((err) => {
          log("wait", `tick failed: ${err instanceof Error ? err.message : String(err)}`);
        }).finally(() => { waitBusy = false; });
      };
      waitTick();
      const waitTimer = setInterval(waitTick, cfg.waitIntervalMs);
      waitTimer.unref?.();
    }
    if (cfg.fileWatchEnabled) {
      pollWatchFiles({ cfg, db }); // baseline existing indexes without firing
      const watchTimer = setInterval(() => {
        try {
          for (const fired of pollWatchFiles({
            cfg,
            db,
            onObserve: /**
             * @param {{key:string, hash:string}} ev
             */
            (ev) => log("file-watch", `change detected in ${ev.key} (${ev.hash.slice(0, 8)}); fires in ${Math.round(cfg.fileQuietMs / 60000)}m if quiet`),
          })) {
            log("file-watch", `${fired.key} quiet period elapsed -> queue #${fired.queueId}`);
          }
        } catch (e) {
          log("file-watch", `poll failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }, cfg.fileWatchPollMs);
      watchTimer.unref?.();
    }
    process.on("SIGTERM", () => {
      stopPresence();
      process.exit(0);
    });
  }
}
