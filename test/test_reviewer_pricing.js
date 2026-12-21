/**
 * reviewer pricing tests — hypothetical openrouter costs from a token mix.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPARISON_MODELS,
  comparisonModel,
  estimateCost,
  estimatesForSession,
} from "../src/dude2/reviewer/pricing.js";

const close = (a, b, eps = 1e-12) => Math.abs(a - b) < eps;

test("comparison list is non-empty, unique, all top-tier providers", () => {
  assert.ok(COMPARISON_MODELS.length >= 5);
  const ids = COMPARISON_MODELS.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const model of COMPARISON_MODELS) {
    assert.ok(model.name);
    assert.ok(model.shortName);
    assert.ok(model.input > 0 || model.output > 0);
    assert.ok(["anthropic", "openai", "google", "xai"].includes(model.provider));
  }
});

test("estimateCost bills input, output, cache read, and cache write", () => {
  const opus = comparisonModel("anthropic/claude-opus-5.5");
  assert.ok(opus);
  const cost = estimateCost(
    { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 },
    opus,
  );
  // $4 + $20 + $0.20 + $5
  assert.ok(close(cost, 29.2), `cost ${cost}`);
});

test("estimateCost is proportional and ignores bad/negative token values", () => {
  const opus = comparisonModel("anthropic/claude-opus-5.5");
  const small = estimateCost({ inputTokens: 1000, outputTokens: 100 }, opus);
  assert.ok(close(small, (1000 * 4 + 100 * 20) / 1_000_000));
  assert.equal(estimateCost({ inputTokens: -5, outputTokens: "nope" }, opus), 0);
  assert.equal(estimateCost({ inputTokens: 1000 }, null), 0);
});

test("missing cache prices fall back to the input rate", () => {
  const pro = comparisonModel("openai/gpt-5.5-pro");
  assert.ok(pro);
  const cost = estimateCost({ cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }, pro);
  assert.ok(close(cost, pro.input * 2), `cost ${cost}`);
});

test("estimatesForSession keeps model order and returns dollars", () => {
  const session = { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const rows = estimatesForSession(session);
  assert.equal(rows.length, COMPARISON_MODELS.length);
  assert.deepEqual(
    rows.map((r) => r.id),
    COMPARISON_MODELS.map((m) => m.id),
  );
  for (const row of rows) {
    assert.ok(row.costUsd >= 0);
    assert.ok(row.name);
  }
  // opus 5.5: 0.1 * 4 + 0.01 * 20 = 0.6
  assert.ok(close(rows[0].costUsd, 0.6), `cost ${rows[0].costUsd}`);
});
