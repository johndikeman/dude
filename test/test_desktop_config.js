import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig, PATH_SPECS, assertIsolation } from "../src/dude2/config.js";

test("desktop bridge/title config defaults", () => {
  const cfg = loadConfig({ HOME: "/home/tester" });
  assert.equal(cfg.desktopBridgePort, 4725);
  assert.equal(cfg.desktopBridgeTokenFile, null);
  assert.equal(cfg.desktopTitleModel, "openrouter/free");
  assert.ok(PATH_SPECS.desktopBridgeTokenFile);
  assert.equal(PATH_SPECS.desktopBridgeTokenFile.envVar, "DUDE2_DESKTOP_BRIDGE_TOKEN_FILE");
});

test("desktop env overrides win over defaults", () => {
  const cfg = loadConfig({
    HOME: "/home/tester",
    DUDE2_DESKTOP_BRIDGE_PORT: "4800",
    DUDE2_DESKTOP_BRIDGE_TOKEN_FILE: "/run/dude/token",
    DUDE2_DESKTOP_TITLE_MODEL: "cheap/model",
    DUDE2_DESKTOP_TITLE_MODEL_PROVIDER: "prov",
  });
  assert.equal(cfg.desktopBridgePort, 4800);
  assert.equal(cfg.desktopBridgeTokenFile, "/run/dude/token");
  assert.equal(cfg.desktopTitleModel, "cheap/model");
  assert.equal(cfg.desktopTitleModelProvider, "prov");
});

test("isolation still passes with desktop config", () => {
  assert.doesNotThrow(() => assertIsolation(loadConfig({ HOME: "/home/tester" })));
});
