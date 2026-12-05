/**
 * every non-engineering dude session gets its own discord thread, anchored by
 * a seeded starter message. covers task-file (file-watch) edits, fresh threads
 * per run, channel persistence for reply routing, and graceful fallback.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { openQueue, enqueue, latestRunForChannel } from "../src/dude2/queue.js";
import {
  createDispatcher,
  prepareSessionThread,
  sessionThreadSeed,
} from "../src/dude2/dispatcher.js";
import { loadConfig } from "../src/dude2/config.js";

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-run-threads-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = loadConfig({
    HOME: root,
    DUDE2_NOTIFY_CHANNEL_ID: "general",
  });
  fs.mkdirSync(cfg.configDir, { recursive: true });
  const db = openQueue(cfg.queueDb);
  t.after(() => db.close());
  return { root, cfg, db };
}

function threadGateway() {
  return {
    created: [],
    typingStarted: [],
    async createThread({ parentChannelId, name, initialMessage }) {
      const channelId = `thread-${this.created.length + 1}`;
      this.created.push({ parentChannelId, name, initialMessage, channelId });
      return { channelId, parentChannelId };
    },
    startTyping(channelId) {
      this.typingStarted.push(channelId);
      return () => {};
    },
    sendReply() {},
  };
}

const idleChild = () => ({ exitCode: null, signalCode: null, stdout: null, stderr: null, pid: null });

test("sessionThreadSeed names the trigger and keeps the context excerpt short", () => {
  const seed = sessionThreadSeed({
    source: "file-watch",
    type: "prompt",
    trigger: "dude2-tasks edit",
    context: "the task file changed\n" + "x".repeat(5000),
  });
  assert.match(seed.name, /dude: dude2-tasks edit/);
  assert.match(seed.initialMessage, /file-watch/);
  assert.ok(seed.initialMessage.length < 700, "seed must not dump the whole checklist into the channel");
});

test("prepareSessionThread creates a fresh thread for every non-engineering run", async (t) => {
  const { cfg } = sandbox(t);
  const gateway = threadGateway();
  const entry = {
    source: "file-watch",
    type: "prompt",
    trigger: "dude2-tasks edit",
    context: "the task file changed",
  };

  const first = await prepareSessionThread(entry, { config: cfg, gateway });
  const second = await prepareSessionThread(entry, { config: cfg, gateway });
  assert.equal(first.channelId, "thread-1");
  assert.equal(second.channelId, "thread-2", "each dude session gets its own thread");
  assert.equal(gateway.created.length, 2);
  assert.equal(gateway.created[0].parentChannelId, "general");
});

test("prepareSessionThread leaves already-threaded entries (discord/child runs) alone", async (t) => {
  const { cfg } = sandbox(t);
  const gateway = threadGateway();
  const prepared = await prepareSessionThread(
    { source: "file-drop", type: "prompt", context: "child work", channelId: "parent-thread" },
    { config: cfg, gateway },
  );
  assert.equal(prepared.channelId, "parent-thread");
  assert.equal(gateway.created.length, 0);
});

test("drainOne gives a task-file run its own thread and persists it for replies", async (t) => {
  const { cfg, db } = sandbox(t);
  const gateway = threadGateway();
  const dispatcher = createDispatcher({ config: cfg, db, gateway, spawnRunImpl: () => idleChild() });

  enqueue(db, {
    source: "file-watch",
    type: "prompt",
    trigger: "dude2-tasks edit",
    context: "the task file changed and has been quiet for 7 minutes.",
  });
  assert.equal(await dispatcher.drainOne(), true);
  assert.deepEqual(gateway.typingStarted, ["thread-1"]);
  assert.match(gateway.created[0].name, /dude2-tasks edit/);

  const runId = latestRunForChannel(db, "thread-1");
  assert.ok(runId, "the created thread is persisted on the queue row");
  assert.equal(dispatcher.threadToRun["thread-1"], runId, "replies in the thread re-prompt the same run");
});

test("thread creation failure falls back to the notify channel without blocking the run", async (t) => {
  const { cfg, db } = sandbox(t);
  const gateway = threadGateway();
  gateway.createThread = async () => { throw new Error("missing permissions"); };
  const dispatcher = createDispatcher({ config: cfg, db, gateway, spawnRunImpl: () => idleChild() });

  enqueue(db, { source: "file-watch", type: "prompt", trigger: "dude2-tasks edit", context: "tasks" });
  assert.equal(await dispatcher.drainOne(), true);
  assert.deepEqual(gateway.typingStarted, ["general"]);
});
