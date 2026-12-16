/**
 * cut-in channel tests: file queue for live runs, one-shot consumption,
 * discord routing (live -> cut-in, dead -> resume callback), and the
 * context-hook message shape.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { openQueue, enqueue, peekNext, claimNext, attachRun } from "./../src/dude2/queue.js";
import { loadConfig, assertIsolation } from "./../src/dude2/config.js";
import { registerRun, markExited } from "./../src/dude2/registry.js";
import { routeDiscordMessage } from "./../src/dude2/dispatcher.js";
import {
  cutInDir,
  fileCutIn,
  takeCutIns,
  cutInMessages,
} from "./../src/dude2/cut-in-extension.js";

function fresh(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-cutin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = loadConfig({ HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") });
  assertIsolation(cfg);
  fs.mkdirSync(cfg.configDir, { recursive: true });
  fs.mkdirSync(cfg.sessionDir, { recursive: true });
  const db = openQueue(cfg.queueDb);
  return { root, cfg, db };
}

test("fileCutIn writes per-run json; takeCutIns consumes oldest-first exactly once", (t) => {
  const { root } = fresh(t);
  const cfgDir = path.join(root, ".config/dude2");
  const fileA = fileCutIn(cfgDir, { runId: "run-a", text: "first" }, fs, {});
  const fileB = fileCutIn(cfgDir, { runId: "run-a", text: "second" }, fs, {});
  assert.ok(fileA < fileB);
  assert.ok(fileA.startsWith(cutInDir(cfgDir, "run-a", {})));

  const first = takeCutIns(cutInDir(cfgDir, "run-a", {}));
  assert.deepEqual(first.map((x) => x.text), ["first", "second"]);
  assert.equal(takeCutIns(cutInDir(cfgDir, "run-a", {})).length, 0, "consumed files are not redelivered");
});

test("cutInMessages appends user messages and drops stop commands", () => {
  const msgs = cutInMessages([
    { kind: "message", text: "also check X" },
    { kind: "stop", text: null },
  ], 123);
  assert.deepEqual(msgs, [{ role: "user", content: "also check X", timestamp: 123 }]);
});

test("discord message in a live run's thread becomes a cut-in, not a queue entry", (t) => {
  const { cfg, db } = fresh(t);
  const q = enqueue(db, { source: "discord", type: "prompt", context: "first", channelId: "thread-1" });
  claimNext(db);
  attachRun(db, q.id, "run-live");
  registerRun(cfg.agentsStateFile, { runId: "run-live" });

  const res = routeDiscordMessage({
    config: cfg,
    db,
    msg: { channelId: "thread-1", content: "actually do Y", messageId: "m2", author: "john" },
  });
  assert.equal(res.cutIn, true);
  assert.equal(res.runId, "run-live");
  assert.equal(peekNext(db), null, "no second queue entry while the run is live");
  assert.deepEqual(
    takeCutIns(cutInDir(cfg.configDir, "run-live")).map((x) => x.text),
    ["actually do Y"],
  );
});

test("discord 'stop' in a live thread writes a stop cut-in", (t) => {
  const { cfg, db } = fresh(t);
  const q = enqueue(db, { source: "discord", type: "prompt", context: "first", channelId: "thread-s" });
  claimNext(db);
  attachRun(db, q.id, "run-live");
  registerRun(cfg.agentsStateFile, { runId: "run-live" });
  const res = routeDiscordMessage({
    config: cfg, db,
    msg: { channelId: "thread-s", content: "dude stop", messageId: "m3" },
  });
  assert.equal(res.cutIn, true);
  const [item] = takeCutIns(cutInDir(cfg.configDir, "run-live"));
  assert.equal(item.kind, "stop");
});

test("discord message in a finished run's thread still enqueues a resume callback", (t) => {
  const { cfg, db } = fresh(t);
  const q = enqueue(db, { source: "discord", type: "prompt", context: "first", channelId: "thread-old" });
  claimNext(db);
  attachRun(db, q.id, "run-old");
  registerRun(cfg.agentsStateFile, { runId: "run-old" });
  markExited(cfg.agentsStateFile, "run-old", 0);

  const res = routeDiscordMessage({
    config: cfg, db,
    msg: { channelId: "thread-old", content: "follow up", messageId: "m4" },
  });
  assert.equal(res.cutIn, false);
  assert.equal(res.deduped, false);
  const entry = peekNext(db);
  assert.equal(entry.type, "callback");
  assert.equal(entry.runId, "run-old");
  assert.match(entry.context, /run: run-old/);
});
