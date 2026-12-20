import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (p) => fs.readFileSync(p, "utf8");

test("flake exposes desktop packages and module", () => {
  const flake = read("flake.nix");
  for (const name of ["cartograph-font", "dude2-desktop-ui", "dude2-desktop", "dude2-android"]) {
    assert.match(flake, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(flake, /homeManagerModules/);
  assert.match(flake, /dude2-desktop\s*=/);
});

test("desktop module declares the nix contract and generated config", () => {
  const nix = read("nix/dude2-desktop.nix");
  for (const opt of ["enable", "package", "url", "bridgeUrl", "quickKey", "keymap", "theme", "qtPicsDir", "font", "autostart", "android"]) {
    assert.match(nix, new RegExp(`\\b${opt}\\b`), `missing option ${opt}`);
  }
  assert.match(nix, /config\.json/);
  assert.match(nix, /dude2\.lua/);
  assert.match(nix, /\.desktop/);
});

test("bridge service/options are declared in the agent module", () => {
  const nix = read("nix/dude-agent.nix");
  for (const opt of ["desktopBridge", "enable", "port", "tokenFile", "titleModel"]) {
    assert.match(nix, new RegExp(opt));
  }
  assert.match(nix, /dude2-desktop-bridge/);
  assert.match(nix, /DUDE2_DESKTOP_BRIDGE_PORT/);
});

test("android project/lock and install docs are committed", () => {
  assert.ok(fs.existsSync("desktop/src-tauri/gen/android"));
  assert.ok(fs.existsSync("desktop/gradle2nix.lock"));
  const readme = read("desktop/README.md");
  assert.match(readme, /adb install/);
  assert.match(readme, /unsigned apk/i);
  assert.match(readme, /sideload/i);
});
