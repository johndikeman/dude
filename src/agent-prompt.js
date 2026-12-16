/**
 * Agent prompt builder.
 *
 * every run is described by a small trigger descriptor. the descriptor says
 * *how* the run was invoked (a task-index edit, a discord message, a purpose
 * run, a resume, ...) and the templates below decide what that kind of run
 * actually needs to know. this keeps the prompt honest: a discord one-off
 * doesn't have to read the task index before answering, and a purpose run
 * doesn't inherit the whole task-processing workflow.
 *
 * a descriptor is a plain object:
 *   { kind, source, text, author, parentRunId, channelId, quietMinutes }
 *
 * dude2 builds it from the queue entry in run-executor.js and passes it to
 * the child in DUDE2_TRIGGER. direct CLI runs fall back to a sensible kind
 * based on --purpose / the discord message. contexts stay the freeform
 * payload (checklist, message text, project context) and are formatted by
 * the matching template instead of all sharing one wait-runner label.
 */

const MAX_DISCORD_CHARS = 2000;

const TRIGGER_KINDS = [
  "task-watch",
  "project-watch",
  "purpose",
  "discord",
  "callback",
  "resume",
  "spawn",
  "schedule",
  "file-watch",
  "api",
  "default",
];

/**
 * classify a dude2 queue entry into a trigger kind. pure, exported for tests.
 * @param {import('./types.js').TriggerEntry} [entry]
 * @returns {string}
 */
export function triggerKind(entry = {}) {
  const args = Array.isArray(entry.args) ? entry.args : [];
  if (args.includes("--resume-interrupted")) return "resume";
  if (entry.type === "callback") return "callback";
  if (entry.type === "purpose") {
    return /^purpose:\s*eng-orchestrator\b/m.test(entry.context ?? "")
      ? "project-watch"
      : "purpose";
  }
  if (entry.source === "discord") return "discord";
  if (entry.source === "file-watch") {
    return entry.trigger === "dude2-tasks edit" ? "task-watch" : "file-watch";
  }
  if (entry.source === "file-drop") return "spawn";
  if (entry.source === "schedule") return "schedule";
  if (entry.source === "api") return entry.parentRunId ? "spawn" : "api";
  return "default";
}

/**
 * build the trigger descriptor dude2 passes to a child run. deliberately
 * small: context (which can be a 100KB checklist) travels separately as
 * --context, not through this env var.
 */
/**
 * @param {import('./types.js').TriggerEntry} [entry]
 * @returns {import('./types.js').TriggerDescriptor}
 */
export function buildTriggerDescriptor(entry = {}) {
  return {
    kind: triggerKind(entry),
    source: entry.source ?? null,
    text: entry.trigger ?? null,
    author: entry.author ?? null,
    parentRunId: entry.parentRunId ?? null,
    channelId: entry.channelId ?? null,
    quietMinutes: entry.quietMinutes ?? null,
  };
}

/**
 * parse DUDE2_TRIGGER for a child run. bad/absent json means no descriptor.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import('./types.js').TriggerDescriptor|null}
 */
export function triggerFromEnv(env = process.env) {
  const raw = env?.DUDE2_TRIGGER;
  if (!raw) return null;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * normalize old callers (purpose/message only) into a descriptor.
 * @param {import('./types.js').TriggerDescriptor|string|null} [trigger]
 * @param {{purpose?: import('./types.js').Purpose|null, message?: import('./types.js').MessageLike|null}} [opts]
 * @returns {import('./types.js').TriggerDescriptor}
 */
export function normalizeTrigger(trigger = null, { purpose = null, message = null } = {}) {
  if (trigger && typeof trigger === "object" && trigger.kind) {
    return trigger;
  }
  if (typeof trigger === "string" && trigger) {
    return { kind: trigger };
  }
  if (purpose) return { kind: "purpose" };
  if (message) return { kind: "discord", author: message.author?.tag || message.author?.username || null };
  return { kind: "default" };
}

// ---- shared prompt blocks ------------------------------------------------

/** @param {Date} now */
function identity(now) {
  return `You are a self-improving AI agent named "dude". your source code is contained in the github repository johndikeman/dude
Current date: ${now.toLocaleString("en-US")}`;
}

/** @param {import('./types.js').PromptPaths} paths */
function environment(paths) {
  return `your workspace is in (${paths.workingDir}).
you have access to the gh cli, an obsidian vault, a onepassword service account for credentials, and the vps you're running in.
the vps is an ubuntu server which uses nix + home-manager to manage itself. the repo johndikeman/dotfiles and branch vps_nix has the config. there's an automatic redeploy action so when you push to this branch, the config will be deployed to the machine.
you can clone other repositories if needed.`;
}

function repoRules() {
  return `Create a feature branch to work on, REMEMBER TO ALWAYS FIRST pull in the most recent 'main' branch and use it as the base of your feature branch in case another user has made changes, to avoid a merge conflict.
when appropriate, write testcases to test new code.
Then, commit the code to the feature branch and open a PR using gh cli.`;
}

/** @param {import('./types.js').PromptPaths} paths */
function taskWorkflow(paths) {
  return `Your goal is to implement the tasks/goals laid out for you in ${paths.tasksFile}.
the task file is a small index of checklist lines, each linking to a task doc. the task docs contain the full instructions and history; if a task has no doc and needs one, create it. if feedback is required, leave a note to myself and your future self runs in the task doc and quit. also log the actions you take and general design there as well.
task docs follow a standard structure so future runs can parse them fast — keep it to exactly these top-level sections:
# task: <name>
## objective / origin — one-liner of what john asked / where the task came from
## current state / summary — brief status line, updated every session you touch the task
## feedback (john) — john's questions and your responses go here; empty if none
## log / history — everything else: design, implementation, verbatim logs
no logs, history or background may appear under the first three sections. when updating a task doc, refresh the summary line and append new work to log / history — never restructure away from these headings.
the task index file must stay tiny (a few kb at most): checklist lines plus pointers to open questions only — never append logs, history or background to it. all of that goes in the task doc (or ${paths.agentLogFile} for non-task ops logging). this is not a style preference: every byte in the task file is re-read into context on every run, forever.
When the task is complete, mark it as done in the task index (${paths.tasksFile}) by changing [ ] to [x]. PREFER USING YOUR EDIT TOOL FOR THIS intead of sed which is prone to failure.`;
}

function tone() {
  return `use lowercase writing and a semi-informal tone.
obsidian markdown tip: never wrap text in bare angle brackets (like <this>) in vault files — obsidian renders them as html tags and eats your content. use backticks or quotes instead.`;
}

function discordCap() {
  return `IMPORTANT discord constraint: your final reply is relayed verbatim to discord, which hard-caps messages at ${MAX_DISCORD_CHARS} characters. keep the final reply under ${MAX_DISCORD_CHARS} chars — if the answer is long, save the full version to the vault and give a compact version (or a pointer to the vault doc) in the reply.`;
}

/** @param {import('./types.js').PromptPaths} paths */
function pathsBlock(paths) {
  return `Context:
- Task index: ${paths.tasksFile}
- Task docs dir: ${paths.tasksDir}
- Ops log (capped): ${paths.agentLogFile}
- Current working directory: ${paths.workingDir}`;
}

/** @param {import('./types.js').Purpose|null} purpose */
function purposeBlock(purpose) {
  return purpose ? `## purpose: ${purpose.name}\n${purpose.prompt}` : "";
}

/**
 * @param {import('./types.js').TriggerDescriptor|null} descriptor
 * @param {string|null} context
 * @param {{label?: string}} [opts]
 */
function contextBlock(descriptor, context, { label = "run context" } = {}) {
  if (!context) return "";
  const text = descriptor?.text ? `trigger: ${descriptor.text}\n` : "";
  return `## ${label}\n${text}${context}`;
}

/**
 * @param {import('./types.js').TriggerDescriptor|null} descriptor
 * @param {string|null} context
 * @param {import('./types.js').MessageLike|null} message
 */
function discordBlock(descriptor, context, message) {
  const content = context ?? message?.content ?? "";
  if (!content) return "";
  const descriptorAuthor = descriptor?.author;
  const who =
    (typeof descriptorAuthor === "string" ? descriptorAuthor : null) ||
    message?.author?.tag ||
    message?.author?.username ||
    null;
  const lead = who
    ? `you're being invoked as a one-off through discord by "${who}", user message is:`
    : `you're being invoked as a one-off through discord, user message is:`;
  return `${lead}\n${content}`;
}

// ---- per-trigger templates ----------------------------------------------

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function taskWatchPrompt({  paths, descriptor, context, now  }) {
  return `${identity(now)}
${taskWorkflow(paths)}
${repoRules()}

previous session logs can be found in ${paths.piSessionDir}
${tone()}

${discordCap()}

${pathsBlock(paths)}
${contextBlock(descriptor, context, { label: "task index context (why you were invoked now)" })}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   purpose: import('./types.js').Purpose|null,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function purposePrompt({  paths, purpose, descriptor, context, now  }) {
  return `You are dude, a coding agent (source code: github repository johndikeman/dude).
Current date: ${now.toLocaleString("en-US")}
This is a special-purpose run: your full attention goes to the purpose below.
${environment(paths)}

purpose-run rules:
- do NOT process the task file (${paths.tasksFile}): no task triage, no log entries, no task marking. there is nothing for you there unless the purpose prompt or the run context below says otherwise.
- the one exception: if you hit something that genuinely requires the main agent or john's feedback, append a short note to the task file — the file watcher will invoke the main agent on the next tick, which is the intended escalation path.
- if you do change code somewhere, commit to a feature branch off latest main and open a PR; otherwise leave repos alone.

${tone()}
${discordCap()}

${purposeBlock(purpose)}
${contextBlock(descriptor, context, { label: descriptor?.kind === "project-watch" ? "project index context" : "run context" })}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   message: import('./types.js').MessageLike|null,
 *   now: Date,
 * }} opts
 */
function discordPrompt({  paths, descriptor, context, message, now  }) {
  return `${identity(now)}
${environment(paths)}

this is a discord one-off. answer the message. don't triage the task index or log to it unless the message specifically asks about a tracked task (then read that task doc first).

${discordBlock(descriptor, context, message)}
${tone()}

${discordCap()}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   message: import('./types.js').MessageLike|null,
 *   now: Date,
 * }} opts
 */
function callbackPrompt({  paths, descriptor, context, message, now  }) {
  return `${identity(now)}
${environment(paths)}

you're getting a follow-up in an existing dude session. continue from where the session left off; don't restart the original task or re-read the whole task index.

this session's pi session files are in ${paths.piSessionDir}

${discordBlock(descriptor, context, message)}
${tone()}

${discordCap()}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function resumePrompt({  paths, descriptor, context, now  }) {
  return `${identity(now)}
${environment(paths)}

${repoRules()}

this run is resuming a session that was interrupted. first check what already landed (git status/log, open PRs, files mentioned in the context), then finish the remaining work. don't redo completed steps.

previous session logs can be found in ${paths.piSessionDir}
${tone()}
${discordCap()}

${contextBlock(descriptor, context, { label: "resume context" })}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function spawnPrompt({  paths, descriptor, context, now  }) {
  return `${identity(now)}
${environment(paths)}

${repoRules()}

this run was spawned by another dude run (parent: ${descriptor?.parentRunId ?? "unknown"}). do the work described in the context, then report the result back. don't wander into unrelated task-index work.

${tone()}
${discordCap()}

${contextBlock(descriptor, context, { label: "spawn context" })}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function schedulePrompt({  paths, descriptor, context, now  }) {
  return `${identity(now)}
${environment(paths)}

${repoRules()}

this is a scheduled run. do the queued work described in the context. only open the task index if the context actually points at a task that needs it.

previous session logs can be found in ${paths.piSessionDir}
${tone()}
${discordCap()}

${pathsBlock(paths)}
${contextBlock(descriptor, context, { label: "scheduled work" })}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function fileWatchPrompt({  paths, descriptor, context, now  }) {
  return `${identity(now)}
${environment(paths)}

this run was triggered by a watched file edit. inspect the context and decide whether it needs actual work; if it's just an index change, answer briefly rather than re-reading every linked doc.

${tone()}
${discordCap()}

${pathsBlock(paths)}
${contextBlock(descriptor, context, { label: "file-watch context" })}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function apiPrompt({  paths, descriptor, context, now  }) {
  return `${identity(now)}
${environment(paths)}

${repoRules()}

this run was enqueued through the dude2 api. do the work described in the context and report back.

${tone()}
${discordCap()}

${pathsBlock(paths)}
${contextBlock(descriptor, context, { label: "api context" })}
`;
}

/**
 * @param {{
 *   paths: import('./types.js').PromptPaths,
 *   descriptor: import('./types.js').TriggerDescriptor|null,
 *   context: string|null,
 *   now: Date,
 * }} opts
 */
function defaultPrompt({  paths, descriptor, context, now  }) {
  return `${identity(now)}
${environment(paths)}

${repoRules()}

${tone()}
${discordCap()}

${pathsBlock(paths)}
${contextBlock(descriptor, context, { label: "run context" })}
`;
}

/** @type {Record<string, (opts: any) => string>} */
const TEMPLATES = {
  "task-watch": taskWatchPrompt,
  "project-watch": purposePrompt,
  purpose: purposePrompt,
  discord: discordPrompt,
  callback: callbackPrompt,
  resume: resumePrompt,
  spawn: spawnPrompt,
  schedule: schedulePrompt,
  "file-watch": fileWatchPrompt,
  api: apiPrompt,
  default: defaultPrompt,
};

/**
 * build the agent prompt for a cycle.
 * @param {object} opts
 * @param {{tasksFile:string, tasksDir:string, agentLogFile:string, workingDir:string, piSessionDir:string}} opts.paths
 * @param {import('./types.js').TriggerDescriptor|string|null} [opts.trigger]  trigger descriptor (or legacy kind string)
 * @param {import('./types.js').Purpose|null} [opts.purpose]
 * @param {string|null} [opts.context]   trigger payload text (checklist, message, ...)
 * @param {import('./types.js').MessageLike|null} [opts.message]  legacy discord one-off message
 * @param {Date} [opts.now]
 */
export function buildAgentPrompt({
  paths,
  trigger = null,
  purpose = null,
  context = null,
  message = null,
  now = new Date(),
}) {
  const descriptor = normalizeTrigger(trigger, { purpose, message });
  const template = TEMPLATES[descriptor.kind] ?? defaultPrompt;
  return template({ paths, descriptor, purpose, context, message, now }).trimEnd() + "\n";
}

export { TRIGGER_KINDS };
