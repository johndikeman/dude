/**
 * tests for persisting pi's system prompt into the session jsonl.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { persistSystemPrompt, SYSTEM_PROMPT_CUSTOM_TYPE } from "./src/system-prompt-record.js";

function manager() {
  const appended = [];
  return {
    appended,
    appendCustomEntry(customType, data) {
      appended.push({ customType, data });
      return `entry-${appended.length}`;
    },
  };
}

test("persistSystemPrompt appends one custom entry with text + hash", () => {
  const sm = manager();
  const logs = [];
  const result = persistSystemPrompt({
    session: { systemPrompt: "base system prompt\n\nappended dude prompt" },
    sessionManager: sm,
    log: (m) => logs.push(m),
  });
  assert.ok(result.id);
  assert.match(result.hash, /^[0-9a-f]{12}$/);
  assert.equal(sm.appended.length, 1);
  assert.equal(sm.appended[0].customType, SYSTEM_PROMPT_CUSTOM_TYPE);
  assert.equal(sm.appended[0].data.text, "base system prompt\n\nappended dude prompt");
  assert.equal(sm.appended[0].data.hash, result.hash);
  assert.ok(sm.appended[0].data.capturedAt);
  assert.match(logs.join("\n"), /recorded 40 chars/);
});

test("persistSystemPrompt is a no-op without a system prompt or manager", () => {
  const sm = manager();
  assert.equal(persistSystemPrompt({ session: {}, sessionManager: sm }), null);
  assert.equal(sm.appended.length, 0);
  assert.equal(
    persistSystemPrompt({ session: { systemPrompt: "x" }, sessionManager: {} }),
    null,
  );
});

test("a failing session manager never breaks the run", () => {
  const logs = [];
  const result = persistSystemPrompt({
    session: { systemPrompt: "x" },
    sessionManager: { appendCustomEntry() { throw new Error("disk full"); } },
    log: (m) => logs.push(m),
  });
  assert.equal(result, null);
  assert.match(logs.join("\n"), /disk full/);
});
