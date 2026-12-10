import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import watchStateSync, {
  checklistHash,
  snapshotWatchHashes,
  syncAfterToolCall,
  syncAttributedChanges,
  watchFilesFromEnv,
} from "../src/dude2/watch-state-sync.js";
import { checklistHash as watcherHash } from "../src/dude2/file-watcher.js";

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-watch-sync-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = path.join(root, "vault");
  fs.mkdirSync(vault, { recursive: true });
  const env = {
    HOME: root,
    DUDE2_CONFIG_DIR: path.join(root, ".config/dude2"),
    DUDE2_WATCH_STATE_FILE: path.join(root, ".config/dude2/watch-state.json"),
    DUDE2_OBSIDIAN_DIR: vault,
    DUDE2_TASKS_FILE: path.join(vault, "dude2-tasks.md"),
    DUDE2_PROJECTS_FILE: path.join(vault, "ai-projects-dude2.md"),
  };
  fs.mkdirSync(env.DUDE2_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(vault, "dude2-tasks.md"), "- [ ] one\n");
  fs.writeFileSync(path.join(vault, "ai-projects-dude2.md"), "- [ ] [[p]]\n");
  const { stateFile, files } = watchFilesFromEnv(env);
  return { env, stateFile, files, vault };
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("checklist hash matches the dispatcher watcher's", () => {
  const content = "# doc\n\n- [ ] a\n  - [x] b\nnot a box\n- [ ] c\n";
  assert.equal(checklistHash(content), watcherHash(content));
});

test("env lookup mirrors dude2 config defaults and honours overrides", () => {
  const { stateFile, files } = watchFilesFromEnv({
    HOME: "/home/x",
    DUDE2_CONFIG_DIR: "/cfg",
    DUDE2_TASKS_FILE: "/t.md",
    DUDE2_PROJECTS_FILE: "/p.md",
  });
  assert.equal(stateFile, "/cfg/watch-state.json");
  assert.deepEqual(files.map((f) => f.file), ["/t.md", "/p.md"]);
  const defaults = watchFilesFromEnv({ HOME: "/home/x" });
  assert.equal(defaults.stateFile, "/home/x/.config/dude2/watch-state.json");
  assert.deepEqual(defaults.files.map((f) => f.file), [
    "/home/x/vault/dude2-tasks.md",
    "/home/x/vault/ai-projects-dude2.md",
  ]);
});

test("only the index changed during the tool call is re-baselined", (t) => {
  const { stateFile, files, vault } = sandbox(t);
  const before = snapshotWatchHashes({ files });
  fs.writeFileSync(path.join(vault, "dude2-tasks.md"), "- [ ] one\n- [x] two\n");
  assert.deepEqual(syncAttributedChanges({ stateFile, files, before }), ["dude2-tasks"]);
  const state = readState(stateFile);
  assert.equal(state.files["dude2-tasks"].hash, checklistHash("- [ ] one\n- [x] two\n"));
  assert.equal(state.files["dude2-tasks"].pendingHash, null);
  assert.equal(state.files["ai-projects"], undefined, "untouched index is not written");
});

test("an unchanged index leaves pending state alone", (t) => {
  const { stateFile, files } = sandbox(t);
  // simulate a human edit already pending in ai-projects
  fs.writeFileSync(stateFile, JSON.stringify({
    files: { "ai-projects": { hash: "old", pendingHash: "new", lastChangedAt: 123 } },
  }, null, 2));
  const before = snapshotWatchHashes({ files });
  assert.deepEqual(syncAttributedChanges({ stateFile, files, before }), []);
  assert.deepEqual(readState(stateFile).files["ai-projects"], {
    hash: "old", pendingHash: "new", lastChangedAt: 123,
  });
});

test("changed index updates hash and clears its own stale pending state", (t) => {
  const { stateFile, files, vault } = sandbox(t);
  fs.writeFileSync(stateFile, JSON.stringify({
    files: { "dude2-tasks": { hash: "old", pendingHash: "pending", lastChangedAt: 5 } },
  }, null, 2));
  const before = snapshotWatchHashes({ files });
  fs.writeFileSync(path.join(vault, "dude2-tasks.md"), "- [x] one\n");
  assert.deepEqual(syncAttributedChanges({ stateFile, files, before }), ["dude2-tasks"]);
  assert.deepEqual(readState(stateFile).files["dude2-tasks"], {
    hash: checklistHash("- [x] one\n"), pendingHash: null, lastChangedAt: null,
  });
});

test("missing files and missing markers are no-ops", (t) => {
  const { stateFile, files } = sandbox(t);
  const before = snapshotWatchHashes({ files });
  // a file that did not exist at tool start is never attributed
  assert.deepEqual(
    syncAttributedChanges({ stateFile, files: [...files, { key: "ghost", file: "/nope/x.md" }], before }),
    [],
  );
  // no snapshot at all (extension missed the start event) -> nothing happens
  assert.deepEqual(syncAttributedChanges({ stateFile, files, before: null }), []);
  assert.deepEqual(syncAfterToolCall({ env: {}, before }), []);
});

test("extension factory registers the tool hooks and re-baselines its own write", async (t) => {
  const { env, stateFile, vault } = sandbox(t);
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, env);

  const handlers = new Map();
  watchStateSync({ on: (name, fn) => handlers.set(name, fn) });
  assert.ok(handlers.has("tool_execution_start"), "start hook registered");
  assert.ok(handlers.has("tool_execution_end"), "end hook registered");

  const event = { toolCallId: "call-1", toolName: "bash" };
  const start = handlers.get("tool_execution_start");
  const end = handlers.get("tool_execution_end");

  await start(event);
  fs.writeFileSync(path.join(vault, "dude2-tasks.md"), "- [x] one\n");
  await end(event);

  assert.deepEqual(readState(stateFile).files["dude2-tasks"], {
    hash: checklistHash("- [x] one\n"), pendingHash: null, lastChangedAt: null,
  });
});

test("extension factory ignores a tool call it never snapshotted", async (t) => {
  const { env, stateFile } = sandbox(t);
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, env);

  const handlers = new Map();
  watchStateSync({ on: (name, fn) => handlers.set(name, fn) });
  await handlers.get("tool_execution_end")({ toolCallId: "unknown", toolName: "bash" });
  assert.equal(fs.existsSync(stateFile), false, "no snapshot means no state write");
});
