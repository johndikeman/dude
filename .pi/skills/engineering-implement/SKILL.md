---
name: engineering-implement
description: Mandatory standing orders for implementation in dude2's engineering pipeline.
---
# implement stage

consume only the objective, `## design`, and `## test plan`. pull fresh main,
make a feature branch, implement the smallest coherent diff, write and run the
planned tests, commit, push, and open a PR. checkpoint after each sub-step.

on success set `stage: test (ready)` with the PR URL and immediately call
`spawn_run` with `purpose: "eng-orchestrator"` and context containing project,
`stage=test`, absolute project-doc path, pipeline line, PR URL, design/test-plan
location, and exact test commands. post the PR via `discord_send` and stop.
if blocked, escalate instead of manufacturing a handoff.
