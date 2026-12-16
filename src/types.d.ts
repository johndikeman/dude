// shared j/tsdoc shapes for the dude-agent source tree.
// these are compile-time only; they mirror the plain-object contracts the
// runtime code already passes around.

export interface DudeConfig {
  configDir: string;
  workspace: string;
  sessionDir: string;
  queueDb: string;
  agentsStateFile: string;
  logDir: string;
  discordSessionMap: string;
  model: string;
  modelProvider: string;
  fallbackModel: string;
  fallbackModelProvider: string;
  maxConcurrentRuns: number;
  maxRuntimeMs: number;
  discordToken: string | null;
  pollIntervalMs: number;
  runImpl: string | null;
}

export interface Purpose {
  name: string;
  description?: string;
  prompt: string;
  skillPaths?: string[];
  trimBasePrompt?: boolean;
}

export interface PromptPaths {
  tasksFile: string;
  tasksDir: string;
  agentLogFile: string;
  workingDir: string;
  piSessionDir: string;
}

export interface QueueInput {
  source: string;
  type?: string;
  context?: string | Record<string, unknown> | null;
  runId?: string | null;
  dedupeKey?: string | null;
  channelId?: string | null;
}

export interface QueueEntry {
  id: number;
  source: string;
  type: string;
  context: string | null;
  runId: string | null;
  dedupeKey?: string | null;
  channelId: string | null;
  status: string;
  createdAt: string;
}

export interface AgentRun {
  runId: string;
  pid?: number | null;
  purpose?: string | null;
  model?: string | null;
  startedAt?: string;
  status: string;
  exitCode?: number | null;
  endedAt?: string;
}

export interface AgentState {
  updatedAt: string | null;
  runs: AgentRun[];
}

export interface RunResult {
  ts: string;
  exitCode: number;
  sessionFile?: string | null;
  purpose?: string | null;
  pid?: number;
}

export interface RunInvocation {
  cmd: string;
  args: string[];
  env: Record<string, string | undefined>;
  runSessionDir: string;
  purpose: string | null;
}