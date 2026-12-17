/**
 * persist the exact system prompt pi built for a run into the session file.
 *
 * pi rebuilds the system prompt per request and never writes it to the
 * session jsonl, so the reviewer (and any later prompt experiment) otherwise
 * has no record of what the model actually received. we append one custom
 * entry immediately after session creation. custom entries are display/state
 * only — pi ignores them when reconstructing context, so this is safe.
 */

import crypto from "crypto";

export const SYSTEM_PROMPT_CUSTOM_TYPE = "dude_system_prompt";

/**
 * @param {object} opts
 * @param {{systemPrompt?:string}} opts.session  pi AgentSession
 * @param {{appendCustomEntry:(customType:string, data:object)=>string}} opts.sessionManager
 * @param {(msg:string)=>void} [opts.log]
 * @returns {{id:string, hash:string}|null}
 */
export function persistSystemPrompt({ session, sessionManager, log = () => {} }) {
  const text = typeof session?.systemPrompt === "string" ? session.systemPrompt : "";
  if (!text) {
    log("system-prompt: session has no system prompt; nothing recorded");
    return null;
  }
  if (!sessionManager || typeof sessionManager.appendCustomEntry !== "function") {
    log("system-prompt: session manager cannot append entries; nothing recorded");
    return null;
  }
  const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
  try {
    const id = sessionManager.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, {
      text,
      hash,
      capturedAt: new Date().toISOString(),
    });
    log(`system-prompt: recorded ${text.length} chars (sha256:${hash}) as entry ${id}`);
    return { id, hash };
  } catch (e) {
    // preserving the prompt must never break a run
    log(`system-prompt: failed to record system prompt: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
