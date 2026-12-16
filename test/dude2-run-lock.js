/**
 * phase 1 parallel play: spawned dude2 runs use a per-run agent lock, so
 * independent runs can overlap. manual/v1 invocations keep the global lock.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { defaultLockFile } from "./../src/agent-lock.js";

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("DUDE2_RUN_ID puts the lock under the run's own session dir", () => {
  const file = withEnv({
    DUDE_AGENT_LOCK_FILE: null,
    DUDE2_RUN_ID: "run-abc",
    PI_SESSION_DIR: "/tmp/sessions/run-abc",
    DUDE_CONFIG_DIR: "/tmp/cfg",
  }, () => defaultLockFile());
  assert.equal(file, path.join("/tmp/sessions/run-abc", "agent-lock-run-abc.json"));
});

test("without DUDE2_RUN_ID the old global lock is unchanged", () => {
  const file = withEnv({
    DUDE_AGENT_LOCK_FILE: null,
    DUDE2_RUN_ID: null,
    DUDE_CONFIG_DIR: "/tmp/cfg",
  }, () => defaultLockFile());
  assert.equal(file, path.join("/tmp/cfg", "agent-lock.json"));
});

test("explicit DUDE_AGENT_LOCK_FILE still wins", () => {
  const file = withEnv({
    DUDE_AGENT_LOCK_FILE: "/tmp/custom-lock.json",
    DUDE2_RUN_ID: "run-abc",
  }, () => defaultLockFile());
  assert.equal(file, "/tmp/custom-lock.json");
});
