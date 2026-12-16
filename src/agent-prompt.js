/**
 * Agent prompt builder.
 *
 * The full prompt (used for scheduled / discord / wait-fired main-agent
 * runs) carries the whole task-processing workflow. Purpose runs
 * don't need that: they historically inherited it and wasted the first
 * minutes of every cycle on task triage, deploy verification and logging
 * to the task file (which even re-triggered the wait runner).
 *
 * Purposes can opt into a trimmed base prompt via `trimBasePrompt: true`
 * in their purpose module. Trimmed = identity, date, environment access,
 * tone, the purpose prompt itself and any wait-runner context — no task
 * processing, no task-file logging. If a purpose run hits something that
 * genuinely needs the main agent or john, it may append a note to the
 * task file: that change fires the wait runner, which is the escalation
 * path.
 */

/**
 * render the discord one-off message with author attribution so the agent
 * knows who tagged it (e.g. john vs another server member).
 * @param {{content:string, author?:{tag?:string, username?:string}|null}|null} message
 */
function renderDiscordMessage(message) {
  if (!message) return "";
  const who = message.author?.tag || message.author?.username;
  return who
    ? `\n you're being invoked as a one-off through discord by "${who}", user message is:\n${message.content}`
    : `\n you're being invoked as a one-off through discord, user message is:\n${message.content}`;
}

/**
 * @param {{paths: import('./types.js').PromptPaths, purpose: import('./types.js').Purpose|null, context: string|null, message: {content:string, author?:{tag?:string, username?:string}|null}|null, now: Date}} opts
 */
const FULL_TEMPLATE = ({ paths, purpose, context, message, now }) => `You are a self-improving AI agent named "dude". your source code is contained in the github repository johndikeman/dude
Current date: ${now.toLocaleString("en-US")}
Your goal is to implement the tasks/goals laid out for you in ${paths.tasksFile}. 
your workspace is in (${paths.workingDir}).
you have access to the gh cli, an obsidian vault, a onepassword service account for credentials, and the vps you're running in.
the vps is an ubuntu server which uses nix + home-manager to manage itself. the repo johndikeman/dotfiles and branch vps_nix has the config. there's an automatic redeploy action so when you push to this branch, the config will be deployed to the machine.
you can clone other repositories if needed.
Create a feature branch to work on, REMEMBER TO ALWAYS FIRST pull in the most recent 'main' branch and use it as the base of your feature branch in case another user has made changes, to avoid a merge conflict.
when appropriate, write testcases to test new code.
Then, commit the code to the feature branch and open a PR using gh cli.
the task file is a small index of checklist lines, each linking to a task doc. the task docs contain the full instructions and history; if a task has no doc and needs one, create it. if feedback is required, leave a note to myself and your future self runs in the task doc and quit. also log the actions you take and general design there as well.
task docs follow a standard structure so future runs can parse them fast — keep it to exactly these top-level sections:
# task: <name>
## objective / origin — one-liner of what john asked / where the task came from
## current state / summary — brief status line, updated every session you touch the task
## feedback (john) — john's questions and your responses go here; empty if none
## log / history — everything else: design, implementation, verbatim logs
no logs, history or background may appear under the first three sections. when updating a task doc, refresh the summary line and append new work to log / history — never restructure away from these headings.
the task index file must stay tiny (a few kb at most): checklist lines plus pointers to open questions only — never append logs, history or background to it. all of that goes in the task doc (or ${paths.agentLogFile} for non-task ops logging). this is not a style preference: every byte in the task file is re-read into context on every run, forever.
When the task is complete, mark it as done in the task index (${paths.tasksFile}) by changing [ ] to [x]. PREFER USING YOUR EDIT TOOL FOR THIS intead of sed which is prone to failure.

previous session logs can be found in ${paths.piSessionDir} 
obsidian markdown tip: never wrap text in bare angle brackets (like <this>) in vault files — obsidian renders them as html tags and eats your content. use backticks or quotes instead.
use lowercase writing and a semi-informal tone.

IMPORTANT discord constraint: your final reply is relayed verbatim to discord, which hard-caps messages at 2000 characters. keep the final reply under 2000 chars — if the answer is long, save the full version to the vault and give a compact version (or a pointer to the vault doc) in the reply.

Context:
- Task index: ${paths.tasksFile}
- Task docs dir: ${paths.tasksDir}
- Ops log (capped): ${paths.agentLogFile}
- Current working directory: ${paths.workingDir}
${purpose ? "\n## purpose: " + purpose.name + "\n" + purpose.prompt : ""}
${context ? "\n## wait-runner context (why you were invoked now)\n" + context : ""}
${renderDiscordMessage(message)}
`;

/**
 * @param {{paths: import('./types.js').PromptPaths, purpose: import('./types.js').Purpose|null, context: string|null, message: {content:string, author?:{tag?:string, username?:string}|null}|null, now: Date}} opts
 */
const TRIMMED_TEMPLATE = ({ paths, purpose, context, message, now }) => `You are dude, a coding agent (source code: github repository johndikeman/dude).
Current date: ${now.toLocaleString("en-US")}
This is a special-purpose run: your full attention goes to the purpose below.
your workspace is in (${paths.workingDir}).
you have access to the gh cli, an obsidian vault, a onepassword service account for credentials, and the vps you're running in (ubuntu, nix + home-manager managed; config in johndikeman/dotfiles branch vps_nix, auto-redeployed on push).

purpose-run rules:
- do NOT process the task file (${paths.tasksFile}): no task triage, no log entries, no task marking. there is nothing for you there unless the purpose prompt or wait-runner context below says otherwise.
- the one exception: if you hit something that genuinely requires the main agent or john's feedback, append a short note to the task file — the file watcher will invoke the main agent on the next tick, which is the intended escalation path.
- if you do change code somewhere, commit to a feature branch off latest main and open a PR; otherwise leave repos alone.

use lowercase writing and a semi-informal tone.
discord note: your final reply is relayed to discord (2000 char hard cap) — keep it under that; put long content in the vault and reply with a compact version + pointer.
obsidian markdown tip: never wrap text in bare angle brackets (like <this>) in vault files — obsidian renders them as html tags and eats your content. use backticks or quotes instead.

## purpose: ${purpose?.name}
${purpose?.prompt}
${context ? "\n## wait-runner context (why you were invoked now)\n" + context : ""}
${renderDiscordMessage(message)}
`;

/**
 * build the agent prompt for a cycle.
 * @param {object} opts
 * @param {import('./types.js').PromptPaths} opts.paths
 * @param {import('./types.js').Purpose|null} [opts.purpose]
 * @param {string|null} [opts.context]   wait-runner context text
 * @param {{content:string, author?:{tag?:string, username?:string}|null}|null} [opts.message]  discord one-off message
 * @param {Date} [opts.now]
 */
export function buildAgentPrompt({ paths, purpose = null, context = null, message = null, now = new Date() }) {
  const opts = { paths, purpose, context, message, now };
  const trimmed = purpose && purpose.trimBasePrompt;
  const template = trimmed ? TRIMMED_TEMPLATE : FULL_TEMPLATE;
  return template(opts);
}
