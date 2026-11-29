---
name: engineering-gather
description: Mandatory standing orders for the gather stage of dude2's engineering pipeline.
---
# gather stage

read the supplied project doc and objective. research the actual code and
state; write `## design` with problem, constraints, approach, user stories,
file/function-level implementation plan, acceptance criteria, and unknowns.
checkpoint progress in `## log / history`. ask only truly blocking questions.

when the design is complete, set `stage: testing-design (ready)` and immediately
call `spawn_run` with `purpose: "eng-orchestrator"` and context containing the
same project, `stage=testing-design`, absolute project-doc path, updated
pipeline line, objective, and design. then send a short discord summary and
stop. this handoff is mandatory: do not wait for a supervisor.
