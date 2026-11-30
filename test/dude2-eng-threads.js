/**
 * engineering-run thread isolation: every engineering pipeline run lands in a
 * stable, self-contained discord thread (one per project) instead of posting
 * into the general channel, and the thread is seeded with an initial message.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { openQueue, enqueue } from "../src/dude2/queue.js";
import {
  createDispatcher,
  engineeringThreadKey,
  prepareEngineeringThread,
  readEngineeringThreads,
} from "../src/dude2/dispatcher.js";
import { loadConfig } from "../src/dude2/config.js";

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-eng-threads-"));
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

test("engineeringThreadKey: project threads, one shared supervisor thread, non-eng ignored", () => {
  assert.equal(
    engineeringThreadKey({ type: "purpose", context: "purpose: eng-orchestrator\nproject=alpha stage=gather" }),
    "project:alpha",
  );
  assert.equal(
    engineeringThreadKey({ type: "purpose", context: "purpose: eng-orchestrator\nsupervisor mode" }),
    "engineering",
  );
  assert.equal(engineeringThreadKey({ type: "purpose", context: "purpose: meal-planner" }), null);
  assert.equal(engineeringThreadKey({ type: "prompt", context: "project=alpha stage=gather" }), null);
});

test("prepareEngineeringThread creates the seeded project thread once and reuses it", async (t) => {
  const { cfg } = sandbox(t);
  const gateway = threadGateway();
  const first = await prepareEngineeringThread(
    { type: "purpose", context: "purpose: eng-orchestrator\nproject=alpha stage=gather" },
    { config: cfg, gateway },
  );
  assert.equal(first.channelId, "thread-1");
  assert.equal(gateway.created.length, 1);
  assert.equal(gateway.created[0].parentChannelId, "general");
  assert.match(gateway.created[0].name, /alpha/);
  assert.match(gateway.created[0].initialMessage, /alpha/);

  const again = await prepareEngineeringThread(
    { type: "purpose", context: "purpose: eng-orchestrator\nproject=alpha stage=implement" },
    { config: cfg, gateway },
  );
  assert.equal(again.channelId, "thread-1");
  assert.equal(gateway.created.length, 1, "later stages reuse the project thread");

  const sibling = await prepareEngineeringThread(
    { type: "purpose", context: "purpose: eng-orchestrator\nproject=beta stage=gather" },
    { config: cfg, gateway },
  );
  assert.equal(sibling.channelId, "thread-2", "a different project gets its own thread");
  assert.deepEqual(Object.keys(readEngineeringThreads(cfg.engThreadsFile)).sort(), ["project:alpha", "project:beta"]);
});

test("drainOne routes engineering runs into their thread; non-eng stays in notify channel", async (t) => {
  const { cfg, db } = sandbox(t);
  const gateway = threadGateway();
  const dispatcher = createDispatcher({
    config: cfg,
    db,
    gateway,
    spawnRunImpl: () => idleChild(),
  });

  enqueue(db, { source: "file-watch", type: "purpose", context: "purpose: eng-orchestrator\nproject=alpha stage=gather" });
  assert.equal(await dispatcher.drainOne(), true);
  assert.deepEqual(gateway.typingStarted, ["thread-1"]);

  enqueue(db, { source: "file-watch", type: "purpose", context: "purpose: eng-orchestrator\nproject=alpha stage=implement" });
  assert.equal(await dispatcher.drainOne(), true);
  assert.deepEqual(gateway.typingStarted, ["thread-1", "thread-1"]);
  assert.equal(gateway.created.length, 1);

  enqueue(db, { source: "schedule", type: "prompt", context: "ordinary scheduled work" });
  assert.equal(await dispatcher.drainOne(), true);
  assert.equal(gateway.typingStarted.at(-1), "general", "non-engineering runs keep the old fallback behavior");
  assert.equal(gateway.created.length, 1, "non-engineering runs do not create engineering threads");
});

test("thread creation failures fall back to the notify channel without blocking the run", async (t) => {
  const { cfg, db } = sandbox(t);
  const gateway = threadGateway();
  gateway.createThread = async () => { throw new Error("missing permissions"); };
  const dispatcher = createDispatcher({ config: cfg, db, gateway, spawnRunImpl: () => idleChild() });

  enqueue(db, { source: "file-watch", type: "purpose", context: "purpose: eng-orchestrator\nproject=alpha stage=gather" });
  assert.equal(await dispatcher.drainOne(), true);
  assert.deepEqual(gateway.typingStarted, ["general"]);
});
