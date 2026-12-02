/**
 * dude version stamping tests — env/metadata/git resolution and session
 * header/custom-entry stamping.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  VERSION_METADATA_FILE,
  resolveDudeVersionHash,
  stampSessionVersion,
} from "../src/dude2/version.js";

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-version-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("resolveDudeVersionHash: env override wins", () => {
  assert.equal(
    resolveDudeVersionHash({ env: { DUDE2_VERSION_HASH: " env-rev " } }),
    "env-rev",
  );
  assert.equal(
    resolveDudeVersionHash({ env: { DUDE_VERSION_HASH: "v1-rev" } }),
    "v1-rev",
  );
});

test("resolveDudeVersionHash: nix metadata file beats git/package", (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(
    path.join(root, VERSION_METADATA_FILE),
    JSON.stringify({ rev: "abc123", shortRev: "abc123" }),
  );
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "9.9.9" }));
  assert.equal(
    resolveDudeVersionHash({
      root,
      env: {},
      execFileSyncFn: () => {
        throw new Error("git should not run");
      },
    }),
    "abc123",
  );
});

test("resolveDudeVersionHash: git HEAD, dirty marker, then package fallback", (t) => {
  const root = tmpRoot(t);
  const git = (status) => (cmd, args) => {
    assert.equal(cmd, "git");
    if (args[0] === "rev-parse") return "deadbeef\n";
    if (args[0] === "status") return status;
    throw new Error(`unexpected git args ${args.join(" ")}`);
  };
  assert.equal(
    resolveDudeVersionHash({ root, env: {}, execFileSyncFn: git("") }),
    "deadbeef",
  );
  assert.equal(
    resolveDudeVersionHash({ root, env: {}, execFileSyncFn: git(" M src/x.js\n") }),
    "deadbeef+dirty",
  );

  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
  assert.equal(
    resolveDudeVersionHash({
      root,
      env: {},
      execFileSyncFn: () => {
        throw new Error("not a git checkout");
      },
    }),
    "v0.1.0",
  );
});

test("stampSessionVersion: create writes header, resume appends custom entry", () => {
  const header = { type: "session", id: "s1" };
  const appended = [];
  const created = {
    getHeader: () => header,
    appendCustomEntry: (type, data) => appended.push({ type, data }),
  };
  assert.equal(stampSessionVersion(created, { env: {}, hash: "abc123" }), "abc123");
  assert.equal(header.dudeVersion, "abc123");
  assert.deepEqual(appended, []);

  assert.equal(
    stampSessionVersion(created, {
      env: { DUDE2_RUN_ID: "run-2" },
      mode: "resume",
      hash: "def456",
    }),
    "def456",
  );
  assert.deepEqual(appended, [
    { type: "dude_version", data: { hash: "def456", runId: "run-2" } },
  ]);
});

test("stampSessionVersion: pi persists the header field on first flush", (t) => {
  const dir = tmpRoot(t);
  const sm = SessionManager.create(dir, dir, {});
  assert.equal(stampSessionVersion(sm, { env: {}, hash: "integration-rev" }), "integration-rev");
  sm.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }] });
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "yo" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: { input: 1, output: 1 },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const header = JSON.parse(fs.readFileSync(sm.getSessionFile(), "utf8").split("\n")[0]);
  assert.equal(header.dudeVersion, "integration-rev");
});

test("stampSessionVersion: unresolved hash is a no-op", (t) => {
  const root = tmpRoot(t);
  const header = { type: "session", id: "s1" };
  const manager = {
    getHeader: () => header,
    appendCustomEntry: () => {
      throw new Error("should not append");
    },
  };
  assert.equal(
    stampSessionVersion(manager, {
      env: {},
      root,
      execFileSyncFn: () => {
        throw new Error("not a git checkout");
      },
    }),
    null,
  );
  assert.equal(header.dudeVersion, undefined);
});
