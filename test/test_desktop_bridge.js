import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBridge } from "../src/dude2/desktop/bridge.js";
import { parseArgs } from "../src/dude2/desktop/cli.js";
import { enqueueQuickRun, eventsForEntry, newestSessionFile } from "../src/dude2/desktop/quick.js";

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dude2-bridge-"));
}

/** fake pi SDK: records enqueue calls and writes a fake session jsonl. */
function fakeSdk(sessionDir, { finish = true } = {}) {
  const calls = [];
  return {
    calls,
    enqueue(input) {
      calls.push(input);
      const dir = path.join(sessionDir, input.runId);
      fs.mkdirSync(dir, { recursive: true });
      const lines = [
        { type: "message", id: "a1", message: { role: "assistant", model: "m", content: [{ type: "text", text: "hello " }], usage: { input: 10, output: 2, cost: { total: 0.1 } } } },
        { type: "message", id: "a2", message: { role: "assistant", model: "m", content: [{ type: "text", text: "world 🌍" }], usage: { input: 0, output: 3, cost: { total: 0.2 } } } },
      ];
      if (finish) lines.push({ type: "done" });
      fs.writeFileSync(path.join(dir, "2026_sess.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      return { id: calls.length };
    },
    isRunDone: () => finish,
  };
}

async function startBridge({ finish = true, tokenFile = null } = {}) {
  const dir = tmpdir();
  const sessionDir = path.join(dir, "sessions");
  const cfg = {
    configDir: dir,
    sessionDir,
    model: "test-model",
    desktopBridgePort: 0,
    desktopBridgeTokenFile: tokenFile,
  };
  const sdk = fakeSdk(sessionDir, { finish });
  const bridge = createBridge({ cfg, piSdk: sdk, probe: async () => ({ reviewer: true }) });
  const addr = await bridge.listen("127.0.0.1", 0);
  return { bridge, sdk, cfg, port: addr.port, dir };
}

async function stop(ctx) {
  await ctx.bridge.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

test("health reports version/model/reviewer without leaking a token", async () => {
  const ctx = await startBridge();
  try {
    const res = await fetch(`http://127.0.0.1:${ctx.port}/api/health`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.model, "test-model");
    assert.equal(body.reviewer, true);
    assert.equal(typeof body.version, "string");
  } finally {
    await stop(ctx);
  }
});

test("POST /api/quick enqueues a normal api prompt and streams ordered NDJSON", async () => {
  const ctx = await startBridge();
  try {
    const res = await fetch(`http://127.0.0.1:${ctx.port}/api/quick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi dude" }),
    });
    assert.equal(res.status, 200);
    const events = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(events[0].type, "run");
    const runId = events[0].runId;
    assert.equal(ctx.sdk.calls.length, 1);
    assert.equal(ctx.sdk.calls[0].source, "api");
    assert.equal(ctx.sdk.calls[0].type, "prompt");
    assert.equal(ctx.sdk.calls[0].prompt, "hi dude");
    assert.equal(ctx.sdk.calls[0].runId, runId);
    const deltas = events.filter((e) => e.type === "delta").map((e) => e.text).join("");
    assert.equal(deltas, "hello world 🌍");
    assert.ok(events.some((e) => e.type === "usage"));
    assert.equal(events.at(-1).type, "done");
  } finally {
    await stop(ctx);
  }
});

test("POST /api/full returns the existing run id without enqueueing", async () => {
  const ctx = await startBridge();
  try {
    const res = await fetch(`http://127.0.0.1:${ctx.port}/api/full`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "run-existing", prompt: "ignored" }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.runId, "run-existing");
    assert.equal(ctx.sdk.calls.length, 0);
  } finally {
    await stop(ctx);
  }
});

test("token file enforces bearer auth and is never echoed", async () => {
  const dir = tmpdir();
  const tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, "s3cret\n");
  const ctx = await startBridge({ tokenFile });
  try {
    const unauth = await fetch(`http://127.0.0.1:${ctx.port}/api/health`);
    assert.equal(unauth.status, 401);
    const res = await fetch(`http://127.0.0.1:${ctx.port}/api/health`, { headers: { authorization: "Bearer s3cret" } });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.doesNotMatch(text, /s3cret/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await ctx.bridge.close();
  }
});


test("CORS preflight lets the tauri webview stream quick NDJSON", async () => {
  const ctx = await startBridge();
  try {
    const preflight = await fetch(`http://127.0.0.1:${ctx.port}/api/quick`, {
      method: "OPTIONS",
      headers: {
        origin: "tauri://localhost",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type, authorization",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "tauri://localhost");
    assert.match(preflight.headers.get("access-control-allow-methods"), /POST/);
    assert.match(preflight.headers.get("access-control-allow-headers"), /authorization/);

    const res = await fetch(`http://127.0.0.1:${ctx.port}/api/quick`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "tauri://localhost" },
      body: JSON.stringify({ prompt: "cors check" }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "tauri://localhost");
  } finally {
    await stop(ctx);
  }
});

test("enqueueQuickRun and event mapping are pure seams", () => {
  assert.throws(() => enqueueQuickRun({ enqueue() {}, prompt: "  " }));
  assert.throws(() => enqueueQuickRun({ prompt: "x" }));
  const seen = [];
  const out = enqueueQuickRun({ enqueue: (i) => (seen.push(i), { id: 1 }), prompt: "test", runId: "run-x" });
  assert.equal(out.runId, "run-x");
  assert.equal(seen[0].source, "api");
  // the dispatcher reads user text from context, not a prompt column.
  assert.equal(seen[0].context, "test");
  assert.deepEqual(seen[0].args, []);
  const resumed = enqueueQuickRun({ enqueue: (i) => (seen.push(i), { id: 2 }), prompt: "again", runId: "run-y", args: ["--resume-session", "/tmp/s.jsonl"] });
  assert.deepEqual(resumed.queue, { id: 2 });
  assert.deepEqual(seen[1].args, ["--resume-session", "/tmp/s.jsonl"]);
  assert.equal(seen[1].context, "again");
  assert.deepEqual(eventsForEntry({ type: "done" }), [{ type: "done" }]);
  assert.deepEqual(eventsForEntry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }), [{ type: "delta", text: "ok" }]);
});

test("parseArgs handles modes, ports, env, and unknown flags", () => {
  assert.deepEqual(parseArgs([], {}), { mode: "bridge", port: null, help: false });
  assert.equal(parseArgs(["--quick"], {}).mode, "quick");
  assert.equal(parseArgs(["--full"], {}).mode, "full");
  assert.equal(parseArgs(["--port", "0"], {}).port, 0);
  assert.equal(parseArgs([], { DUDE2_DESKTOP_BRIDGE_PORT: "4799" }).port, 4799);
  assert.throws(() => parseArgs(["--wat"], {}), /unknown flag/);
});

test("POST /api/quick with parentRunId resumes that session and streams its file", async () => {
  const dir = tmpdir();
  const sessionDir = path.join(dir, "sessions");
  // a parent run with an existing transcript.
  const parentRun = "run-parent";
  const parentDir = path.join(sessionDir, parentRun);
  fs.mkdirSync(parentDir, { recursive: true });
  const parentFile = path.join(parentDir, "s.jsonl");
  fs.writeFileSync(parentFile, JSON.stringify({ type: "message", id: "old", message: { role: "assistant", content: [{ type: "text", text: "old " }] } }) + "\n");

  const calls = [];
  const sdk = {
    calls,
    enqueue(input) {
      calls.push(input);
      // a resumed run appends to the existing transcript file.
      fs.appendFileSync(parentFile, JSON.stringify({ type: "message", id: "new", message: { role: "assistant", content: [{ type: "text", text: "follow-up answer" }] } }) + "\n");
      fs.appendFileSync(parentFile, JSON.stringify({ type: "done" }) + "\n");
      return { id: calls.length };
    },
    isRunDone: () => true,
  };
  const cfg = { configDir: dir, sessionDir, model: "m", desktopBridgePort: 0, desktopBridgeTokenFile: null };
  const bridge = createBridge({ cfg, piSdk: sdk, probe: async () => ({ reviewer: true }) });
  const addr = await bridge.listen("127.0.0.1", 0);
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/quick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "keep going", parentRunId: parentRun, resume: true }),
    });
    assert.equal(res.status, 200);
    const events = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["--resume-session", parentFile]);
    assert.equal(calls[0].parentRunId, null);
    assert.equal(calls[0].context, "keep going");
    const deltas = events.filter((e) => e.type === "delta").map((e) => e.text).join("");
    assert.match(deltas, /follow-up answer/);
    assert.equal(events.at(-1).type, "done");
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("newestSessionFile finds the most recently modified jsonl", () => {
  const dir = tmpdir();
  const runDir = path.join(dir, "run-1");
  fs.mkdirSync(runDir, { recursive: true });
  const older = path.join(runDir, "a.jsonl");
  const newer = path.join(runDir, "b.jsonl");
  fs.writeFileSync(older, "{}");
  fs.writeFileSync(newer, "{}");
  const now = Date.now() / 1000;
  fs.utimesSync(older, now - 100, now - 100);
  fs.utimesSync(newer, now, now);
  assert.equal(newestSessionFile(dir, "run-1"), newer);
  assert.equal(newestSessionFile(dir, "missing"), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
