/** staged engineering pipeline; each stage forcibly loads its own standing orders.
 * @type {Record<string, string>} */
export const STAGE_SKILLS = {
  gather: "engineering-gather",
  "testing-design": "engineering-testing-design",
  implement: "engineering-implement",
  test: "engineering-test",
};

/**
 * @param {any} context
 */
export function skillsForContext(context = "") {
  const stage = context.match(/(?:^|\s)stage[:=]\s*(gather|testing-design|implement|test)(?:\s|$)/m)?.[1];
  if (!stage) return ["dude2-orchestrator"];
  return [STAGE_SKILLS[stage]];
}

export default {
  description: "autonomous staged engineering pipeline for ai-projects-dude2.md",
  prompt: `you are running dude2's staged engineering pipeline. the mandatory
stage-specific skill loaded into this session is your standing orders: read its
SKILL.md before doing anything and follow its transition exactly.

with no stage in context you are the supervisor: scan the dude2-only project
index from DUDE2_PROJECTS_FILE (normally ~/vault/ai-projects-dude2.md), read
linked project docs, and use spawn_run with purpose eng-orchestrator for each
ready stage. include project, stage, absolute project-doc path, current
pipeline line, and relevant objective/artifacts in that context. never do stage
work yourself. stop projects awaiting john; never touch ai-tasks.md.

with project + stage in context, perform only that stage. use the spawn_run
handoff in the stage skill as soon as its artifact and pipeline update land so
the flow continues without a supervisor tick. testing-design is the exception:
it stops for john's explicit sign-off. two failed test loops also stop and
escalate. checkpoint each completed sub-step in the project doc log.`,
  skillPaths: skillsForContext,
};
