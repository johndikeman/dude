---
name: dude2-orchestrator
description: Supervisor orders for dude2's autonomous per-stage engineering pipeline.
---
# dude2 orchestrator supervisor

scan only `DUDE2_PROJECTS_FILE` (normally `~/vault/ai-projects-dude2.md`), never
v1's `ai-projects.md`. each linked project doc owns its pipeline state. spawn at
most one run per ready project using `spawn_run` with purpose
`eng-orchestrator`; overshare project, stage, absolute doc path, current pipeline
line, and critical artifacts because the child receives only that context.

stage runs load their own mandatory skill: engineering-gather,
engineering-testing-design, engineering-implement, or engineering-test. gather,
implement, and failed test runs hand off directly through `spawn_run`; do not
redispatch a stage already handed off. testing-design awaits john's explicit
sign-off. two failed test loops, blocking questions, money/prod changes, and
scope expansion stop and escalate. keep the index tiny and never touch
ai-tasks.md or v1 pending-stage files.
