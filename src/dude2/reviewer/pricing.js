/**
 * cost-comparison helpers for the session reviewer.
 *
 * the session file records what a run actually cost on the model it used.
 * this module answers the fun question: what would the same token mix have
 * cost on one of the top-tier american openrouter models? prices are usd per
 * million tokens (openrouter's published list, snpshotted 2026-12-21). they
 * are deliberately static: a reviewer should not fail because openrouter is
 * down, and a price change is a one-line edit here.
 *
 * pure es module, zero node imports: node serves this file to the browser so
 * the list can recompute estimates client-side without another payload.
 */

/**
 * @typedef {{id:string, name:string, shortName:string, provider:string, input:number, output:number, cacheRead:number, cacheWrite:number, note?:string}} ComparisonModel
 * @typedef {{inputTokens?:number, outputTokens?:number, cacheReadTokens?:number, cacheWriteTokens?:number}} TokenUsage
 */

/** usd per million tokens. missing cache prices fall back to the input rate. */
export const COMPARISON_MODELS = /** @type {ComparisonModel[]} */ ([
  {
    id: "anthropic/claude-opus-5.5",
    name: "Anthropic: Claude Opus 5.5",
    shortName: "opus 5.5",
    provider: "anthropic",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 5,
  },
  {
    id: "anthropic/claude-opus-4.5",
    name: "Anthropic: Claude Opus 4.5",
    shortName: "opus 4.5",
    provider: "anthropic",
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
  },
  {
    id: "anthropic/claude-fable-5.2",
    name: "Anthropic: Claude Fable 5.2",
    shortName: "fable 5.2",
    provider: "anthropic",
    input: 8,
    output: 40,
    cacheRead: 0.2,
    cacheWrite: 10,
    note: "public name for mythos 5.2 (same model, verified-access variant)",
  },
  {
    id: "anthropic/claude-fable-5.1",
    name: "Anthropic: Claude Fable 5.1",
    shortName: "fable 5.1",
    provider: "anthropic",
    input: 10,
    output: 50,
    cacheRead: 0.25,
    cacheWrite: 12.5,
  },
  {
    id: "openai/gpt-6.3-astra",
    name: "OpenAI: GPT-6.3 Astra",
    shortName: "astra 6.3",
    provider: "openai",
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
  },
  {
    id: "openai/gpt-6.2-astra-pro",
    name: "OpenAI: GPT-6.2 Astra Pro",
    shortName: "astra pro",
    provider: "openai",
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
  },
  {
    id: "openai/gpt-5.5-pro",
    name: "OpenAI: GPT-5.5 Pro",
    shortName: "gpt-5.5 pro",
    provider: "openai",
    input: 30,
    output: 180,
    cacheRead: 0,
    cacheWrite: 0,
    note: "no prompt caching listed; cache tokens billed at input rate",
  },
  {
    id: "google/gemini-4-carbon",
    name: "Google: Gemini 4 Carbon",
    shortName: "gemini 4",
    provider: "google",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 0,
    note: "no cache-write surcharge listed",
  },
  {
    id: "x-ai/grok-4.7",
    name: "SpaceXSI: Grok 4.7",
    shortName: "grok 4.7",
    provider: "xai",
    input: 2,
    output: 6,
    cacheRead: 0.5,
    cacheWrite: 0,
  },
]);

/**
 * look up a comparison model by openrouter id.
 * @param {string|null|undefined} id
 * @returns {ComparisonModel|null}
 */
export function comparisonModel(id) {
  if (!id) return null;
  return COMPARISON_MODELS.find((m) => m.id === id) ?? null;
}

/**
 * count a usage field without letting strings/NaN poison the math.
 * @param {unknown} value
 * @returns {number}
 */
function tokens(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * estimate what a token mix would cost on one comparison model.
 *
 * `cacheRead` / `cacheWrite` are separate pi usage buckets, not part of the
 * uncached input count. when a model publishes no cache rate we bill those
 * tokens at its normal input rate so the estimate errs high.
 *
 * @param {TokenUsage} usage
 * @param {ComparisonModel} model
 * @returns {number} usd
 */
export function estimateCost(usage, model) {
  if (!model) return 0;
  const input = tokens(usage?.inputTokens);
  const output = tokens(usage?.outputTokens);
  const cacheRead = tokens(usage?.cacheReadTokens);
  const cacheWrite = tokens(usage?.cacheWriteTokens);
  const readRate = model.cacheRead > 0 ? model.cacheRead : model.input;
  const writeRate = model.cacheWrite > 0 ? model.cacheWrite : model.input;
  const perMillion = input * model.input + output * model.output + cacheRead * readRate + cacheWrite * writeRate;
  return perMillion / 1_000_000;
}

/**
 * estimate a shaped reviewer session on every comparison model.
 * @param {TokenUsage} session
 * @param {ComparisonModel[]} [models]
 * @returns {{id:string, name:string, shortName:string, provider:string, costUsd:number}[]}
 */
export function estimatesForSession(session, models = COMPARISON_MODELS) {
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    shortName: model.shortName,
    provider: model.provider,
    costUsd: estimateCost(session, model),
  }));
}
