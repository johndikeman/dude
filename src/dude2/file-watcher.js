/** fast polling + quiet-period debounce for vault index files. */
import fs from "fs";
import crypto from "crypto";
import path from "path";
import { enqueue } from "./queue.js";

export function checklistHash(content) {
  const lines = content.split("\n").filter((line) => /^\s*- \[[ xX]\]/.test(line));
  return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function watchSpecs(cfg) {
  return [
    {
      key: "dude2-tasks",
      file: cfg.tasksFile,
      entry: (content) => ({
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
      entry: (content) => ({
        source: "file-watch",
        type: "purpose",
        trigger: "ai-projects edit",
        context: `purpose: eng-orchestrator\nsupervisor mode: ${cfg.projectsFile} changed and has been quiet for ${Math.round(cfg.fileQuietMs / 60000)} minutes. advance ready projects in the dude2 engineering pipeline.\n\n${checklist(content)}`,
        dedupeKey: `file-watch:ai-projects:${checklistHash(content)}`,
      }),
    },
  ];
}

function checklist(content) {
  return content.split("\n").filter((line) => /^\s*- \[[ xX]\]/.test(line)).join("\n");
}

/** poll both indexes; baseline first sight, then fire only after quietMs without edits. */
export function pollWatchFiles({ cfg, db, now = Date.now(), fsMod = fs, enqueueImpl = enqueue }) {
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
      continue;
    }
    if (!previous.pendingHash && previous.hash !== hash) {
      previous.pendingHash = hash;
      previous.lastChangedAt = now;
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
 * re-baseline every watched index to its current checklist hash. called by
 * the dispatcher after a clean run so the run's OWN edits to ai-tasks /
 * ai-projects don't trigger another run ~7 minutes later (the self-trigger
 * cascade v1's wait runner also guards against). human edits made after the
 * rebaseline still fire normally.
 */
export function rebaselineWatchFiles({ cfg, now = Date.now(), fsMod = fs }) {
  let state = readState(cfg.watchStateFile, fsMod);
  const rebaselined = [];
  for (const spec of watchSpecs(cfg)) {
    let content;
    try {
      content = fsMod.readFileSync(spec.file, "utf8");
    } catch {
      continue;
    }
    state.files[spec.key] = {
      hash: checklistHash(content),
      pendingHash: null,
      lastChangedAt: null,
    };
    rebaselined.push(spec.key);
  }
  if (rebaselined.length) writeState(cfg.watchStateFile, state, fsMod);
  return rebaselined;
}

function readState(file, fsMod) {
  try {
    const parsed = JSON.parse(fsMod.readFileSync(file, "utf8"));
    return { files: parsed.files ?? {} };
  } catch {
    return { files: {} };
  }
}

function writeState(file, state, fsMod) {
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fsMod.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fsMod.renameSync(tmp, file);
}
