# AGENTS.md — dude architecture + self-update guide

read this before changing the agent. lowercase, semi-informal docs; keep vault
indexes tiny and put history in task/project docs.

## what dude is now

dude is one dispatcher-centric, multi-agent service. the former dude/dude2
parallel deployment is gone: `services.dude-agent` runs `dude-dispatch`, and
there is no legacy discord watcher or separate wait service. wait functions are
checked by the dispatcher itself on a 15-minute loop. the per-run wrapper still
reuses `src/index.js` for pi sessions and its proven hardening (loop breaker,
empty-response retry, stall watchdog, crash guard, runtime cap).

repos:
- `johndikeman/dude` — agent, dispatcher, skills, home-manager module
- `johndikeman/dotfiles`, branch `vps_nix` — machine config; push auto-deploys
- workspace `/home/ubuntu/dude2-workspace`; vault `/home/ubuntu/vault`

## request lifecycle

1. discord, a vault watcher, a schedule, or `spawn_run` normalizes input into
   the sqlite queue (`src/dude2/queue.js`).
2. `src/dude2/dispatcher.js` claims work, enforces the concurrency cap,
   registers the run, and starts a child through `run-executor.js`.
3. every discord prompt gets its own thread, and every other run (file-watch,
   schedule, resume, api) gets a fresh seeded thread too — engineering keeps
   one stable thread per project across its stages. thread follow-ups resume
   the same run id; child runs inherit the thread. typing refreshes every 8
   seconds from spawn until exit. replies are files consumed by the dispatcher,
   never a second discord client inside the run.
4. the run gets isolated pi sessions plus `discord_send`, `spawn_run`,
   `discord_presence`, `op_read`, and `session_query` from
   `src/dude2/api-extension.js`.
5. exit updates queue/registry/log state and stops typing. unified sourced logs
   live in per-run jsonl + the sqlite log index.

## vault triggers

`src/dude2/file-watcher.js` polls every 5s but only enqueues after the checklist
hash has stayed unchanged for 7 minutes. first sight establishes a baseline;
another edit restarts the quiet period. no separate wait-runner service remains.

- `dude2-tasks.md` → normal dude2 task run
- `ai-projects-dude2.md` → `eng-orchestrator` supervisor

both indexes are deliberately separate from v1's `ai-tasks.md` and
`ai-projects.md`, so the two runtimes never process the same checklist.

## wait functions

`src/dude2/wait-runner.js` checks user-authored modules in
`$DUDE2_CONFIG_DIR/wait-functions.d/` every 15 minutes (`DUDE2_WAIT_INTERVAL_MS`).
a fired function calls `enqueue()` — it never spawns an agent directly — so the
run gets a workspace, pi session, queue row, thread and logs. a wait function
that belongs to a run (returns/exports `runId`, or returns a `sessionFile` under
that run's session dir) makes the fired run reuse that id; otherwise it gets a
fresh runId. the queue row is the source of truth for completion: a clean
`exited 0` re-baselines the function state (and consumes a one-shot), while
failure keeps the pre-fire state so the event retries. returning `sessionFile`
from `check()` adds `--resume-session` so the new run continues an existing pi
session. state and
drop dir are in `PATH_SPECS` (`DUDE2_WAIT_STATE_FILE`, `DUDE2_WAIT_FUNCTIONS_DIR`).
the `wait-functions` skill is in the always-on skill list.

## engineering pipeline

`src/purposes/eng-orchestrator.js` selects a mandatory skill from context:

- `engineering-gather`
- `engineering-testing-design`
- `engineering-implement`
- `engineering-test`
- supervisor mode: `dude2-orchestrator`

each stage performs its artifact, updates the project doc, then calls
`spawn_run` with purpose `eng-orchestrator` and the next stage's full context.
gather → testing-design; implement → test; failed test → implement.
testing-design stops for explicit john sign-off; pass stops at done; two failed
loops stop and escalate. children receive only the supplied context, so include
project, stage, absolute doc path, pipeline line, PR/artifact paths, and test
commands. never use pending-stage.json, hand-written systemd-run, or the removed
`engineering-task` skill.

## session reviewer

`src/dude2/reviewer/` is the phone-first replacement for langfuse: a node
stdlib http server + sqlite + static SPA that reads pi session jsonl directly.
it never writes session files. run it with `dude2-reviewer` (or the
`dude2-reviewer.service` user unit from `nix/dude-agent.nix`); it binds
`127.0.0.1:4723` and is exposed over the tailnet with `tailscale serve`, never
funnel. `DUDE2_REVIEW_DB` is the mutable store (`~/.config/dude2/review/review.db`)
and is in `PATH_SPECS`; `DUDE2_REVIEW_EXTRA_SESSION_DIRS` is a colon list of
read-only extra roots. v1 import is ON by default (labeled `v1` in the UI) for
`~/.config/dude/sessions`; set the env var empty to disable it.

review metadata: whole-session 1-10 + notes + "mark reviewed" is separate from
per-item (turn/tool call) annotations. the list has a `compare` model picker
that re-prices each session's token mix against a static snapshot of top-tier
openrouter rates (`reviewer/pricing.js`); the session view breaks out all of
them. missing cache rates fall back to the input rate, so estimates err high. the SPA is vertical snap cards with
swipe-right annotation, keyboard fallbacks, and a GSAP juice pass that honors
`prefers-reduced-motion` / `?juice=off` (vendored locally, no CDN/npm).

## session lineage contract

spawned runs carry real lineage, not inferred guesses:

- `spawn_run` writes `parentRunId` (the calling `DUDE2_RUN_ID`) into the queue drop;
  `queue.parent_run_id` persists it and the dispatcher passes it through.
- `run-executor.js` sets `DUDE2_PARENT_RUN_ID` and, when resolvable,
  `DUDE2_PARENT_SESSION` (newest jsonl in `sessions/<parentRunId>/`).
- `src/index.js` calls `SessionManager.create(cwd, dir, sessionCreateOptions(env))`,
  so the child pi session header carries `parentSession`.
- `logs/index.db` `runs` gains `parent_run_id` / `parent_session_id`; the reviewer
  prefers the header path and falls back to the run record.

## state-path rule (hard requirement)

every mutable path is in `PATH_SPECS` in `src/dude2/config.js`, env-overridable,
and declared in `nix/dude-agent.nix`. when adding a path, change all three and
extend `test/dude2-config.js`. do not hide a path in a tool or skill.

the module explicitly declares queue/registry/log/session roots, the reviewer
db/port/token/extra roots, watcher state, wait state/functions dir, last-run
result, discord map, reply/queue/presence drops, export dir, obsidian vault,
task index, and dude2-only project index. it also owns scheduled purpose timers
and continuous obsidian sync. legacy wait-state sync extensions are not installed
by the primary module.

## development + deployment

1. fetch and branch from fresh `origin/main`; integrate relevant target-branch
   work without replacing main with stale code.
2. add focused unit/e2e tests. run `node --test test/dude2-*.js` plus affected
   root suites and `node --check` on changed entrypoints.
3. run `/nix/var/nix/profiles/default/bin/nix flake check --no-build`.
4. PR to main. CI bumps dotfiles' `dude` input; do not manually duplicate that
   revision bump. dotfiles pushes deploy via deploy-rs.
5. primary service verification: `systemctl --user status dude-dispatch` and
   `journalctl --user -u dude-dispatch`. old `dude-agent-watch`, `dude-wait`,
   `dude2-dispatch`, and `dude2-wait` units should be stopped/disabled during
   cutover.

mocked e2e is `nix run .#e2e` or `node --test test/dude2-e2e.js`. it uses real
child processes and fake model/discord boundaries; prefer a few sharp assertions
on observable behavior over piles of fixture scripts.

## debugging

- dispatcher log: `$DUDE2_LOG_DIR/dispatcher.log`
- unified run logs: `$DUDE2_LOG_DIR/runs/<runId>.jsonl`
- queue: `$DUDE2_QUEUE_DB`; registry: `$DUDE2_AGENTS_STATE_FILE`
- watcher: `$DUDE2_WATCH_STATE_FILE`
- sessions: `$DUDE2_SESSION_DIR/<runId>/`
- workspaces: `$DUDE2_WORKSPACES_DIR/<slot>` (per-run pool, reserved in queue.db)
- cut-ins: `$DUDE2_CONFIG_DIR/api/cut-in/<runId>/` (discord follow-ups for live runs)

do not clear locks while their process is alive. spawned runs (DUDE2_RUN_ID set)
use a per-run agent lock; manual/v1 runs keep the global lock. dispatcher
concurrency does not make it safe to mutate the same git checkout concurrently;
stage runs must use independent branches/worktrees where appropriate.

## desktop + android client (dude2)

- `desktop/` is a tauri 2 workspace: vanilla html/css/js + vendored GSAP and
  Cartograph in `desktop/ui/`, rust command/core modules in
  `desktop/src-tauri/src/`.
- `src/dude2/desktop/` is the loopback query bridge (`bridge.js`, `quick.js`,
  `cli.js`). quick enqueues a normal dispatcher prompt (discord parity) and
  streams `sessions/<runId>/` jsonl; `/api/full` only returns the same run id.
- reviewer adds `title` + `lastUsedAt` additively (ordering is
  `endedAt || mtime`; annotations never reorder). titles use the mega-cheap
  `desktopTitleModel`, cached once, with prompt/id fallback.
- every runtime knob is a nix option: `programs.dude2Desktop` and
  `services.dude2-agent.desktopBridge`; the app reads one generated
  `config.json`. never hand-edit app config on the target machine.
- build/test:
  `nix build .#dude2-desktop`, `nix build .#dude2-android`,
  `node --test test/test_desktop_*.js`,
  `(cd desktop/src-tauri && cargo test)`.
- deployment wiring lives in dotfiles: `vps_nix` adds the Caddy `/desk/*`
  route and enables the bridge; `nixos-desktop` imports the module and adds
  `require("dude2")` to `nix/main.lua`. snippets in `desktop/DEPLOYMENT.md`.
