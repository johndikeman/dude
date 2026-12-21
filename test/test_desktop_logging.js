import assert from "node:assert/strict";
import test from "node:test";
import {
  createLogger,
  formatArg,
  installErrorHandlers,
  startBootWatchdog,
  showBootFailure,
  trimMessage,
} from "../desktop/ui/log.js";

function fakeDom() {
  const elements = {
    "boot-status": { dataset: {} },
    "boot-status-detail": { textContent: "" },
    "boot-status-error": { hidden: true, textContent: "" },
  };
  return { doc: { body: { dataset: {} }, getElementById: (id) => elements[id] ?? null }, elements };
}

test("logger forwards to the rust command and console", () => {
  const calls = [];
  const consoleLines = [];
  const log = createLogger({
    invoke: (name, args) => { calls.push([name, args]); return Promise.resolve(); },
    sink: { log: (line) => consoleLines.push(line), warn: () => {}, error: () => {} },
  });
  const line = log.info("boot", "starting", { quick: true });
  assert.equal(line, 'info boot: starting {"quick":true}');
  assert.deepEqual(calls, [["desktop_log", { level: "info", target: "boot", message: 'starting {"quick":true}' }]]);
  assert.equal(consoleLines[0], '[dude2] info boot: starting {"quick":true}');
});

test("formatting is safe and bounded", () => {
  assert.match(formatArg(new Error("boom")), /^Error: boom/);
  assert.equal(formatArg({ a: 1 }), '{"a":1}');
  const circular = {};
  circular.self = circular;
  assert.equal(formatArg(circular), "[object Object]");
  assert.ok(trimMessage("x".repeat(5000)).length <= 4001);
});

test("uncaught errors are logged and shown in the boot overlay", () => {
  const { doc, elements } = fakeDom();
  const previous = globalThis.document;
  globalThis.document = doc;
  try {
    const listeners = {};
    const target = { addEventListener: (name, fn) => { listeners[name] = fn; } };
    const lines = [];
    const logger = { error: (...args) => lines.push(args.join(" ")) };
    installErrorHandlers({ logger, target });
    listeners.error({ message: "module blew up", filename: "app.js", lineno: 4, colno: 2 });
    assert.match(lines[0], /module blew up/);
    assert.equal(elements["boot-status"].dataset.state, "error");
    assert.equal(elements["boot-status-detail"].textContent, "failed to render");
    assert.match(elements["boot-status-error"].textContent, /module blew up/);

    listeners.unhandledrejection({ reason: new Error("async boom") });
    assert.match(lines[1], /async boom/);
  } finally {
    globalThis.document = previous;
  }
});

test("watchdog only complains if the shell never marks itself booted", () => {
  const { doc, elements } = fakeDom();
  const previous = globalThis.document;
  globalThis.document = doc;
  try {
    let timer = null;
    const lines = [];
    const logger = { error: (...args) => lines.push(args.join(" ")) };
    startBootWatchdog({ logger, timeout: 1234, set: (fn, ms) => { timer = { fn, ms }; return 1; } });
    assert.equal(timer.ms, 1234);
    timer.fn();
    assert.match(lines[0], /did not finish booting within 1234ms/);
    assert.equal(elements["boot-status"].dataset.state, "error");

    doc.body.dataset.dude2Booted = "1";
    timer.fn();
    assert.equal(lines.length, 1);
  } finally {
    globalThis.document = previous;
  }
});

test("showBootFailure is a no-op without a document", () => {
  const previous = globalThis.document;
  globalThis.document = undefined;
  try {
    assert.doesNotThrow(() => showBootFailure("nothing to render"));
  } finally {
    globalThis.document = previous;
  }
});
