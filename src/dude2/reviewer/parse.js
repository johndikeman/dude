/**
 * session reviewer parser — pure functions over pi session jsonl (v3).
 *
 * no fs/node imports on purpose: the same module is served to the browser as
 * view-model helpers, and every function is table-testable with plain objects
 * (test seam from the test plan). unknown entry types are ignored and a
 * truncated final line is tolerated, because a run killed mid-write must
 * still be reviewable.
 */

export const PREVIEW_LIMIT = 8192;
export const FULL_LIMIT = 32768;
const USER_TRUNCATE_AT = 4000;

/**
 * @typedef {{id:string, kind:string, role?:string, ts?:string|null, hash?:string|null, text?:string, truncated?:boolean, costUsd?:number, model?:string|null, [key:string]:unknown}} ParsedItem
 */

/** split+parse jsonl defensively. returns only entries that parsed.  * input
*/
export function parseEntries(input) {
  if (Array.isArray(input)) {
    return input.filter(/**
     */
    (e) => e && typeof e === "object");
  }
  const lines = String(input ?? "").split("\n");
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object") entries.push(value);
    } catch {
      // partial/truncated line (or garbage): ignore, keep the rest
    }
  }
  return entries;
}

/**
 */
export function classifyEntry(entry) {
  if (!entry || typeof entry !== "object") return "unknown";
  switch (entry.type) {
    case "session":
      return "session";
    case "model_change":
      return "model_change";
    case "thinking_level_change":
      return "thinking_level_change";
    case "label":
      return "label";
    case "custom":
      return entry.customType === "dude_system_prompt" ? "systemPrompt" : "custom";
    case "message": {
      const role = entry.message?.role;
      if (role === "toolResult") return "toolResult";
      if (role === "assistant") return "assistant";
      if (role === "user") return "user";
      return "message";
    }
    default:
      return "unknown";
  }
}

const MIN_PLAUSIBLE_USD_PER_TOKEN = 1e-10; // $0.0001 / 1M tokens
const LEGACY_PER_TOKEN_SCALE = 1e6;

/**
 * cost recorded on one assistant message. pi's calculateCost divides the
 * model rates (USD per 1M tokens) by 1e6, so the rates in models.json are
 * per-million. the old deepseek override accidentally stored per-token rates
 * (1.5e-7 instead of 0.15), which made every recorded cost 1e6x too small.
 * repair only costs whose per-token rate is below any real paid model: that
 * catches the bad legacy recordings while leaving free (0) and normal sessions
 * untouched.
*/
export function costOf(message) {
  const n = Number(message?.usage?.cost?.total);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const u = message?.usage ?? {};
  const tokens =
    (Number(u.input) || 0) +
    (Number(u.output) || 0) +
    (Number(u.cacheRead) || 0) +
    (Number(u.cacheWrite) || 0);
  if (tokens > 0 && n / tokens < MIN_PLAUSIBLE_USD_PER_TOKEN) {
    return n * LEGACY_PER_TOKEN_SCALE;
  }
  return n;
}

/**
 */
function tokensOf(message) {
  const u = message?.usage ?? {};
  return {
    input: Number(u.input) || 0,
    output: Number(u.output) || 0,
  };
}

/**
 */
function tsMs(entryOrMessage) {
  const raw = entryOrMessage?.timestamp;
  if (typeof raw === "number") return raw;
  const parsed = Date.parse(raw ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

/** truncate a string for a preview; exact boundary is len <= limit.  * text
*/
export function truncatePreview(text, limit = PREVIEW_LIMIT) {
  const s = String(text ?? "");
  if (s.length <= limit) return s;
  return s.slice(0, Math.max(0, limit - 1)) + "…";
}

/**
 */
function textOfContent(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter(/**
     */
    (p) => p && p.type === "text")
    .map(/**
     */
    (p) => p.text ?? "")
    .join("\n\n");
}

/**
 */
function thinkingOfContent(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter(/**
     */
    (p) => p && p.type === "thinking")
    .map(/**
     */
    (p) => p.thinking ?? "")
    .join("\n\n");
}

/**
 */
function resultText(message) {
  return textOfContent(message?.content);
}

/**
 */
function pairedResult(callEntry, resultEntry) {
  const msg = resultEntry.message ?? {};
  const full = resultText(msg);
  const startMs = tsMs(callEntry);
  const endMs = tsMs(msg) || tsMs(resultEntry);
  return {
    text: full,
    preview: truncatePreview(full, PREVIEW_LIMIT),
    truncated: full.length > PREVIEW_LIMIT,
    isError: Boolean(msg.isError),
    ts: resultEntry.timestamp ?? null,
    durationMs: startMs && endMs ? Math.max(0, endMs - startMs) : null,
  };
}

/**
 * flatten entries into reviewable cards in file order. stable ids are
 * `entryId` (user/assistant/orphan toolResult) or `entryId:partIndex`
 * (each toolCall inside an assistant message).
*/
export function buildItems(entries) {
  const toolResults = new Map();
  const callIds = new Set();
  let lastModel = null;

  for (const entry of entries) {
    const kind = classifyEntry(entry);
    if (kind === "model_change") lastModel = entry.modelId ?? lastModel;
    if (kind === "assistant") {
      for (const part of entry.message?.content ?? []) {
        if (part?.type === "toolCall" && part.id) callIds.add(part.id);
      }
    }
    if (kind === "toolResult") {
      const id = entry.message?.toolCallId;
      if (id && !toolResults.has(id)) toolResults.set(id, entry);
    }
  }

  /** @type {ParsedItem[]} */
  const items = [];
  for (const entry of entries) {
    const kind = classifyEntry(entry);
    const id = entry.id ?? `entry-${items.length}`;
    const msg = entry.message ?? {};

    if (kind === "systemPrompt") {
      const fullText = String(entry.data?.text ?? "");
      // system prompts are small (~10 KB) and the skills manifest sits at the
      // very end, so truncating here hid it from reviewers. keep them whole.
      items.push({
        id,
        kind: "systemPrompt",
        role: "system",
        ts: entry.timestamp ?? null,
        hash: entry.data?.hash ?? null,
        text: fullText,
        truncated: false,
      });
      continue;
    }

    if (kind === "user") {
      const fullText = textOfContent(msg.content);
      items.push({
        id,
        kind: "user",
        role: "user",
        ts: entry.timestamp ?? null,
        text: truncatePreview(fullText, PREVIEW_LIMIT),
        fullText: fullText.length > PREVIEW_LIMIT ? fullText : undefined,
        truncated: fullText.length > USER_TRUNCATE_AT,
        model: lastModel ?? "unknown",
        costUsd: 0,
      });
      continue;
    }

    if (kind === "assistant") {
      const model = msg.model || lastModel || "unknown";
      const provider = msg.provider ?? null;
      const costUsd = costOf(msg);
      const thinking = thinkingOfContent(msg.content);
      const text = textOfContent(msg.content);
      const tokens = tokensOf(msg);
      if (thinking || text) {
        items.push({
          id,
          kind: "assistant",
          role: "assistant",
          ts: entry.timestamp ?? null,
          model,
          provider,
          costUsd,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          thinking: truncatePreview(thinking, PREVIEW_LIMIT),
          fullThinking: thinking.length > PREVIEW_LIMIT ? thinking : undefined,
          text: truncatePreview(text, PREVIEW_LIMIT),
          fullText: text.length > PREVIEW_LIMIT ? text : undefined,
          truncated: thinking.length > PREVIEW_LIMIT || text.length > PREVIEW_LIMIT,
        });
      }
      const parts = Array.isArray(msg.content) ? msg.content : [];
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part?.type !== "toolCall") continue;
        const resultEntry = part.id ? toolResults.get(part.id) : null;
        const result = resultEntry ? pairedResult(entry, resultEntry) : null;
        items.push({
          id: `${id}:${i}`,
          kind: "toolCall",
          role: "assistant",
          ts: entry.timestamp ?? null,
          toolCallId: part.id ?? null,
          toolName: part.name ?? "unknown",
          arguments: part.arguments ?? null,
          model,
          provider,
          costUsd,
          result,
          isError: Boolean(result?.isError),
        });
      }
      continue;
    }

    if (kind === "toolResult") {
      const callId = msg.toolCallId ?? null;
      if (callId && callIds.has(callId)) continue; // attached to its tool card
      const full = resultText(msg);
      items.push({
        id,
        kind: "toolResult",
        role: "toolResult",
        ts: entry.timestamp ?? null,
        toolCallId: callId,
        toolName: msg.toolName ?? "unknown",
        orphan: true,
        result: {
          text: full,
          preview: truncatePreview(full, PREVIEW_LIMIT),
          truncated: full.length > PREVIEW_LIMIT,
          isError: Boolean(msg.isError),
          ts: entry.timestamp ?? null,
          durationMs: null,
        },
        isError: Boolean(msg.isError),
        model: lastModel ?? "unknown",
        costUsd: 0,
      });
      continue;
    }
    // session / model_change / thinking_level_change / label / unknown: no card
  }
  return items;
}

/**
 */
export function modelsOf(entries) {
  /** @type {unknown[]} */
  const out = [];
    /**
   */
const add = /**
 */(m) => {
    if (!m) return;
    if (!out.includes(m)) out.push(m);
  };
  for (const entry of entries) {
    const kind = classifyEntry(entry);
    if (kind === "model_change") add(entry.modelId);
    if (kind === "assistant") add(entry.message?.model);
  }
  return out.length ? out : ["unknown"];
}

/**
 * parse one session file's text into review metadata + cards.
 * accepts a raw string or an array of entry objects.
*/
export function parseSession(input) {
  const entries = parseEntries(input);
  const header = entries.find(/**
   */
  (e) => e?.type === "session") ?? {};
  const items = buildItems(entries);
  const models = modelsOf(entries);
  /** @type {string[]} */
  const dudeVersions = [];
    /**
   */
const addVersion = /**
 */(value) => {
    if (typeof value !== "string" || !value.trim()) return;
    const hash = value.trim();
    if (!dudeVersions.includes(hash)) dudeVersions.push(hash);
  };
  // new sessions stamp the header; resumed sessions append one custom entry
  // per run so a session that spans a code change keeps both revisions.
  addVersion(header.dudeVersion);
  for (const entry of entries) {
    if (entry?.type === "custom" && entry.customType === "dude_version") {
      addVersion(entry.data?.hash);
    }
  }

  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let toolCalls = 0;
  let errors = 0;
  let turns = 0;
  let endedAt = null;

  for (const entry of entries) {
    const kind = classifyEntry(entry);
    if (kind === "user") turns += 1;
    if (kind === "assistant") {
      const msg = entry.message ?? {};
      costUsd += costOf(msg);
      const t = tokensOf(msg);
      inputTokens += t.input;
      outputTokens += t.output;
      const u = msg.usage ?? {};
      cacheReadTokens += Number(u.cacheRead) || 0;
      cacheWriteTokens += Number(u.cacheWrite) || 0;
      for (const part of msg.content ?? []) if (part?.type === "toolCall") toolCalls += 1;
    }
    if (kind === "toolResult" && entry.message?.isError) errors += 1;
    if (entry.timestamp) endedAt = entry.timestamp;
  }

  const startedAt = header.timestamp ?? entries[0]?.timestamp ?? null;
  const parentSessionPath = header.parentSession ?? null;

  return {
    header,
    sessionId: header.id ?? null,
    parentSessionPath,
    parentSessionId: parentSessionPath ? sessionIdFromPath(parentSessionPath) : null,
    cwd: header.cwd ?? null,
    startedAt,
    endedAt,
    models,
    dudeVersion: dudeVersions[0] ?? null,
    dudeVersions,
    costUsd,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    toolCalls,
    errors,
    turns,
    items,
  };
}

/** list-view summary; rating/reviewed come from the store, not the file.  * parsed
*/
export function sessionSummary(parsed) {
  return {
    sessionId: parsed.sessionId,
    models: parsed.models,
    dudeVersion: parsed.dudeVersion,
    model: parsed.models[0] ?? "unknown",
    costUsd: parsed.costUsd,
    startedAt: parsed.startedAt,
    endedAt: parsed.endedAt,
    durationMs:
      parsed.startedAt && parsed.endedAt
        ? Math.max(0, tsMs({ timestamp: parsed.endedAt }) - tsMs({ timestamp: parsed.startedAt }))
        : 0,
    turns: parsed.turns,
    toolCalls: parsed.toolCalls,
    errors: parsed.errors,
    parentSessionId: parsed.parentSessionId,
  };
}

/**
 * pi session filenames are `<timestamp>_<sessionId>.jsonl`; the header id is
 * the part after the last underscore. fall back to the bare basename.
*/
export function sessionIdFromPath(filePath) {
  if (!filePath) return null;
  const base = String(filePath).split(/[\\/]/).pop() ?? "";
  const noExt = base.replace(/\.jsonl$/i, "");
  const idx = noExt.lastIndexOf("_");
  return idx >= 0 ? noExt.slice(idx + 1) : noExt;
}

/**
 * first meaningful user prompt in parsed order. skips empty text and
 * obvious wrapper-only messages (e.g. a lone system-prompt echo) so a
 * generated/fallback title names the actual request.
 * @param {ReturnType<typeof parseSession>} parsed
 * @param {number} [limit]
 * @returns {string|null}
 */
export function firstUserPrompt(parsed, limit = 80) {
  for (const item of parsed?.items ?? []) {
    if (item?.kind !== "user") continue;
    const text = String(item.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
  }
  return null;
}

/**
 * deterministic title fallback: first meaningful user prompt, then the run id
 * (or session id). used when the cheap title model is unavailable or fails.
 * @param {ReturnType<typeof parseSession>} parsed
 * @param {{runId?: string|null}} [ids]
 * @returns {string}
 */
export function fallbackTitle(parsed, { runId = null } = {}) {
  return firstUserPrompt(parsed) ?? runId ?? parsed?.sessionId ?? "untitled session";
}
