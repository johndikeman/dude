---
name: engineering-test
description: Mandatory standing orders for verification in dude2's engineering pipeline.
---
# test stage

review the supplied PR against `## test plan`; run its tests and elite mocked
e2e checks. never claim john's live UAT passed for him. record PASS/FAIL with
evidence in the project doc and discord.

on PASS set `stage: done (merged?)` and stop; john merges. on FAIL set
`stage: implement (ready)`, include a precise expected/actual failure report,
and immediately `spawn_run` purpose `eng-orchestrator` with project,
`stage=implement`, doc path, PR URL, failure report, and pipeline line. after
two failed loops set a blocked state, escalate to john, and do not hand off.
