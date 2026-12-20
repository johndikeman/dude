#!/usr/bin/env node
/**
 * shot.mjs — zero-dependency headless-chromium screenshot tool with CDP.
 *
 * why: an LLM can't see a UI. this renders it for real and writes a PNG that
 * the `read` tool returns as an image attachment, so the model can visually
 * check layout, centering, spacing, contrast, and "is anything actually there".
 *
 * it drives Chromium over the DevTools protocol using node's global WebSocket
 * (node >= 22). no npm deps, no puppeteer/playwright.
 *
 * usage:
 *   shot.mjs <target> [flags]
 *
 * target:
 *   https://...            a live url
 *   ./file.html            a local file (resolved to file://)
 *
 * flags:
 *   --out <path>           png output (default ./screenshot.png)
 *   --window <WxH>         viewport, e.g. 1100x820 (default 1280x800)
 *   --full-page            capture the whole scrollable page
 *   --wait-ms <n>          wait n ms after load before capture (default 400)
 *   --wait-selector <sel>  wait until this selector exists before capture
 *   --inject <file.js>     run this JS before any page script (config + mocks)
 *   --js <inline>          inline version of --inject (repeatable)
 *   --scale <n>            device scale factor (2 = crisp/retina)
 *   --dark                 force prefers-color-scheme: dark
 *   --keep-open            leave chromium running and print the ws endpoint
 *   --verbose              print protocol/console noise
 *
 * exit code 0 = png written, non-zero = failure. prints the png path on stdout.
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = {
    target: null,
    out: "screenshot.png",
    width: 1280,
    height: 800,
    fullPage: false,
    waitMs: 400,
    waitSelector: null,
    injects: [],
    scale: 1,
    dark: false,
    keepOpen: false,
    verbose: false,
    evals: [],
  };
  const need = (i) => {
    if (i + 1 >= argv.length) throw new Error(`missing value for ${argv[i]}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opts.out = need(i++);
    else if (a === "--window") {
      const m = /^(\d+)x(\d+)$/.exec(need(i++));
      if (!m) throw new Error("--window must be WxH, e.g. 1100x820");
      opts.width = Number(m[1]);
      opts.height = Number(m[2]);
    } else if (a === "--full-page") opts.fullPage = true;
    else if (a === "--wait-ms") opts.waitMs = Number(need(i++));
    else if (a === "--wait-selector") opts.waitSelector = need(i++);
    else if (a === "--inject") opts.injects.push({ file: need(i++) });
    else if (a === "--js") opts.injects.push({ js: need(i++) });
    else if (a === "--scale") opts.scale = Number(need(i++));
    else if (a === "--dark") opts.dark = true;
    else if (a === "--keep-open") opts.keepOpen = true;
    else if (a === "--verbose") opts.verbose = true;
    else if (a === "--eval") opts.evals.push(need(i++));
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else if (!opts.target) opts.target = a;
    else throw new Error(`unexpected arg ${a}`);
  }
  if (!opts.target) throw new Error("target is required (url or file)");
  return opts;
}

function resolveTarget(target) {
  if (/^https?:\/\//.test(target) || target.startsWith("file://") || target === "about:blank") {
    return target;
  }
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  return pathToFileURL(abs).href;
}

function findBrowser() {
  const explicit = process.env.SHOT_BROWSER_BIN;
  if (explicit) return explicit;
  const names = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "brave", "brave-browser"];
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        if (fs.existsSync(p)) return p;
      } catch {}
    }
  }
  // nix fallback: pick the newest chromium in the store.
  try {
    const stores = fs
      .readdirSync("/nix/store")
      .filter((d) => /-chromium-\d/.test(d))
      .sort()
      .reverse();
    for (const d of stores) {
      const p = `/nix/store/${d}/bin/chromium`;
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  throw new Error("no chromium found; set SHOT_BROWSER_BIN");
}

function httpGetJson(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: urlPath, timeout: 5000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("devtools http timeout")));
  });
}

async function waitForDevtools(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      return await httpGetJson(port, "/json/version");
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error("chromium devtools did not come up");
}

/** minimal CDP client over one websocket, with sessionId routing (flatten). */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (msg.id != null) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`));
          else p.resolve(msg.result);
        }
      } else {
        for (const l of this.listeners) l(msg);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`cdp timeout: ${method}`));
        }
      }, 30000);
    });
  }
  once(method, sessionId) {
    return new Promise((resolve) => {
      const fn = (msg) => {
        if (msg.method === method && (!sessionId || msg.sessionId === sessionId)) {
          this.listeners.delete(fn);
          resolve(msg.params);
        }
      };
      this.listeners.add(fn);
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

/** tiny static server so ES-module pages work (file:// blocks module imports). */
function startStaticServer(rootDir) {
  const root = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    let file = path.join(root, pathname);
    if (!file.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!fs.existsSync(file)) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function readInjects(opts) {
  const out = [];
  for (const inj of opts.injects) {
    if (inj.js != null) out.push(inj.js);
    else if (inj.file) out.push(fs.readFileSync(path.resolve(inj.file), "utf8"));
  }
  // always expose the shot context so pages can adapt.
  out.unshift("window.__SHOT__ = true;");
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let staticServer = null;
  let targetUrl;
  if (/^https?:\/\//.test(opts.target) || opts.target.startsWith("file://") || opts.target === "about:blank") {
    targetUrl = opts.target;
  } else {
    // local path: serve over http so ES module imports aren't blocked by file://.
    const abs = path.resolve(opts.target);
    if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
    const dir = fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
    const entry = fs.statSync(abs).isDirectory() ? "index.html" : path.basename(abs);
    const served = await startStaticServer(dir);
    staticServer = served.server;
    targetUrl = `http://127.0.0.1:${served.port}/${encodeURIComponent(entry)}`;
  }
  const browser = findBrowser();
  const outPath = path.resolve(opts.out);

  const userDataDir = fs.mkdtempSync("/tmp/shot-chrome-");
  const port = 9300 + Math.floor(Math.random() * 500);
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--force-device-scale-factor=" + opts.scale,
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + userDataDir,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
  ];
  if (opts.dark) args.push("--force-dark-mode");

  const child = spawn(browser, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c.toString();
    if (opts.verbose) process.stderr.write(c);
  });

  const cleanup = () => {
    try {
      child.kill("SIGKILL");
    } catch {}
    try {
      staticServer?.close();
    } catch {}
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  };

  try {
    await waitForDevtools(port);
    const version = await httpGetJson(port, "/json/version");
    const browserWs = version.webSocketDebuggerUrl;
    if (!browserWs) throw new Error("no browser websocket endpoint");

    const ws = new WebSocket(browserWs);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const cdp = new CDP(ws);

    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);

    // collect console + uncaught exceptions so blank screens explain themselves.
    const consoleLines = [];
    cdp.listeners.add((msg) => {
      if (msg.sessionId && msg.sessionId !== sessionId) return;
      if (msg.method === "Runtime.consoleAPICalled") {
        const text = (msg.params.args || [])
          .map((a) => a.value ?? a.description ?? a.type)
          .join(" ");
        consoleLines.push(`[${msg.params.type}] ${text}`);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        consoleLines.push(`[uncaught] ${d.exception?.description || d.text}`);
      }
    });

    if (opts.dark) {
      await cdp.send(
        "Emulation.setEmulatedMedia",
        { features: [{ name: "prefers-color-scheme", value: "dark" }] },
        sessionId,
      );
    }
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: opts.scale,
        mobile: false,
      },
      sessionId,
    );

    for (const js of await readInjects(opts)) {
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: js }, sessionId);
    }

    const loaded = cdp.once("Page.loadEventFired", sessionId);
    await cdp.send("Page.navigate", { url: targetUrl }, sessionId);
    await Promise.race([loaded, new Promise((r) => setTimeout(r, 10000))]);

    if (opts.waitSelector) {
      const deadline = Date.now() + 10000;
      let found = false;
      while (Date.now() < deadline) {
        const res = await cdp.send(
          "Runtime.evaluate",
          { expression: `!!document.querySelector(${JSON.stringify(opts.waitSelector)})`, returnByValue: true },
          sessionId,
        );
        if (res.result?.value) {
          found = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!found) throw new Error(`selector never appeared: ${opts.waitSelector}`);
    }

    for (const expr of opts.evals) {
      const res = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
      const val = res.result?.value;
      process.stderr.write(`eval ${expr.slice(0, 60)} => ${typeof val === "string" ? val : JSON.stringify(val)}\n`);
    }

    if (opts.waitMs > 0) await new Promise((r) => setTimeout(r, opts.waitMs));

    const shot = await cdp.send(
      "Page.captureScreenshot",
      { format: "png", captureBeyondViewport: opts.fullPage, fromSurface: true },
      sessionId,
    );
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));

    if (consoleLines.length) {
      process.stderr.write(`console:\n${consoleLines.join("\n")}\n`);
    }

    if (opts.keepOpen) {
      process.stdout.write(`${outPath}\n${browserWs}\n`);
      process.stdin.resume();
      return;
    }

    cleanup();
    process.stdout.write(outPath + "\n");
  } catch (err) {
    cleanup();
    if (opts.verbose && stderr) process.stderr.write(stderr);
    throw err;
  }
}

main().catch((err) => {
  process.stderr.write(`shot: ${err.message}\n`);
  process.exit(1);
});
