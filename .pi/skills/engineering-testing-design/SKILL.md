---
name: engineering-testing-design
description: Mandatory standing orders for testing-design in dude2's engineering pipeline.
---
# testing-design stage

read only the objective and `## design`. write `## test plan` mapping every
acceptance criterion to a unit test, a few elite mocked e2e assertions, or
explicit live UAT steps for john. include concrete user-acceptance steps.

set `stage: testing-design (awaiting sign-off)`, post the plan summary and a
clear approval request via `discord_send`, then STOP. do not spawn implement
until john explicitly signs off. after sign-off, the supervisor will spawn the
implement stage from the updated project index/doc.
