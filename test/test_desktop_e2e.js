import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openReviewDb, syncSessions } from "../src/dude2/reviewer/store.js";
import { createServer } from "../src/dude2/reviewer/server.js";
import { createBridge } from "../src/dude2/desktop/bridge.js";
import { sortSessions } from "../desktop/ui/views/carousel.js";

const fixtures = new URL("./fixtures/desktop/", import.meta.url);

test("elite e2e: ordering, labelling, and quick streaming agree", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-desktop-e2e-"));
  const sessionDir = path.join(dir, "sessions");
  const runDir = path.join(sessionDir, "run-1");
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, "2026_sess-1.jsonl");
  fs.copyFileSync(new URL("reviewer-session.jsonl", fixtures), file);
  const before = fs.statSync(file);
  const cfg = { configDir: dir, sessionDir, reviewDb: path.join(dir, "review.db") };
  const db = openReviewDb(cfg);
  syncSessions(cfg, db);
  const reviewer = createServer({ cfg, db });
  const rAddr = await reviewer.listen(0, "127.0.0.1");
  const calls = [];
  const bridgeSdk = {
    calls,
    enqueue(input) {
      calls.push(input);
      const dir = path.join(sessionDir, input.runId);
      fs.mkdirSync(dir, { recursive: true });
      const lines = [
        { type: "message", id: "a1", message: { role: "assistant", model: "m", content: [{ type: "text", text: "streamed" }], usage: { input: 1, output: 1, cost: { total: 0 } } } },
        { type: "done" },
      ];
      fs.writeFileSync(path.join(dir, "2026_quick.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      return { id: 1 };
    },
  };
  const bridge = createBridge({
    cfg: { ...cfg, desktopBridgePort: 0 },
    piSdk: bridgeSdk,
    probe: async () => true,
  });
  const bAddr = await bridge.listen("127.0.0.1", 0);
  try {
    const sessionsRes = await fetch(`http://127.0.0.1:${rAddr.port}/api/sessions`);
    const { sessions } = await sessionsRes.json();
    assert.equal(sessions[0].title, "fix the flaky desktop bridge test");
    const sorted = sortSessions(sessions);
    assert.equal(sorted.at(-1).sessionId, sessions[0].sessionId);

    const rate = await fetch(`http://127.0.0.1:${rAddr.port}/api/sessions/sess-1/rating`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rating: 8 }),
    });
    assert.equal(rate.status, 200);
    const after = await (await fetch(`http://127.0.0.1:${rAddr.port}/api/sessions`)).json();
    assert.equal(after.sessions[0].rating, 8);
    assert.equal(sortSessions(after.sessions).at(-1).sessionId, sessions[0].sessionId);

    const quick = await fetch(`http://127.0.0.1:${bAddr.port}/api/quick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "quick" }),
    });
    const events = (await quick.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(events[0].type, "run");
    assert.equal(events.filter((e) => e.type === "delta").map((e) => e.text).join(""), "streamed");
    assert.equal(events.at(-1).type, "done");
    assert.equal(bridgeSdk.calls[0].source, "api");
  } finally {
    bridge.server.closeAllConnections?.();
    await bridge.close();
    reviewer.server.closeAllConnections?.();
    await reviewer.close();
    const stat = fs.statSync(file);
    assert.equal(stat.size, before.size, "reviewer must not write session files");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
