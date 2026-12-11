/**
 * tests for trigger-aware discord pings: dude2-run tells the v1 agent what
 * caused a run (trigger text + whether pings are wanted), so discord-
 * triggered runs stay silent and scheduled runs name their real cause.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildRunInvocation, describeTrigger } from "./../src/dude2/run-executor.js";
import { watchSpecs } from "./../src/dude2/file-watcher.js";

const cfg = {
  configDir: "/tmp/dude2-cfg",
  workspace: "/tmp/dude2-ws",
  obsidianDir: "/tmp/vault",
  sessionDir: "/tmp/dude2-sessions",
  model: "m",
  modelProvider: "p",
  fallbackModel: null,
  fallbackModelProvider: null,
  maxRuntimeMs: 1000,
  logDir: "/tmp/dude2-log",
  queueDb: "/tmp/dude2-cfg/queue.db",
  agentsStateFile: "/tmp/dude2-cfg/agents.json",
  discordSessionMap: "/tmp/dude2-cfg/discord-map.json",
  watchStateFile: "/tmp/dude2-cfg/watch.json",
  lastRunFile: "/tmp/dude2-cfg/last-run.json",
  repliesDir: "/tmp/dude2-cfg/replies",
  queueDropDir: "/tmp/dude2-cfg/queue.d",
  presenceDir: "/tmp/dude2-cfg/presence",
  logIndexDb: "/tmp/dude2-cfg/log.db",
  tasksFile: "/tmp/vault/dude2-tasks.md",
  projectsFile: "/tmp/vault/ai-projects-dude2.md",
  runImpl: "/tmp/stub-run.mjs",
};

function entry(over = {}) {
  return { id: 1, runId: "run-1", source: "schedule", type: "prompt", context: null, ...over };
}

test("describeTrigger silences explicit discord runs and names the cause otherwise", () => {
  assert.deepEqual(describeTrigger(entry({ source: "discord" })), {
    text: "discord message",
    silent: true,
  });
  assert.deepEqual(describeTrigger(entry({ source: "file-watch", trigger: "ai-projects edit" })), {
    text: "ai-projects edit",
    silent: false,
  });
  assert.deepEqual(describeTrigger(entry({ source: "file-drop" })), {
    text: "called by another agent",
    silent: false,
  });
  assert.deepEqual(describeTrigger(entry({ source: "schedule" })), {
    text: "scheduled cron",
    silent: false,
  });
  assert.deepEqual(describeTrigger(entry({ source: "wait-runner" })), {
    text: "wait-runner update",
    silent: false,
  });
  assert.deepEqual(describeTrigger(entry({ source: "api" })), {
    text: "api enqueue",
    silent: false,
  });
});

test("explicit trigger wins, but discord stays silent", () => {
  assert.equal(describeTrigger(entry({ source: "file-watch", trigger: "custom" })).text, "custom");
  const d = describeTrigger(entry({ source: "discord", trigger: "custom" }));
  assert.equal(d.text, "custom");
  assert.equal(d.silent, true);
});

test("buildRunInvocation exposes trigger text + notify switch to the v1 run env", () => {
  const discord = buildRunInvocation(cfg, entry({ source: "discord" }));
  assert.equal(discord.env.DUDE2_TRIGGER_TEXT, "discord message");
  assert.equal(discord.env.DUDE2_NOTIFY, "off");

  const tasks = buildRunInvocation(cfg, entry({ source: "file-watch", trigger: "dude2-tasks edit" }));
  assert.equal(tasks.env.DUDE2_TRIGGER_TEXT, "dude2-tasks edit");
  assert.equal(tasks.env.DUDE2_NOTIFY, "on");
  assert.equal(tasks.env.DUDE2_TRIGGER_SOURCE, "file-watch");
});

test("file watcher specs name their concrete cause", () => {
  const specs = Object.fromEntries(watchSpecs(cfg).map((s) => [s.key, s]));
  assert.equal(specs["dude2-tasks"].entry("- [ ] x").trigger, "dude2-tasks edit");
  assert.equal(specs["ai-projects"].entry("- [ ] x").trigger, "ai-projects edit");
});

test("buildRunInvocation passes a compact structured trigger descriptor", () => {
  const discord = buildRunInvocation(cfg, entry({
    source: "discord",
    type: "callback",
    author: "john#1",
    channelId: "chan-1",
    parentRunId: "run-parent",
    context: "run: run-parent\nhello",
  }));
  const desc = JSON.parse(discord.env.DUDE2_TRIGGER);
  assert.equal(desc.kind, "callback");
  assert.equal(desc.author, "john#1");
  assert.equal(desc.channelId, "chan-1");
  assert.equal(desc.parentRunId, "run-parent");
  assert.ok(!JSON.stringify(desc).includes("hello"), "context stays out of the descriptor env");

  const tasks = buildRunInvocation(cfg, entry({ source: "file-watch", trigger: "dude2-tasks edit" }));
  assert.equal(JSON.parse(tasks.env.DUDE2_TRIGGER).kind, "task-watch");
});
