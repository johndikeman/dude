/**
 * desktop quick-run helpers — enqueue through the normal dispatcher queue and
 * tail the resulting pi session jsonl. no provider/SDK shortcut: a quick run is
 * exactly the same queue input a discord message produces.
 */

import fs from "fs";
import path from "path";
import { newRunId } from "../registry.js";

/**
 * enqueue a normal dude2 run. `enqueue` is the queue seam (queue.enqueue):
 * tests inject a fake and assert the shape is a real prompt entry, not a
 * tool-less SDK call.
 *
 * note: the dispatcher reads the user text from `context` (a queue entry has
 * no separate prompt column). before 2026-12-21 this passed `prompt` only, so
 * real quick runs were enqueued with an empty context and the agent had
 * nothing to answer. `args` lets a follow-up resume the open session.
 *
 * @param {{ enqueue: (input: Record<string, unknown>) => unknown, prompt: string, context?: string|null, runId?: string, author?: string, parentRunId?: string|null, args?: string[] }} args
 * @returns {{ runId: string, queue: unknown }}
 */
export function enqueueQuickRun({ enqueue, prompt, context = null, runId = newRunId(), author = "desktop", parentRunId = null, args = [] }) {
  if (typeof enqueue !== "function") throw new Error("enqueueQuickRun requires an enqueue function");
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt is required");
  const text = prompt.trim();
  const extra = typeof context === "string" ? context.trim() : "";
  const queued = enqueue({
    source: "api",
    type: "prompt",
    prompt: text,
    // normaliseInput only persists `context`; the prompt must live there so
    // the run actually receives it via --context.
    context: extra ? `${extra}\n\n${text}` : text,
    runId,
    author,
    parentRunId,
    args: Array.isArray(args) ? args : [],
  });
  return { runId, queue: queued };
}

/** text parts of an assistant message entry. */
export function assistantText(entry) {
  if (entry?.type !== "message" || entry.message?.role !== "assistant") return "";
  const content = Array.isArray(entry.message.content) ? entry.message.content : [];
  return content
    .filter((/** @type {any} */ p) => p && p.type === "text")
    .map((/** @type {any} */ p) => p.text ?? "")
    .join("");
}

/**
 * map one parsed jsonl entry to stateless bridge events. stateful delta
 * de-duplication lives in the tailer (which knows what it already emitted).
 * @param {any} entry
 * @returns {Array<Record<string, unknown>>}
 */
export function eventsForEntry(entry) {
  if (!entry || typeof entry !== "object") return [];
  if (entry.type === "done" || entry.type === "dude_run_done") return [{ type: "done" }];
  if (entry.type === "error") return [{ type: "error", message: String(entry.error ?? "run failed") }];
  if (entry.type !== "message") return [];
  const role = entry.message?.role;
  if (role === "assistant") {
    const events = [];
    const text = assistantText(entry);
    if (text) events.push({ type: "delta", text });
    const u = entry.message?.usage ?? {};
    const usage = {
      type: "usage",
      input: Number(u.input) || 0,
      output: Number(u.output) || 0,
      costUsd: Number(u.cost?.total) || 0,
      model: entry.message?.model ?? null,
    };
    if (usage.input || usage.output || usage.costUsd) events.push(usage);
    return events;
  }
  if (role === "toolResult" && entry.message?.isError) {
    return []; // a failed tool call is content, not a run-level error
  }
  return [];
}

/** newest *.jsonl directly under sessions/<runId>/, or null. */
export function newestSessionFile(sessionDir, runId, fsMod = fs) {
  if (!runId) return null;
  const dir = path.join(sessionDir, runId);
  let names = [];
  try {
    names = fsMod.readdirSync(dir);
  } catch {
    return null;
  }
  const files = names
    .filter((/** @type {string} */ n) => n.endsWith(".jsonl"))
    .map((/** @type {string} */ n) => path.join(dir, n))
    .map((/** @type {string} */ f) => {
      let mtimeMs = 0;
      try { mtimeMs = fsMod.statSync(f).mtimeMs; } catch { /* race: ignore */ }
      return { f, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.f.localeCompare(a.f));
  return files[0]?.f ?? null;
}

/** list *.jsonl files directly under an optional explicit session dir. */
function runFiles(cfg, runId, fsMod, dirOverride = null) {
  const dir = dirOverride || path.join(cfg.sessionDir, runId);
  let names = [];
  try {
    names = fsMod.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((/** @type {string} */ n) => n.endsWith(".jsonl"))
    .sort()
    .map((/** @type {string} */ n) => path.join(dir, n));
}

/**
 * tail a run's session jsonl until done/abort, emitting ordered bridge events.
 * cancelling (`signal`) only detaches; it never kills the run.
 *
 * @param {{
 *   cfg: { sessionDir: string },
 *   runId: string,
 *   onEvent: (event: Record<string, unknown>) => void,
 *   fsMod?: typeof fs,
 *   intervalMs?: number,
 *   signal?: AbortSignal|null,
 *   isDone?: (() => boolean|Promise<boolean>)|null,
 *   maxIdleMs?: number,
 *   dir?: string|null,
 * }} args
 * @returns {Promise<{ aborted: boolean, idle: boolean }>}
 */
export async function tailRunStream({
  cfg,
  runId,
  onEvent,
  fsMod = fs,
  intervalMs = 40,
  signal = null,
  isDone = null,
  maxIdleMs = 15 * 60 * 1000,
  dir = null,
}) {
  const offsets = new Map();
  const buffers = new Map();
  const emitted = new Map(); // entry id -> chars already emitted
  let lastActivity = Date.now();
  let done = false;

  const readNew = () => {
    for (const file of runFiles(cfg, runId, fsMod, dir)) {
      let text = "";
      try {
        text = fsMod.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const off = offsets.get(file) ?? 0;
      if (text.length <= off) {
        if (text.length < off) {
          offsets.set(file, 0);
          buffers.set(file, "");
        }
        continue;
      }
      const chunk = text.slice(off);
      offsets.set(file, text.length);
      if (chunk) lastActivity = Date.now();
      const combined = (buffers.get(file) ?? "") + chunk;
      const lines = combined.split("\n");
      buffers.set(file, lines.pop() ?? "");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let entry;
        try {
          entry = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (entry?.type === "done" || entry?.type === "dude_run_done") {
          onEvent({ type: "done" });
          done = true;
          return;
        }
        for (const event of eventsForEntry(entry)) {
          if (event.type === "delta") {
            const full = String(event.text ?? "");
            const key = String(entry.id ?? entry.message?.id ?? `${file}:${offsets.get(file)}`);
            const prev = emitted.get(key) ?? 0;
            if (full.length <= prev) continue;
            emitted.set(key, full.length);
            onEvent({ type: "delta", text: full.slice(prev) });
          } else {
            onEvent(event);
          }
        }
      }
    }
  };

  while (!done) {
    if (signal?.aborted) return { aborted: true, idle: false };
    readNew();
    if (done) break;
    if (isDone && (await isDone())) {
      onEvent({ type: "done" });
      done = true;
      break;
    }
    if (Date.now() - lastActivity > maxIdleMs) return { aborted: false, idle: true };
    await new Promise((/** @type {(v:any)=>void} */ resolve) => setTimeout(resolve, intervalMs));
  }
  return { aborted: false, idle: false };
}
