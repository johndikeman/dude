/**
 * session title generation — one cheap-model call per new session.
 *
 * the provider call is injectable (`callModel`) so tests never touch a
 * network. generation is best-effort: any failure falls back to the first
 * meaningful user prompt, then the run/session id (see parse.js).
 */

import { fallbackTitle } from "./parse.js";

const TITLE_PROMPT = `Return a short 3-6 word title for this coding session. No quotes, no punctuation at the end, title-case-ish, plain text only.`;

/**
 * @typedef {{ prompt: string, model: string, provider?: string }} TitleRequest
 * @typedef {(req: TitleRequest) => Promise<string>|string} TitleCall
 */

/** trim/normalise a model title; null when unusable. */
export function normaliseTitle(raw) {
  const text = String(raw ?? "")
    .replace(/\s+/g, " ")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/[.!?]+$/g, "")
    .trim();
  if (!text) return null;
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/**
 * generate a title once. `callModel` is required for generation; when it is
 * missing or throws we return the deterministic fallback.
 *
 * @param {{
 *   parsed: ReturnType<import("./parse.js").parseSession>,
 *   runId?: string|null,
 *   model?: string|null,
 *   callModel?: TitleCall|null,
 * }} args
 * @returns {Promise<string>}
 */
export async function generateTitle({ parsed, runId = null, model = null, callModel = null }) {
  const fallback = fallbackTitle(parsed, { runId });
  if (!callModel || !model) return fallback;
  const prompt = [
    TITLE_PROMPT,
    "",
    "user request:",
    fallback,
  ].join("\n");
  try {
    const out = await callModel({ prompt, model });
    return normaliseTitle(out) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * production title call: one tiny OpenRouter chat completion with the
 * configured mega-cheap model. never called in tests (inject a fake).
 * @param {{ apiKey: string, fetchImpl?: typeof fetch, endpoint?: string }} opts
 * @returns {import("./title.js").TitleCall}
 */
export function openRouterTitleCall({ apiKey, fetchImpl = fetch, endpoint = "https://openrouter.ai/api/v1/chat/completions" }) {
  return async ({ prompt, model }) => {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: 24,
        temperature: 0.2,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`title model: ${res.status}`);
    const body = await res.json();
    return body?.choices?.[0]?.message?.content ?? "";
  };
}
