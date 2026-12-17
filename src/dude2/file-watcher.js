/** fast polling + quiet-period debounce for vault index files. */
import fs from "fs";
import crypto from "crypto";
import path from "path";
import { enqueue } from "./queue.js";

/**
 * @param {any} content
 */
export function checklistHash(content) {
  const lines = content.split("\n").filter(/**
   * @param {any} line
   */
  (line) => /^\s*- \[[ xX]\]/.test(line));
  return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}

/**
 * @param {any} cfg
 */
export function watchSpecs(cfg) {
  return [
    {
      key: "dude2-tasks",
      file: cfg.tasksFile,
      entry: /**
       * @param {any} content
       */
      (content) => ({
        source: "file-watch",
        type: "prompt",
        trigger: "dude2-tasks edit",
        context: `the task file ${cfg.tasksFile} changed and has been quiet for ${Math.round(cfg.fileQuietMs / 60000)} minutes. process its current tasks.\n\n${checklist(content)}`,
        dedupeKey: `file-watch:dude2-tasks:${checklistHash(content)}`,
      }),
    },
    {
      key: "ai-projects",
      file: cfg.projectsFile,
      entry: /**
       * @param {any} content
       */
      (content) => ({
        source: "file-watch",
        type: "purpose",
        trigger: "ai-projects edit",
        context: `purpose: eng-orchestrator\nsupervisor mode: ${cfg.projectsFile} changed and has been quiet for ${Math.round(cfg.fileQuietMs / 60000)} minutes. advance ready projects in the dude2 engineering pipeline.\n\n${checklist(content)}`,
        dedupeKey: `file-watch:ai-projects:${checklistHash(content)}`,
      }),
    },
  ];
}

/**
 * @param {any} content
 */
function checklist(content) {
  return content.split("\n").filter(/**
   * @param {any} line
   */
  (line) => /^\s*- \[[ xX]\]/.test(line)).join("\n");
}

/** poll both indexes; baseline first sight, then fire only after quietMs without edits.  * @param {any} arg0
*/
export function pollWatchFiles({
  cfg,
  db,
  now = Date.now(),
  fsMod = fs,
  enqueueImpl = enqueue,
  onObserve = null,
}) {
  let state = readState(cfg.watchStateFile, fsMod);
  const fired = [];
  for (const spec of watchSpecs(cfg)) {
    let content;
    try {
      content = fsMod.readFileSync(spec.file, "utf8");
    } catch {
      continue;
    }
    const hash = checklistHash(content);
    const previous = state.files[spec.key];
    if (!previous) {
      state.files[spec.key] = { hash, pendingHash: null, lastChangedAt: null };
      continue;
    }
    if (previous.pendingHash && previous.pendingHash !== hash) {
      previous.pendingHash = hash;
      previous.lastChangedAt = now;
      onObserve?.({ key: spec.key, hash, replaced: true });
      continue;
    }
    if (!previous.pendingHash && previous.hash !== hash) {
      previous.pendingHash = hash;
      previous.lastChangedAt = now;
      onObserve?.({ key: spec.key, hash, replaced: false });
      continue;
    }
    if (previous.pendingHash && now - previous.lastChangedAt >= cfg.fileQuietMs) {
      const result = enqueueImpl(db, spec.entry(content));
      previous.hash = hash;
      previous.pendingHash = null;
      previous.lastChangedAt = null;
      fired.push({ key: spec.key, queueId: result.id, deduped: result.deduped });
    }
  }
  writeState(cfg.watchStateFile, state, fsMod);
  return fired;
}

/**
 * NOTE (2026-12-08): the old post-run `rebaselineWatchFiles()` used to wipe
 * every watched index's pending state after a clean run. that swallowed human
 * edits made *while* a run was in flight (john syncs a checkbox, an unrelated
 * run finishes minutes later, the checkbox never fires). self-edits are now
 * re-baselined at write time by the dude2-watch-state-sync pi extension
 * (src/dude2/watch-state-sync.js), which attributes a change to the tool call
 * that made it instead of to the run's end.
  * @param {any} file
 * @param {any} fsMod
*/

function readState(file, fsMod) {
  try {
    const parsed = JSON.parse(fsMod.readFileSync(file, "utf8"));
    return { files: parsed.files ?? {} };
  } catch {
    return { files: {} };
  }
}

/**
 * @param {any} file
 * @param {any} state
 * @param {any} fsMod
 */
function writeState(file, state, fsMod) {
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fsMod.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fsMod.renameSync(tmp, file);
}
