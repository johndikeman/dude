import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.join(process.cwd(), "desktop/ui");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("desktop ui has the required shell ids", () => {
  const html = read("index.html");
  for (const id of ["carousel", "cards", "search", "session-preview", "annotate", "quick", "connection-state", "qt-layer", "conversation", "conversation-items", "conversation-input"]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
});

test("desktop ui has no external/CDN refs and vendors gsap", () => {
  const files = ["index.html", "style.css", "app.js"];
  for (const file of files) {
    const text = read(file);
    assert.doesNotMatch(text, /(?:src|href)=["']https?:\/\//i, `${file} has an external asset ref`);
    assert.doesNotMatch(text, /url\(\s*["']?https?:\/\//i, `${file} has an external css url`);
  }
  const gsap = read("vendor/gsap.min.js");
  assert.match(gsap.slice(0, 300), /GSAP 3\.13\.0/);
  assert.match(gsap.slice(0, 500), /@license/);
});

test("Cartograph is local with a system fallback", () => {
  const css = read("style.css");
  assert.match(css, /@font-face/);
  assert.match(css, /fonts\/cartograph\.otf/);
  assert.match(css, /system-ui/);
  assert.ok(fs.existsSync(path.join(root, "fonts/cartograph.otf")));
  assert.doesNotMatch(css, /@import\s+url\(/);
});

test("panels are centered, not shoved to the bottom-right", () => {
  const css = read("style.css");
  const panel = (css.match(/\.panel\s*\{[^}]*\}/s) || [""])[0];
  assert.match(panel, /left:\s*50%/);
  assert.match(panel, /translateX\(-50%\)/);
  assert.doesNotMatch(panel, /translateX\(50%\)/);
  assert.doesNotMatch(panel, /inset:\s*auto/);
});

test("quick submit surfaces bridge errors instead of failing silently", () => {
  const app = read("app.js");
  assert.match(app, /catch \(err\)/);
  assert.match(app, /no bridge configured|bridge/);
});

test("ui boots with visible logging and a failure overlay", () => {
  const html = read("index.html");
  assert.match(html, /id="boot-status"/);
  assert.match(html, /id="boot-status-error"/);
  const bootAt = html.indexOf('src="boot.js"');
  const appAt = html.indexOf('src="app.js"');
  assert.ok(bootAt >= 0 && appAt > bootAt, "boot.js must run before app.js");

  const app = read("app.js");
  assert.match(app, /from "\.\/log\.js"/);
  assert.match(app, /markBooted\(\)/);
  assert.match(app, /boot failed/);

  const boot = read("boot.js");
  assert.match(boot, /installErrorHandlers/);
  assert.match(boot, /startBootWatchdog/);

  const log = read("log.js");
  assert.match(log, /desktop_log/);
  assert.match(log, /unhandledrejection/);
});
