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
