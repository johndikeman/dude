/**
 * reviewer live-sync tests — a session finishing after boot must show up
 * without restarting dude2-reviewer (john 2026-12-03).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { loadConfig } from "../src/dude2/config.js";
import {
  openReviewDb,
  syncSessions,
  startSessionSync,
  listSessions,
} from "../src/dude2/reviewer/store.js";
import { createServer } from "../src/dude2/reviewer/server.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const happy = () => fs.readFileSync(path.join(here, "fixtures/reviewer/happy-session.jsonl"), "utf8");

function fresh(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-review-sync-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") };
  const cfg = { ...loadConfig(env), reviewExtraSessionDirs: [] };
  fs.mkdirSync(cfg.sessionDir, { recursive: true });
  return { root, cfg };
}

function putSession(cfg, runId, name, text) {
  const dir = path.join(cfg.sessionDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-11-30T10-00-00-000Z_${name}.jsonl`);
  fs.writeFileSync(file, text);
  return file;
}

test("maybeSync picks up a session written after boot; throttles rapid calls", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  let clock = 1_000;

  const errors = [];
  const scheduler = startSessionSync(cfg, db, {
    minGapMs: 5_000,
    intervalMs: 60_000, // don't let the real timer interfere
    now: () => clock,
    onError: (e) => errors.push(e),
  });
  t.after(() => scheduler.stop());

  // first call is throttled: scheduler starts "fresh"
  assert.equal(scheduler.maybeSync(), null);
  assert.equal(listSessions(db).length, 0);

  putSession(cfg, "run-1", "sess-live", happy().replace(/sess-happy/g, "sess-live"));
  clock += 6_000;
  const summary = scheduler.maybeSync();
  assert.equal(summary.parsed, 1);
  assert.equal(listSessions(db).length, 1);
  assert.equal(listSessions(db)[0].sessionId, "sess-live");

  // a second file within the gap stays invisible until the gap elapses
  putSession(cfg, "run-2", "sess-later", happy().replace(/sess-happy/g, "sess-later"));
  assert.equal(scheduler.maybeSync(), null);
  assert.equal(listSessions(db).length, 1);

  clock += 6_000;
  assert.equal(scheduler.maybeSync().parsed, 1);
  assert.equal(listSessions(db).length, 2);
  assert.deepEqual(errors, []);
});

test("periodic timer rescans without any request", (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  syncSessions(cfg, db);

  const callbacks = [];
  const cleared = [];
  const scheduler = startSessionSync(cfg, db, {
    intervalMs: 5_000,
    setIntervalFn: (fn, ms) => {
      callbacks.push({ fn, ms });
      return { fake: true };
    },
    clearIntervalFn: (timer) => cleared.push(timer),
  });

  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].ms, 5_000);

  putSession(cfg, "run-live", "sess-timer", happy().replace(/sess-happy/g, "sess-timer"));
  callbacks[0].fn();
  assert.equal(listSessions(db).length, 1);
  assert.equal(listSessions(db)[0].sessionId, "sess-timer");

  scheduler.stop();
  assert.deepEqual(cleared, [{ fake: true }]);
});

test("GET /api/overview triggers a sync so new sessions appear live", async (t) => {
  const { cfg } = fresh(t);
  const db = openReviewDb(cfg);
  putSession(cfg, "run-1", "sess-first", happy().replace(/sess-happy/g, "sess-first"));
  syncSessions(cfg, db);

  let clock = 10_000;
  const scheduler = startSessionSync(cfg, db, {
    minGapMs: 1_000,
    intervalMs: 60_000,
    now: () => clock,
  });
  t.after(() => scheduler.stop());

  const app = createServer({ cfg, db, sync: () => scheduler.maybeSync() });
  const addr = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = `http://127.0.0.1:${addr.port}`;

  const first = await fetch(`${base}/api/overview`).then((r) => r.json());
  assert.equal(first.sessions.length, 1);

  // the run finishes after the server is already listening
  putSession(cfg, "run-2", "sess-recent", happy().replace(/sess-happy/g, "sess-recent"));
  clock += 2_000;
  const second = await fetch(`${base}/api/overview`).then((r) => r.json());
  assert.deepEqual(
    second.sessions.map((s) => s.sessionId).sort(),
    ["sess-first", "sess-recent"],
  );
  assert.equal(second.stats.sessions, 2);
});