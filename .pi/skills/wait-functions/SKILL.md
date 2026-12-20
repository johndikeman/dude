---
name: wait-functions
description: Build dude2 wait functions that wake a future run on an external event, with persistent state and pi session continuity.
---

# wait functions: waking a future version of yourself

you only run when something wakes you. wait functions are how you arrange for a
future run to be triggered by an outside event (a PR update, a deploy, a file
change, a cron job) without burning tokens on empty scheduled cycles.

dude2 runs wait functions inside the dispatcher. when one fires, the run is
enqueued like any other dude2 input: it gets a workspace slot, pi session dir,
queue row, discord thread, logging and lock. it is not a separate child process
bolted onto a timer. if the wait belongs to an existing run, the fired run
reuses that runId instead of minting a new one.

## where things live

- runner: `src/dude2/wait-runner.js`.
- dispatcher: `src/dude2/dispatcher.js` checks functions every 15 minutes by
  default (`DUDE2_WAIT_INTERVAL_MS`). the dispatcher owns the timer.
- your functions dir: `$DUDE2_CONFIG_DIR/wait-functions.d/` (normally
  `~/.config/dude2/wait-functions.d/`). drop a `.js` file there and it is live
  on the next tick. the file name is the function name.
- state cache: `$DUDE2_CONFIG_DIR/wait-state.json` (`DUDE2_WAIT_STATE_FILE`).
- disable it: `DUDE2_WAIT_FUNCTIONS_ENABLED=0`. change the cadence:
  `DUDE2_WAIT_INTERVAL_MS=...`.

there is no separate `dude2-wait.timer` and no v1 wait-runner in the dude2
path. the dispatcher loop is the system.

## the contract

a wait function is a nodejs module:

```js
// optional. null = main agent. a string = --purpose <name>.
// defaults to the file name, same as v1.
export const purpose = null;

// optional. delete the file after its first clean fire.
export const oneshot = true;

// optional. extra CLI flags appended to the run.
export const args = [];

// optional. if this wait was created by a run, name that run here (use the
// literal id, not process.env at check time). the fired run reuses it.
export const runId = "run-abc12345";

// state is whatever you returned as `state` last tick, or null on first run.
export async function check({ state }) {
  return {
    fire: true,                         // enqueue a run now?
    context: "why you were woken",      // string, object of key: value, or array
    state: "anything-json-able",        // cached for the next tick
    // optional: resume this existing pi session (absolute path). a path under
    // sessions/<runId>/ automatically makes the fired run share that runId.
    sessionFile: "/home/ubuntu/.config/dude2/sessions/run-abc/....jsonl",
    // optional. same effect as the module export; useful when a check decides
    // which run it belongs to dynamically. wins over the module export.
    runId: "run-abc12345",
  };
}
```

rules:

- first run must store a baseline and return `fire: false`. no state yet means
  nothing to diff against, so do not fire.
- keep `check()` cheap. read a file, call `gh api`, compare a hash. do not run
  a long job inside the check; the next tick is 15 minutes away and the
  dispatcher should stay responsive.
- state must be json-serializable and cheap to compare. diff against your own
  last state, not a hardcoded "last time" guess.
- context can be an object, for example `{ summary: "PR #12 merged", pr: 12,
  repo: "johndikeman/dotfiles" }`. it is flattened to `key: value` lines and
  handed to the run. use it so the woken run does not need a discovery pass.
- `purpose = null` wakes the main agent. any other value wakes that purpose.
  the queue entry is `type: purpose` when `purpose` is set.

## how a fired run hooks into session persistence

the wait runner never spawns the agent itself. it calls `enqueue()` and the
dispatcher's normal path takes over:

- the fired run reuses the wait function's run id when it has one (returned
  `runId`, exported `runId`, or inferred from a `sessionFile` under
  `$DUDE2_SESSION_DIR/<runId>/`). otherwise a new runId is created. a workspace
  slot is reserved and the pi session stays under `$DUDE2_SESSION_DIR/<runId>/`.
- the queue row persists the runId and channel/thread, so a reply in the run's
  thread re-prompts the same pi session after a restart.
- logs, registry entries, replies and presence are the same as any other run.
- return `sessionFile` from `check()` if the run should resume an existing pi
  session. the runner adds `--resume-session <file>` to the queue args. if the
  file lives under a run's session dir, the fired run also shares that run's
  id, so the queue row, thread, reviewer lineage and session all agree.
- if the run is killed before it finishes, dispatch recovery still uses the
  normal interrupted breadcrumb/session machinery. do not build a second resume
  path inside a wait function.

state is also persistent, but tied to the queue run:

1. `check()` fires. the runner saves the new state, then enqueues the run.
2. the runner rewinds the function's state to its pre-fire value and writes a
   `_runner` pending record containing the queue id and whether it was a
   one-shot.
3. while that queue entry is `pending` or `running`, the function is skipped.
   the event is owned by the queue, not by the wait cache.
4. when the queue entry is `done` with a clean `exited 0` result, the runner
   re-runs `check()` to re-baseline the state (so the run's own writes do not
   self-trigger) and, for a one-shot, deletes the function and its state.
5. if the run failed, was lock-skipped, or vanished, the pending record is
   cleared but the pre-fire state is kept. the next tick fires it again. this is
   deliberate retry semantics.

## testing before shipping

test against a temp config/queue so you never enqueue a real run:

```bash
tmp=$(mktemp -d)
mkdir -p "$tmp/wait-functions.d"
cp your-function.js "$tmp/wait-functions.d/your-name.js"
DUDE2_CONFIG_DIR="$tmp" \
DUDE2_QUEUE_DB="$tmp/queue.db" \
DUDE2_WAIT_STATE_FILE="$tmp/wait-state.json" \
DUDE2_WAIT_FUNCTIONS_DIR="$tmp/wait-functions.d" \
dude2-wait --check-only
```

`--check-only` runs the checks and persists state but never enqueues a run.
run it twice: the first pass baselines, the second should fire if the watched
thing changed. also test the boring path: unchanged state must not fire.

to test the full path, run `dude2-wait` without `--check-only` against the temp
queue, then inspect the queue row and state file. delete the temp dir when done.

## recipes

### wake on a PR update or merge

```js
import { execSync } from "child_process";
const PR = 12, REPO = "johndikeman/dotfiles";
export const purpose = null;
export async function check({ state }) {
  const j = JSON.parse(execSync(
    `gh pr view ${PR} --repo ${REPO} --json state,headRefOid,title`,
    { encoding: "utf8" }));
  const sig = `${j.state}:${j.headRefOid}`;
  if (state?.sig === sig) return { fire: false, state };
  const first = state == null;
  return {
    fire: !first,
    context: first ? null : {
      summary: `PR #${PR} (${j.title}) is now ${j.state} at ${j.headRefOid}`,
      repo: REPO, pr: PR,
    },
    state: { sig },
  };
}
```

do not export `oneshot` if you want later updates to fire too.

### wake once when a deploy or CI run finishes

```js
import { execSync } from "child_process";
const REPO = "johndikeman/dotfiles";
export const purpose = null;
export const oneshot = true;
export async function check({ state }) {
  const run = JSON.parse(execSync(
    `gh run list --repo ${REPO} --limit 1 --json databaseId,status,conclusion,headSha,workflowName`,
    { encoding: "utf8" }))[0];
  if (state?.id === run.databaseId) return { fire: false, state };
  const first = state == null;
  return {
    fire: !first && run.status === "completed",
    context: first ? null : {
      summary: `${run.workflowName} run ${run.databaseId} finished: ${run.conclusion}`,
      repo: REPO, run: run.databaseId,
    },
    state: { id: run.databaseId },
  };
}
```

### resume the current session after an external event

if a future run should continue this exact conversation, pass this session file
back from `check()`. find it from the run's env or use the newest jsonl under
`$DUDE2_SESSION_DIR/<your runId>/`. the fired run then shares your runId too.
if you want the link but not a transcript resume, export the literal
`runId = "run-..."` from the wait function instead.

## gotchas

- first run is always a baseline. if you want an immediate action, do it now
  and let the wait handle the follow-up.
- do not leave one-shots watching something that may never change. they are
  cheap files, but review `wait-functions.d/` occasionally.
- do not put secrets in functions. read them from env or 1password.
- do not create functions that fire every tick on purpose. that is a scheduled
  run with extra steps.
- if you delete or rename a wait function, also clean its `wait-state.json`
  entry and any `_runner` pending record. `dude2-wait --check-only` is a safe
  way to see what is currently live.
