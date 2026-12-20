// shared j/tsdoc shapes for the dude-agent source tree.
// these are compile-time only; they mirror the plain-object contracts the
// runtime code already passes around.

export interface DudeConfig {
  configDir: string;
  workspace: string;
  workspacesDir: string;
  sessionDir: string;
  obsidianDir: string;
  queueDb: string;
  agentsStateFile: string;
  logDir: string;
  discordSessionMap: string;
  watchStateFile: string;
  waitStateFile: string;
  waitFunctionsDir: string;
  waitIntervalMs: number;
  waitFunctionsEnabled: boolean;
  engThreadsFile: string;
  lastRunFile: string;
  repliesDir: string;
  queueDropDir: string;
  presenceDir: string;
  logIndexDb: string | null;
  reviewDb: string;
  reviewPort: number;
  reviewSyncMs: number;
  reviewToken: string | null;
  reviewExtraSessionDirs: string[];
  desktopBridgePort: number;
  desktopBridgeTokenFile: string | null;
  desktopTitleModel: string;
  desktopTitleModelProvider: string;
  tasksFile: string | null;
  projectsFile: string | null;
  model: string;
  modelProvider: string;
  fallbackModel: string;
  fallbackModelProvider: string;
  maxConcurrentRuns: number;
  maxQueueRetries: number;
  maxRuntimeMs: number;
  discordToken: string | null;
  notifyChannelId: string | null;
  pollIntervalMs: number;
  fileWatchEnabled: boolean;
  fileWatchPollMs: number;
  fileQuietMs: number;
  runImpl: string | null;
  compactionEnabled: boolean;
  compactionReserveTokens: number;
  compactionKeepRecentTokens: number;
  exportSupabaseUrl: string | null;
  exportSupabaseKey: string | null;
  exportSupabaseTable: string;
  exportDir: string | null;
  [key: string]: unknown;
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
  trigger?: string | null;
  author?: string | null;
  parentRunId?: string | null;
  args?: string[] | null;
  [key: string]: unknown;
}

export interface QueueEntry {
  id: number;
  source: string;
  type: string;
  context: string | null;
  runId: string | null;
  dedupeKey?: string | null;
  channelId: string | null;
  trigger?: string | null;
  author?: string | null;
  parentRunId?: string | null;
  args?: string[] | null;
  status: string;
  createdAt: string;
  result?: string | null;
  [key: string]: unknown;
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
  note?: string | null;
  [key: string]: unknown;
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
export interface TriggerDescriptor {
  kind: string;
  source?: string | null;
  text?: string | null;
  author?: string | { tag?: string | null; username?: string | null } | null;
  parentRunId?: string | null;
  channelId?: string | null;
  quietMinutes?: number | null;
  [key: string]: unknown;
}

export interface MessageLike {
  content: string;
  author?: { tag?: string | null; username?: string | null } | null;
}

export interface TriggerEntry {
  source?: string | null;
  type?: string | null;
  context?: string | null;
  trigger?: string | null;
  author?: string | null;
  parentRunId?: string | null;
  channelId?: string | null;
  quietMinutes?: number | null;
  args?: string[] | null;
  [key: string]: unknown;
}
