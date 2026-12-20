/**
 * tests for src/dude2/config.js — the nix rule: every state path
 * env-configurable, defaults never v1's paths, isolation invariant.
 */
import test from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import { loadConfig, assertIsolation, DEFAULT_CONFIG_DIR, PATH_SPECS } from "./../src/dude2/config.js";

const CLEAN_ENV = { HOME: "/home/tester" };

test("loadConfig defaults live under ~/.config/dude2, never v1's dir", () => {
  const cfg = loadConfig(CLEAN_ENV);
  assert.equal(cfg.configDir, "/home/tester/.config/dude2");
  assert.ok(cfg.queueDb.startsWith("/home/tester/.config/dude2/"));
  assert.ok(cfg.agentsStateFile.startsWith("/home/tester/.config/dude2/"));
  assert.ok(cfg.sessionDir.startsWith("/home/tester/.config/dude2/"));
  assert.ok(cfg.workspace.startsWith("/home/tester/.config/dude2/"));
  assert.notEqual(cfg.configDir, "/home/tester/.config/dude");
});

test("every state path is env-overridable (nix source-of-truth rule)", () => {
  const env = {
    ...CLEAN_ENV,
    DUDE2_CONFIG_DIR: "/x/cfg",
    DUDE2_WORKSPACE: "/x/ws",
    DUDE2_SESSION_DIR: "/x/sess",
    DUDE2_QUEUE_DB: "/x/q.db",
    DUDE2_AGENTS_STATE_FILE: "/x/state.json",
    DUDE2_LOG_DIR: "/x/logs",
    DUDE2_DISCORD_SESSION_MAP: "/x/map.json",
  };
  const cfg = loadConfig(env);
  assert.equal(cfg.configDir, "/x/cfg");
  assert.equal(cfg.workspace, "/x/ws");
  assert.equal(cfg.sessionDir, "/x/sess");
  assert.equal(cfg.queueDb, "/x/q.db");
  assert.equal(cfg.agentsStateFile, "/x/state.json");
  assert.equal(cfg.logDir, "/x/logs");
  assert.equal(cfg.discordSessionMap, "/x/map.json");
  const overridden = Object.fromEntries(Object.values(PATH_SPECS).map((spec) => [spec.envVar, `/x/${spec.envVar}`]));
  const all = loadConfig({ ...CLEAN_ENV, ...overridden });
  for (const [key, spec] of Object.entries(PATH_SPECS)) {
    assert.equal(all[key], `/x/${spec.envVar}`, `${key} must honor ${spec.envVar}`);
  }
});

test("runtime knobs: concurrency cap default 3, env override; runtime cap", () => {
  assert.equal(loadConfig(CLEAN_ENV).maxConcurrentRuns, 3);
  assert.equal(loadConfig({ ...CLEAN_ENV, DUDE2_MAX_CONCURRENT_RUNS: "5" }).maxConcurrentRuns, 5);
  // garbage falls back to default, never 0/infinite
  assert.equal(loadConfig({ ...CLEAN_ENV, DUDE2_MAX_CONCURRENT_RUNS: "banana" }).maxConcurrentRuns, 3);
  assert.equal(loadConfig(CLEAN_ENV).maxRuntimeMs, 4 * 60 * 60 * 1000);
  assert.equal(loadConfig({ ...CLEAN_ENV, DUDE2_MAX_RUNTIME_MS: "0" }).maxRuntimeMs, 0);
});

test("primary model default is deepseek/deepseek-v4.1-flash-1017, env-overridable", () => {
  assert.equal(loadConfig(CLEAN_ENV).model, "deepseek/deepseek-v4.1-flash-1017");
  assert.equal(loadConfig(CLEAN_ENV).modelProvider, "openrouter");
  assert.equal(
    loadConfig({ ...CLEAN_ENV, DUDE2_MODEL: "z-ai/glm-5.3" }).model,
    "z-ai/glm-5.3"
  );
});

test("assertIsolation throws when dude2 paths collide with v1 paths", () => {
  const env = { ...CLEAN_ENV, DUDE2_CONFIG_DIR: "/home/tester/.config/dude" };
  const cfg = loadConfig(env);
  assert.throws(() => assertIsolation(cfg, env), /collision/);
});

test("assertIsolation throws on a dude2 subdir nested inside v1 state", () => {
  const env = { ...CLEAN_ENV, DUDE2_WORKSPACE: "/home/tester/dude-workspace/dude2" };
  const cfg = loadConfig(env);
  assert.throws(() => assertIsolation(cfg, env), /collision/);
});

test("assertIsolation passes for the stock dude2 layout", () => {
  const cfg = loadConfig(CLEAN_ENV);
  assert.equal(assertIsolation(cfg), true);
});

test("default config dir does not collide with v1 under a clean home", () => {
  const env = { HOME: "/home/tester" };
  const cfg = loadConfig(env);
  assert.equal(assertIsolation(cfg, env), true);
});

test("wait function paths and interval are env-overridable", () => {
  const cfg = loadConfig(CLEAN_ENV);
  assert.equal(cfg.waitStateFile, "/home/tester/.config/dude2/wait-state.json");
  assert.equal(cfg.waitFunctionsDir, "/home/tester/.config/dude2/wait-functions.d");
  assert.equal(cfg.waitIntervalMs, 900000);
  assert.equal(cfg.waitFunctionsEnabled, true);
  const over = loadConfig({
    ...CLEAN_ENV,
    DUDE2_WAIT_STATE_FILE: "/x/wait-state.json",
    DUDE2_WAIT_FUNCTIONS_DIR: "/x/waits",
    DUDE2_WAIT_INTERVAL_MS: "60000",
    DUDE2_WAIT_FUNCTIONS_ENABLED: "0",
  });
  assert.equal(over.waitStateFile, "/x/wait-state.json");
  assert.equal(over.waitFunctionsDir, "/x/waits");
  assert.equal(over.waitIntervalMs, 60000);
  assert.equal(over.waitFunctionsEnabled, false);
});

test("default indexes are dude2-specific, not v1's ai-tasks.md/ai-projects.md", () => {
  const cfg = loadConfig(CLEAN_ENV);
  assert.equal(cfg.tasksFile, "/home/tester/vault/dude2-tasks.md");
  assert.equal(cfg.projectsFile, "/home/tester/vault/ai-projects-dude2.md");
});

test("obsidianDir: env-overridable (DUDE2_OBSIDIAN_DIR), sane default — v1 agent needs it at module load", () => {
  // default must be set (v1 index.js path.join's it at import time; an
  // unset OBSIDIAN_DIR crashed every dude2 run on 2026-11-13)
  assert.equal(loadConfig(CLEAN_ENV).obsidianDir, "/home/tester/vault");
  // env override wins (nix rule)
  const cfg = loadConfig({ ...CLEAN_ENV, DUDE2_OBSIDIAN_DIR: "/x/vault" });
  assert.equal(cfg.obsidianDir, "/x/vault");
});

test("reviewer: reviewDb default + env override, port/token/dirs", () => {
  const cfg = loadConfig(CLEAN_ENV);
  assert.equal(cfg.reviewDb, "/home/tester/.config/dude2/review/review.db");
  assert.equal(cfg.reviewPort, 4723);
  assert.equal(cfg.reviewSyncMs, 30_000);
  assert.equal(cfg.reviewToken, null);
  // amendment (john 2026-11-30): v1 import ON by default, clearly labelable
  assert.deepEqual(cfg.reviewExtraSessionDirs, ["/home/tester/.config/dude/sessions"]);

  const over = loadConfig({
    ...CLEAN_ENV,
    DUDE2_REVIEW_DB: "/x/review.db",
    DUDE2_REVIEW_PORT: "5123",
    DUDE2_REVIEW_SYNC_MS: "5000",
    DUDE2_REVIEW_TOKEN: "tok",
    DUDE2_REVIEW_EXTRA_SESSION_DIRS: " /a/sessions : /b/sessions ",
  });
  assert.equal(over.reviewDb, "/x/review.db");
  assert.equal(over.reviewPort, 5123);
  assert.equal(over.reviewSyncMs, 5000);
  assert.equal(over.reviewToken, "tok");
  assert.deepEqual(over.reviewExtraSessionDirs, ["/a/sessions", "/b/sessions"]);

  // an explicit empty value disables v1 import
  assert.deepEqual(loadConfig({ ...CLEAN_ENV, DUDE2_REVIEW_EXTRA_SESSION_DIRS: "" }).reviewExtraSessionDirs, []);
  // garbage port falls back to the default
  assert.equal(loadConfig({ ...CLEAN_ENV, DUDE2_REVIEW_PORT: "banana" }).reviewPort, 4723);
  // garbage/zero sync interval falls back too (0 would spin the timer)
  assert.equal(loadConfig({ ...CLEAN_ENV, DUDE2_REVIEW_SYNC_MS: "0" }).reviewSyncMs, 30_000);
});

test("reviewer: PATH_SPECS.reviewDb exists and isolation still passes", () => {
  assert.ok(PATH_SPECS.reviewDb);
  assert.equal(PATH_SPECS.reviewDb.envVar, "DUDE2_REVIEW_DB");
  assert.equal(assertIsolation(loadConfig(CLEAN_ENV), CLEAN_ENV), true);
});

test("nix module + AGENTS.md declare the reviewer surface (structural)", async () => {
  const fs = await import("fs");
  const path = await import("path");
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const nix = fs.readFileSync(path.join(root, "nix/dude-agent.nix"), "utf8");
  for (const needle of [
    "reviewDb",
    "reviewer.enable",
    "reviewer.port",
    "reviewer.tokenFile",
    "reviewer.extraSessionDirs",
    "reviewer.reviewDb",
    "dude2-reviewer.service",
    "DUDE2_REVIEW_DB",
    "DUDE2_REVIEW_EXTRA_SESSION_DIRS",
  ]) {
    assert.ok(nix.includes(needle), `nix module missing ${needle}`);
  }
  const agents = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
  assert.match(agents, /dude2-reviewer/);
  assert.match(agents, /parentSession/);
});
