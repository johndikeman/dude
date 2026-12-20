import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

function uiFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "vendor" ? [] : uiFiles(full);
    return /\.(?:js|html)$/.test(entry.name) ? [full] : [];
  });
}

function registeredCommands() {
  const main = read("desktop/src-tauri/src/main.rs");
  const block = main.match(/generate_handler!\[([\s\S]*?)\]/)?.[1] ?? "";
  return new Set([...block.matchAll(/commands::([a-z_][a-z0-9_]*)/g)].map((m) => m[1]));
}

function invokedCommands() {
  const names = new Set();
  const patterns = [
    /(?:reviewerCommand|command|invoke|fn)\(\s*["']([a-z_][a-z0-9_]*)["']/g,
    /["'](health|list_sessions|session_detail|rate_session|annotate_item|save_progress|open_full|config)["']/g,
  ];
  for (const file of uiFiles(path.join(root, "desktop/ui"))) {
    const text = fs.readFileSync(file, "utf8");
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) names.add(match[1]);
    }
  }
  return names;
}

test("every command invoked by the ui is registered in the tauri handler", () => {
  const registered = registeredCommands();
  const invoked = invokedCommands();
  // config is injected/available to the shell even though app.js reads the
  // global directly; keep it in the handler for the settings surface.
  invoked.add("config");
  for (const name of invoked) {
    assert.ok(registered.has(name), `ui invokes '${name}' but main.rs does not register it`);
  }
  for (const name of ["config", "health", "list_sessions", "session_detail", "rate_session", "annotate_item", "save_progress", "open_full"]) {
    assert.ok(registered.has(name), `missing command '${name}'`);
  }
});

test("tauri injects merged config before app.js and opens the quick route", () => {
  const main = read("desktop/src-tauri/src/main.rs");
  const config = read("desktop/src-tauri/src/config.rs");
  const conf = JSON.parse(read("desktop/src-tauri/tauri.conf.json"));
  assert.match(main, /webview_script\(&config, quick\)/);
  assert.match(main, /initialization_script\(script\)/);
  assert.match(main, /index\.html\?quick=1/);
  assert.match(config, /window\.__DUDE2_CONFIG__/);
  assert.match(config, /window\.__DUDE2_QUICK__/);
  assert.equal(conf.app.withGlobalTauri, true, "UI uses globalThis.__TAURI__");
  assert.deepEqual(conf.app.windows, [], "windows are built in setup so init_script runs first");
});

test("command layer proxies the real reviewer and bridge routes", () => {
  const commands = read("desktop/src-tauri/src/commands.rs");
  for (const route of ["api", "overview", "sessions", "rating", "annotation", "progress", "health"]) {
    assert.match(commands, new RegExp(`"${route}"`), `missing reviewer/bridge route ${route}`);
  }
  assert.match(commands, /auth_header/);
  assert.match(commands, /fn open_full/);
});

test("bridge allows tauri webview CORS preflight for quick streaming", () => {
  const bridge = read("src/dude2/desktop/bridge.js");
  assert.match(bridge, /access-control-allow-origin/);
  assert.match(bridge, /access-control-allow-methods/);
  assert.match(bridge, /req\.method === "OPTIONS"/);
});
