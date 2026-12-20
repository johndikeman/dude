/**
 * tests for the dude2 wait-function runner. the queue is the source of
 * truth for fired runs, so these tests assert the state rewinds on enqueue,
 * resolves only after a clean queue run, retries after a failure, and keeps
 * session resume args on the queue entry.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { loadConfig } from "./../src/dude2/config.js";
import { openQueue, claimNext, complete, getEntry, peekNext } from "./../src/dude2/queue.js";
import {
  runWaitFunctions,
  listWaitFunctions,
  loadState,
} from "./../src/dude2/wait-runner.js";
import { DEFAULT_SKILL_NAMES } from "./../src/default-skills.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-wait-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = loadConfig({ HOME: root, DUDE2_CONFIG_DIR: path.join(root, "cfg") });
  fs.mkdirSync(cfg.waitFunctionsDir, { recursive: true });
  const db = openQueue(cfg.queueDb);
  t.after(() => db.close());
  return { root, cfg, db };
}

const FLIP_FN = `
export const purpose = null;
export async function check({ state }) {
  if (state === null) return { fire: false, state: { n: 0 } };
  return { fire: true, context: { summary: "changed", n: state.n }, state: { n: state.n + 1 } };
}
`;

const ONESHOT_FN = `
export const purpose = "eng-orchestrator";
export const oneshot = true;
export async function check({ state }) {
  if (state === null) return { fire: false, state: { n: 0 } };
  return {
    fire: true,
    context: "stage: implement",
    sessionFile: "/tmp/session.jsonl",
    state: { n: 1 },
  };
}
`;

const OWNED_FN = `
export const runId = "run-owner01";
export const purpose = null;
export async function check({ state }) {
  if (state === null) return { fire: false, state: { n: 0 } };
  return { fire: true, context: "continue the run that made me", state: { n: 1 } };
}
`;

test("first tick baselines, second tick enqueues and rewinds state", async (t) => {
  const { cfg, db } = fixture(t);
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), FLIP_FN);

  let results = await runWaitFunctions({ cfg, db, invoke: true });
  assert.equal(results[0].fired, false);
  assert.equal(peekNext(db), null);
  assert.deepEqual(loadState(cfg.waitStateFile).flip, { n: 0 });

  results = await runWaitFunctions({ cfg, db, invoke: true });
  assert.equal(results[0].fired, true);
  const entry = peekNext(db);
  assert.ok(entry);
  assert.equal(entry.source, "wait-runner");
  assert.equal(entry.type, "prompt");
  assert.match(entry.context ?? "", /summary: changed/);
  assert.equal(entry.args?.length, 0);

  // the queue owns the event: state is rewound and a pending marker records it
  const state = loadState(cfg.waitStateFile);
  assert.deepEqual(state.flip, { n: 0 });
  assert.equal(state._runner.flip.queueId, entry.id);

  // still pending -> skipped, no duplicate queue row
  results = await runWaitFunctions({ cfg, db, invoke: true });
  assert.equal(results[0].skippedPending, true);
  assert.equal(peekNext(db)?.id, entry.id);
});

test("clean queue completion refreshes state and consumes a one-shot", async (t) => {
  const { cfg, db } = fixture(t);
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), ONESHOT_FN);

  await runWaitFunctions({ cfg, db, invoke: true }); // baseline
  await runWaitFunctions({ cfg, db, invoke: true }); // enqueue
  const entry = claimNext(db);
  assert.ok(entry);
  complete(db, entry.id, `run ${entry.runId ?? "run-x"} exited 0`);

  const results = await runWaitFunctions({ cfg, db, invoke: true });
  assert.equal(results[0].name, "flip");
  assert.equal(results[0].resolved, true);
  assert.equal(results[0].clean, true);
  assert.equal(listWaitFunctions(cfg.waitFunctionsDir).includes("flip"), false);
  assert.equal(loadState(cfg.waitStateFile).flip, undefined);
  assert.equal(loadState(cfg.waitStateFile)._runner.flip, undefined);
});

test("failed queue run clears pending but keeps pre-fire state for retry", async (t) => {
  const { cfg, db } = fixture(t);
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), FLIP_FN);

  await runWaitFunctions({ cfg, db, invoke: true }); // baseline
  await runWaitFunctions({ cfg, db, invoke: true }); // enqueue
  const entry = claimNext(db);
  assert.ok(entry);
  complete(db, entry.id, `run ${entry.runId ?? "run-x"} exited 1`);

  const results = await runWaitFunctions({ cfg, db, invoke: true });
  const retried = results.find((r) => r.fired === true);
  assert.ok(retried, "failed run should be retried in the same tick");
  assert.deepEqual(loadState(cfg.waitStateFile).flip, { n: 0 });
  assert.ok(peekNext(db));
});

test("purpose + sessionFile survive onto the queue entry", async (t) => {
  const { cfg, db } = fixture(t);
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), ONESHOT_FN);

  await runWaitFunctions({ cfg, db, invoke: true });
  await runWaitFunctions({ cfg, db, invoke: true });
  const entry = peekNext(db);
  assert.ok(entry);
  assert.equal(entry.type, "purpose");
  assert.match(entry.context ?? "", /^purpose: eng-orchestrator\nstage: implement$/);
  assert.deepEqual(entry.args, ["--resume-session", "/tmp/session.jsonl"]);
});

test("a wait function can own a run id: the fired run shares it", async (t) => {
  const { cfg, db } = fixture(t);
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), OWNED_FN);

  await runWaitFunctions({ cfg, db, invoke: true }); // baseline
  const results = await runWaitFunctions({ cfg, db, invoke: true }); // enqueue
  const entry = peekNext(db);
  assert.ok(entry);
  assert.equal(entry.runId, "run-owner01");
  assert.equal(results[0].runId, "run-owner01");
  assert.equal(loadState(cfg.waitStateFile)._runner.flip.runId, "run-owner01");
});

test("sessionFile under a run's session dir infers the same run id", async (t) => {
  const { cfg, db } = fixture(t);
  const sessionFile = path.join(cfg.sessionDir, "run-infer01", "session.jsonl");
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, "{}\n");
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), `
export const purpose = null;
export async function check({ state }) {
  if (state === null) return { fire: false, state: { n: 0 } };
  return { fire: true, context: "resume my run", sessionFile: ${JSON.stringify(sessionFile)}, state: { n: 1 } };
}
`);

  await runWaitFunctions({ cfg, db, invoke: true }); // baseline
  await runWaitFunctions({ cfg, db, invoke: true }); // enqueue
  const entry = peekNext(db);
  assert.ok(entry);
  assert.equal(entry.runId, "run-infer01");
  assert.deepEqual(entry.args, ["--resume-session", sessionFile]);
});

test("runId returned from check wins over the module export", async (t) => {
  const { cfg, db } = fixture(t);
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), `
export const runId = "run-static01";
export async function check({ state }) {
  if (state === null) return { fire: false, state: { n: 0 } };
  return { fire: true, runId: "run-result01", context: "x", state: { n: 1 } };
}
`);

  await runWaitFunctions({ cfg, db, invoke: true });
  await runWaitFunctions({ cfg, db, invoke: true });
  assert.equal(peekNext(db)?.runId, "run-result01");
});

test("check-only persists state but never enqueues", async (t) => {
  const { cfg, db } = fixture(t);
  fs.writeFileSync(path.join(cfg.waitFunctionsDir, "flip.js"), FLIP_FN);

  await runWaitFunctions({ cfg, db, invoke: false });
  const results = await runWaitFunctions({ cfg, db, invoke: false });
  assert.equal(results[0].fired, true);
  assert.equal(peekNext(db), null);
});

test("wait-functions is an always-on skill", () => {
  assert.ok(DEFAULT_SKILL_NAMES.includes("wait-functions"));
  const file = path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".pi/skills/wait-functions/SKILL.md");
  assert.ok(fs.existsSync(file));
  assert.match(fs.readFileSync(file, "utf8"), /queue row persists the runId/);
});
