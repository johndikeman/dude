/**
 * tests for the trigger-descriptor prompt builder (src/agent-prompt.js)
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAgentPrompt,
  buildTriggerDescriptor,
  triggerKind,
  triggerFromEnv,
} from "./src/agent-prompt.js";

const PATHS = {
  tasksFile: "/vault/dude2-tasks.md",
  tasksDir: "/vault/tasks",
  agentLogFile: "/vault/agent-log.md",
  workingDir: "/home/dude2-workspace",
  piSessionDir: "/home/.config/dude2/sessions",
};
const NOW = new Date("2026-12-10T13:00:00Z");

const promptFor = (opts = {}) =>
  buildAgentPrompt({ paths: PATHS, now: NOW, ...opts });

test("triggerKind classifies every dude2 entry shape", () => {
  assert.equal(triggerKind({ source: "file-watch", trigger: "dude2-tasks edit" }), "task-watch");
  assert.equal(triggerKind({ source: "file-watch", trigger: "ai-projects edit", type: "purpose", context: "purpose: eng-orchestrator" }), "project-watch");
  assert.equal(triggerKind({ source: "file-watch", trigger: "other edit" }), "file-watch");
  assert.equal(triggerKind({ type: "purpose", context: "purpose: meal-planner" }), "purpose");
  assert.equal(triggerKind({ source: "discord" }), "discord");
  assert.equal(triggerKind({ source: "discord", type: "callback" }), "callback");
  assert.equal(triggerKind({ source: "file-drop", args: ["--resume-interrupted"] }), "resume");
  assert.equal(triggerKind({ source: "file-drop", parentRunId: "run-parent" }), "spawn");
  assert.equal(triggerKind({ source: "schedule" }), "schedule");
  assert.equal(triggerKind({ source: "api", parentRunId: "run-parent" }), "spawn");
  assert.equal(triggerKind({ source: "api" }), "api");
  assert.equal(triggerKind({}), "default");
});

test("buildTriggerDescriptor carries only the small routing fields", () => {
  const desc = buildTriggerDescriptor({
    source: "discord",
    trigger: "discord message",
    author: "john#1",
    parentRunId: "run-p",
    channelId: "chan-1",
    context: "huge checklist that should not move through env",
  });
  assert.deepEqual(desc, {
    kind: "discord",
    source: "discord",
    text: "discord message",
    author: "john#1",
    parentRunId: "run-p",
    channelId: "chan-1",
    quietMinutes: null,
  });
  assert.ok(!JSON.stringify(desc).includes("huge checklist"));
});

test("triggerFromEnv parses valid json and ignores garbage", () => {
  assert.deepEqual(triggerFromEnv({ DUDE2_TRIGGER: '{"kind":"discord"}' }), { kind: "discord" });
  assert.equal(triggerFromEnv({ DUDE2_TRIGGER: "not json" }), null);
  assert.equal(triggerFromEnv({}), null);
});

test("task-watch keeps the full task workflow and index/doc/ops-log split", () => {
  const p = promptFor({ trigger: { kind: "task-watch" } });
  assert.ok(p.includes(`implement the tasks/goals laid out for you in ${PATHS.tasksFile}`));
  assert.ok(p.includes(`mark it as done in the task index (${PATHS.tasksFile})`));
  assert.ok(p.includes(`previous session logs can be found in ${PATHS.piSessionDir}`));
  assert.ok(p.includes("Current working directory: /home/dude2-workspace"));
  assert.ok(p.includes(NOW.toLocaleString("en-US")));
  assert.ok(p.includes("must stay tiny"));
  assert.ok(p.includes("never append logs, history or background to it"));
  assert.ok(p.includes("leave a note to myself and your future self runs in the task doc"));
  assert.ok(p.includes("refresh the summary line and append new work to log / history"));
  assert.ok(p.includes("never restructure away from these headings"));
  assert.ok(p.includes("- Task index: /vault/dude2-tasks.md"));
  assert.ok(p.includes("- Task docs dir: /vault/tasks"));
  assert.ok(p.includes("- Ops log (capped): /vault/agent-log.md"));
  assert.ok(p.includes("Create a feature branch to work on"));
  assert.ok(!p.includes("## purpose:"));
});

test("task-watch context is labelled as task-index context, not generic wait-runner", () => {
  const p = promptFor({
    trigger: { kind: "task-watch", text: "dude2-tasks edit" },
    context: "the task file changed\n- [ ] thing",
  });
  assert.ok(p.includes("## task index context (why you were invoked now)"));
  assert.ok(p.includes("trigger: dude2-tasks edit"));
  assert.ok(p.includes("- [ ] thing"));
  assert.ok(!p.includes("wait-runner context"));
});

test("default prompt is lean: no task triage or logging boilerplate", () => {
  const p = promptFor();
  assert.ok(p.includes('You are a self-improving AI agent named "dude"'));
  assert.ok(p.includes("create a feature branch".replace("create", "Create")));
  assert.ok(!p.includes("implement the tasks/goals laid out for you"));
  assert.ok(!p.includes("mark it as done in the task index"));
  assert.ok(!p.includes("## objective / origin"));
  assert.ok(p.includes("- Task index: /vault/dude2-tasks.md"));
});

test("purpose runs get the purpose template and never the task workflow", () => {
  const purpose = { name: "demo", prompt: "do the demo thing" };
  const p = promptFor({ purpose });
  assert.ok(p.includes("## purpose: demo"));
  assert.ok(p.includes("do the demo thing"));
  assert.ok(p.includes("standalone purpose run"));
  assert.ok(!p.includes("/vault/dude2-tasks.md"));
  assert.ok(!p.includes("append a short note to the task file"));
  assert.ok(p.includes("use lowercase writing and a semi-informal tone."));
  assert.ok(!p.includes("implement the tasks/goals laid out for you"));
  assert.ok(!p.includes("mark it as done in the task file"));
  assert.ok(!p.includes("previous session logs can be found in"));
  assert.ok(!p.includes("## objective / origin"));
});

test("project-watch is a purpose run with project-index context label", () => {
  const p = promptFor({
    trigger: { kind: "project-watch", text: "ai-projects edit" },
    purpose: { name: "eng-orchestrator", prompt: "advance ready projects" },
    context: "- [ ] project one",
  });
  assert.ok(p.includes("## purpose: eng-orchestrator"));
  assert.ok(p.includes("## project index context"));
  assert.ok(p.includes("advance ready projects"));
  assert.ok(!p.includes("implement the tasks/goals laid out for you"));
});

test("discord one-off carries author + message and skips task triage", () => {
  const p = promptFor({
    trigger: { kind: "discord", author: "wife#1234" },
    context: "hey dude",
  });
  assert.ok(p.includes('discord by "wife#1234"'));
  assert.ok(p.includes("hey dude"));
  assert.ok(p.includes("this is a discord one-off"));
  assert.ok(!p.includes("implement the tasks/goals laid out for you"));
  assert.ok(!p.includes("## objective / origin"));
});

test("legacy message argument still renders a discord prompt", () => {
  const p = promptFor({ message: { content: "hello dude", author: { tag: "john#1" } } });
  assert.ok(p.includes('discord by "john#1"'));
  assert.ok(p.includes("hello dude"));
});

test("callback resumes an existing session without restarting the task", () => {
  const p = promptFor({
    trigger: { kind: "callback", author: "john#1" },
    context: "run: run-1\n1",
  });
  assert.ok(p.includes("follow-up in an existing dude session"));
  assert.ok(p.includes("run: run-1"));
  assert.ok(p.includes(`this session's pi session files are in ${PATHS.piSessionDir}`));
  assert.ok(p.includes('discord by "john#1"'));
});

test("resume prompt asks to inspect what already landed", () => {
  const p = promptFor({ trigger: { kind: "resume" }, context: "killed run" });
  assert.ok(p.includes("resuming a session that was interrupted"));
  assert.ok(p.includes("git status/log"));
  assert.ok(p.includes("## resume context"));
});

test("spawn prompt names the parent run", () => {
  const p = promptFor({ trigger: { kind: "spawn", parentRunId: "run-parent" }, context: "do x" });
  assert.ok(p.includes("spawned by another dude run (parent: run-parent)"));
  assert.ok(p.includes("## spawn context"));
});

test("schedule + file-watch + api templates keep their context labels", () => {
  assert.ok(promptFor({ trigger: { kind: "schedule" }, context: "run report" }).includes("## scheduled work"));
  assert.ok(promptFor({ trigger: { kind: "file-watch" }, context: "changed" }).includes("## file-watch context"));
  assert.ok(promptFor({ trigger: { kind: "api" }, context: "do thing" }).includes("## api context"));
});
