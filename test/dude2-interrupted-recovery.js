/**
 * tests for interrupted-run recovery: stale registry reconciliation +
 * breadcrumb resume (src/dude2/dispatcher.js recoverInterrupted,
 * src/dude2/registry.js reconcileStaleRuns).
 *
 * incident 2026-11-29: a deploy SIGTERM'd the dispatcher cgroup mid-run;
 * the new dispatcher found agents-state.json still saying "running" for a
 * dead run (presence stuck on run-ea85f879 for 6h) and never consumed
 * the interrupted.json breadcrumb (v1's resume one-shot is inert under
 * dude2 — no wait-function loop), so the interrupted stage was lost.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {
  registerRun,
  reconcileStaleRuns,
  readState,
  listRunning,
} from "./../src/dude2/registry.js";
import { recoverInterrupted } from "./../src/dude2/dispatcher.js";
import { openQueue, enqueue, peekNext, claimNext, attachRun, getEntry } from "./../src/dude2/queue.js";
import { writeBreadcrumb, RESUME_ONESHOT_NAME, resolveResumeTarget, planResume } from "./../src/interrupted.js";

function tmpState() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec-")), "agents-state.json");
}
function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec-")), "queue.db");
}

test("queue entries carry args through enqueue/claim/shape", () => {
  const db = openQueue(tmpDb());
  const { id } = enqueue(db, {
    source: "file-drop",
    type: "prompt",
    context: "resume it",
    args: ["--resume-interrupted"],
  });
  const claimed = claimNext(db);
  assert.deepEqual(claimed.args, ["--resume-interrupted"]);
  assert.equal(claimed.id, id);
  // legacy rows without args default to []
  enqueue(db, { source: "discord", context: "x" });
  assert.deepEqual(claimNext(db).args, []);
});

test("buildRunInvocation appends entry args to the agent command line", async () => {
  const { buildRunInvocation } = await import("./../src/dude2/run-executor.js");
  const cfg = {
    configDir: "/tmp/cfg", workspace: "/tmp/ws", sessionDir: "/tmp/sess",
    obsidianDir: "/tmp/vault", model: "m", modelProvider: "p",
    fallbackModel: null, fallbackModelProvider: null, maxRuntimeMs: 1000,
    logDir: "/tmp/log",
  };
  const inv = buildRunInvocation(cfg, {
    runId: "run-x", type: "prompt", context: "finish it", args: ["--resume-interrupted"],
  });
  assert.ok(inv.args.includes("--resume-interrupted"));
});

test("reconcileStaleRuns: dead/null-pid entries marked failed, live pids untouched", () => {
  const f = tmpState();
  registerRun(f, { runId: "run-dead", pid: null }); // old shape: no pid recorded
  registerRun(f, { runId: "run-live", pid: 1 });
  registerRun(f, { runId: "run-gone", pid: 99999 });

  const n = reconcileStaleRuns(f, { isAlive: (pid) => pid === 1 });
  assert.equal(n, 2); // run-dead + run-gone
  const state = readState(f);
  const byId = Object.fromEntries(state.runs.map((r) => [r.runId, r]));
  assert.equal(byId["run-dead"].status, "failed");
  assert.match(byId["run-dead"].note, /interrupted/);
  assert.equal(byId["run-gone"].status, "failed");
  assert.equal(byId["run-live"].status, "running");
  assert.equal(listRunning(f).length, 1);
});

test("recoverInterrupted: reconciles stale runs, enqueues resume, clears breadcrumb, retires oneshot", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec2-"));
  const config = {
    configDir: dir,
    agentsStateFile: path.join(dir, "agents-state.json"),
  };
  // a stale registry entry (the incident shape: dead run, no pid)
  registerRun(config.agentsStateFile, { runId: "run-dead-old", pid: null });
  // breadcrumb + inert v1 one-shot
  writeBreadcrumb({ reason: "SIGTERM", sessionFile: "/tmp/sess/x.jsonl", runId: "run-interrupted01", configDir: dir });
  const wfDir = path.join(dir, "wait-functions.d");
  fs.mkdirSync(wfDir, { recursive: true });
  const oneshot = path.join(wfDir, `${RESUME_ONESHOT_NAME}.js`);
  fs.writeFileSync(oneshot, "// stale v1 oneshot");

  const db = openQueue(tmpDb());
  const logs = [];
  recoverInterrupted({ config, db, log: (s, m) => logs.push(`${s}: ${m}`) });

  // 1. presence unstuck
  const state = readState(config.agentsStateFile);
  assert.equal(state.runs[0].status, "failed");
  assert.match(state.runs[0].note, /interrupted/);
  assert.equal(listRunning(config.agentsStateFile).length, 0);

  // 2. resume enqueued with the flag AND the session file: the dispatcher
  // clears the breadcrumb, so the child cannot rely on re-reading it.
  const next = peekNext(db);
  assert.ok(next, "resume entry enqueued");
  assert.ok(next.args.includes("--resume-interrupted"));
  assert.equal(
    next.args[next.args.indexOf("--resume-session") + 1],
    "/tmp/sess/x.jsonl",
  );
  assert.ok(next.args.includes("--resume-ts"));
  assert.equal(next.runId, "run-interrupted01", "resume shares the interrupted run's id");
  assert.match(next.context, /interrupted/i);
  assert.equal(fs.existsSync(path.join(dir, "interrupted.json")), false);

  // 3. inert v1 oneshot retired
  assert.equal(fs.existsSync(oneshot), false);
});

test("recoverInterrupted: no breadcrumb is a clean no-op", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec3-"));
  const config = {
    configDir: dir,
    agentsStateFile: path.join(dir, "agents-state.json"),
  };
  const db = openQueue(tmpDb());
  recoverInterrupted({ config, db, log: () => {} });
  assert.equal(peekNext(db), null);
});

test("resolveResumeTarget: explicit --resume-session wins over the breadcrumb", () => {
  const target = resolveResumeTarget({
    argv: ["node", "index.js", "--resume-interrupted", "--resume-session", "/tmp/explicit.jsonl", "--resume-ts", "2026-11-29T23:01:26.189Z"],
    breadcrumb: { sessionFile: "/tmp/from-breadcrumb.jsonl", ts: "2026-01-01T00:00:00Z" },
    exists: () => true,
  });
  assert.deepEqual(target, { sessionFile: "/tmp/explicit.jsonl", ts: "2026-01-01T00:00:00Z" });
});

test("resolveResumeTarget: falls back to the breadcrumb and its ts", () => {
  const target = resolveResumeTarget({
    argv: ["node", "index.js", "--resume-interrupted"],
    breadcrumb: { sessionFile: "/tmp/from-breadcrumb.jsonl", ts: "2026-01-01T00:00:00Z" },
    exists: () => true,
  });
  assert.deepEqual(target, { sessionFile: "/tmp/from-breadcrumb.jsonl", ts: "2026-01-01T00:00:00Z" });
});

test("resolveResumeTarget: returns null when the named file is gone", () => {
  assert.equal(resolveResumeTarget({
    argv: ["node", "index.js", "--resume-interrupted", "--resume-session", "/tmp/gone.jsonl"],
    breadcrumb: null,
    exists: () => false,
  }), null);
});

test("planResume: bare --resume-session resumes without treating it as SIGTERM recovery", () => {
  const plan = planResume({
    argv: ["node", "index.js", "--once", "--resume-session", "/tmp/followup.jsonl"],
    breadcrumb: { sessionFile: "/tmp/other.jsonl", ts: "2026-01-01T00:00:00Z" },
    exists: (f) => f === "/tmp/followup.jsonl",
  });
  assert.equal(plan.wanted, true);
  assert.equal(plan.interrupted, false);
  assert.equal(plan.consumeBreadcrumb, false);
  assert.equal(plan.target.sessionFile, "/tmp/followup.jsonl");
});

test("planResume: --resume-interrupted falls back to breadcrumb and consumes it", () => {
  const plan = planResume({
    argv: ["node", "index.js", "--resume-interrupted"],
    breadcrumb: { sessionFile: "/tmp/interrupted.jsonl", ts: "2026-01-01T00:00:00Z" },
    exists: (f) => f === "/tmp/interrupted.jsonl",
  });
  assert.equal(plan.wanted, true);
  assert.equal(plan.interrupted, true);
  assert.equal(plan.consumeBreadcrumb, true);
  assert.deepEqual(plan.target, { sessionFile: "/tmp/interrupted.jsonl", ts: "2026-01-01T00:00:00Z" });
});

test("planResume: no resume flags is a no-op; missing bare session still wanted but null target", () => {
  const none = planResume({
    argv: ["node", "index.js", "--once"],
    breadcrumb: { sessionFile: "/tmp/interrupted.jsonl" },
    exists: () => true,
  });
  assert.deepEqual(none, { wanted: false, interrupted: false, consumeBreadcrumb: false, target: null });
  const gone = planResume({
    argv: ["node", "index.js", "--resume-session", "/tmp/gone.jsonl"],
    breadcrumb: { sessionFile: "/tmp/interrupted.jsonl" },
    exists: () => false,
  });
  assert.equal(gone.wanted, true);
  assert.equal(gone.target, null);
  assert.equal(gone.consumeBreadcrumb, false);
});

test("recoverInterrupted: a second restart reuses the running resume + its thread", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec5-"));
  const config = {
    configDir: dir,
    agentsStateFile: path.join(dir, "agents-state.json"),
  };
  const db = openQueue(tmpDb());
  const sessionFile = "/tmp/sess/interrupted.jsonl";
  const channelId = "original-thread";

  writeBreadcrumb({ reason: "SIGTERM", sessionFile, channelId, configDir: dir });
  recoverInterrupted({ config, db, log: () => {} });
  const first = peekNext(db);
  assert.equal(first.channelId, channelId, "resume reuses the interrupted run's thread");

  // simulate the first resume starting, then being killed by the second
  // service restart (same session writes another breadcrumb)
  claimNext(db);
  attachRun(db, first.id, "run-resume-1");
  registerRun(config.agentsStateFile, { runId: "run-resume-1", pid: null });
  writeBreadcrumb({ reason: "SIGTERM", sessionFile, channelId, configDir: dir });

  recoverInterrupted({ config, db, log: () => {} });

  const rows = db.prepare("SELECT * FROM queue WHERE trigger_text = ?").all("resume after interrupted run");
  assert.equal(rows.length, 1, "no duplicate resume entry");
  const again = peekNext(db);
  assert.equal(again.id, first.id, "the same queue entry is retried");
  assert.equal(again.channelId, channelId, "its thread is preserved");
  assert.equal(again.status, "pending");
});

test("recoverInterrupted: an already-live resume is left alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec6-"));
  const config = {
    configDir: dir,
    agentsStateFile: path.join(dir, "agents-state.json"),
  };
  const db = openQueue(tmpDb());
  const sessionFile = "/tmp/sess/live.jsonl";
  writeBreadcrumb({ reason: "SIGTERM", sessionFile, configDir: dir });
  recoverInterrupted({ config, db, log: () => {} });
  const first = peekNext(db);
  claimNext(db);
  attachRun(db, first.id, "run-resume-live");
  registerRun(config.agentsStateFile, { runId: "run-resume-live", pid: process.pid });
  writeBreadcrumb({ reason: "SIGTERM", sessionFile, configDir: dir });

  recoverInterrupted({ config, db, log: () => {} });

  assert.equal(peekNext(db), null, "live resume is not requeued");
  const rows = db.prepare("SELECT * FROM queue WHERE trigger_text = ?").all("resume after interrupted run");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "running");
});

test("recoverInterrupted: repeated startup with the same breadcrumb dedupes the resume", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec4-"));
  const config = {
    configDir: dir,
    agentsStateFile: path.join(dir, "agents-state.json"),
  };
  const db = openQueue(tmpDb());
  writeBreadcrumb({ reason: "SIGTERM", sessionFile: "/tmp/sess/same.jsonl", configDir: dir });
  recoverInterrupted({ config, db, log: () => {} });
  const first = peekNext(db);
  // simulate another dispatcher restart before the resume ran: the
  // breadcrumb is gone, so re-write the same one and recover again
  writeBreadcrumb({ reason: "SIGTERM", sessionFile: "/tmp/sess/same.jsonl", configDir: dir });
  recoverInterrupted({ config, db, log: () => {} });
  const again = peekNext(db);
  assert.equal(again.id, first.id);
});


test("recoverInterrupted: two agents killed at the same instant both get resumed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-rec-multi-"));
  const config = {
    configDir: dir,
    agentsStateFile: path.join(dir, "agents-state.json"),
  };
  const db = openQueue(tmpDb());
  registerRun(config.agentsStateFile, { runId: "run-old-a", pid: null });
  registerRun(config.agentsStateFile, { runId: "run-old-b", pid: null });

  // two already-claimed queue rows, both left `running` by the kill
  const a = enqueue(db, { source: "discord", context: "a", runId: "run-old-a" });
  claimNext(db);
  attachRun(db, a.id, "run-old-a");
  const b = enqueue(db, { source: "discord", context: "b", runId: "run-old-b" });
  claimNext(db);
  attachRun(db, b.id, "run-old-b");

  // both processes wrote their own breadcrumb (the real incident wrote to
  // one shared file, so the desktop run erased the gambling run)
  writeBreadcrumb({ reason: "SIGTERM", sessionFile: "/tmp/sess/a.jsonl", runId: "run-old-a", configDir: dir });
  writeBreadcrumb({ reason: "SIGTERM", sessionFile: "/tmp/sess/b.jsonl", runId: "run-old-b", configDir: dir });

  const logs = [];
  recoverInterrupted({ config, db, log: (s, m) => logs.push(`${s}: ${m}`) });

  // dead rows are not left stuck in `running`
  assert.equal(getEntry(db, a.id).status, "failed");
  assert.equal(getEntry(db, b.id).status, "failed");
  assert.match(getEntry(db, a.id).result, /orphaned/);

  // one resume per interrupted session, with explicit session + run id
  const resumes = db.prepare("SELECT * FROM queue WHERE trigger_text = ? ORDER BY id").all("resume after interrupted run");
  assert.equal(resumes.length, 2);
  const sessions = resumes.map((r) => {
    const args = JSON.parse(r.args);
    return args[args.indexOf("--resume-session") + 1];
  }).sort();
  assert.deepEqual(sessions, ["/tmp/sess/a.jsonl", "/tmp/sess/b.jsonl"]);
  assert.deepEqual(new Set(resumes.map((r) => r.run_id)), new Set(["run-old-a", "run-old-b"]));
  assert.ok(logs.some((l) => /failed 2 orphaned running queue rows/.test(l)));
  assert.ok(logs.some((l) => /enqueued resume/.test(l)));
});
