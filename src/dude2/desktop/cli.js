#!/usr/bin/env node
/**
 * dude2-desktop-bridge — loopback bridge for the tauri desktop/android app.
 * quick enqueues a normal dude2 run and streams its session jsonl; full just
 * returns the same run id so the single app window can expand onto it.
 */

import { loadConfig } from "../config.js";
import { openQueue, enqueue } from "../queue.js";
import { createBridge } from "./bridge.js";

/**
 * parse argv/env without touching process state so tests can table-drive it.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ mode: "bridge"|"quick"|"full", port: number|null, help: boolean }}
 */
export function parseArgs(argv, env = process.env) {
  let mode = /** @type {"bridge"|"quick"|"full"} */ ("bridge");
  let port = null;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--quick") mode = "quick";
    else if (arg === "--full") mode = "full";
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--port") {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) throw new Error(`invalid --port ${raw}`);
      port = n;
    } else if (arg.startsWith("--port=")) {
      const n = Number(arg.slice(7));
      if (!Number.isInteger(n) || n < 0) throw new Error(`invalid --port ${arg.slice(7)}`);
      port = n;
    } else {
      throw new Error(`unknown flag ${arg}`);
    }
  }
  if (port == null && env.DUDE2_DESKTOP_BRIDGE_PORT != null && env.DUDE2_DESKTOP_BRIDGE_PORT !== "") {
    const n = Number(env.DUDE2_DESKTOP_BRIDGE_PORT);
    if (Number.isInteger(n) && n >= 0) port = n;
  }
  return { mode, port, help };
}

/** reviewer reachability probe; never throws. */
async function reviewerProbe(cfg) {
  const base = cfg.desktopReviewerUrl || "http://127.0.0.1:4723";
  /** @type {Record<string,string>} */
  const headers = {};
  if (cfg.reviewToken) headers.authorization = `Bearer ${cfg.reviewToken}`;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2000);
    const res = await fetch(`${String(base).replace(/\/$/, "")}/api/stats`, { headers, signal: ac.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv, env);
  if (args.help) {
    console.log("usage: dude2-desktop-bridge [--quick|--full] [--port N]");
    return null;
  }
  const cfg = loadConfig(env);
  if (args.port != null) cfg.desktopBridgePort = args.port;
  const db = openQueue(cfg.queueDb);
  const piSdk = {
    enqueue: (/** @type {Record<string, unknown>} */ input) => enqueue(db, /** @type {any} */ (input)),
    isRunDone: (/** @type {string} */ runId) => {
      const row = db.prepare("SELECT status FROM queue WHERE run_id = ? ORDER BY id DESC LIMIT 1").get(runId);
      return row?.status === "done" || row?.status === "failed";
    },
  };
  const bridge = createBridge({ cfg, piSdk, probe: () => reviewerProbe(cfg) });
  const addr = await bridge.listen("127.0.0.1", Number(cfg.desktopBridgePort));
  console.log(`dude2-desktop-bridge listening on ${JSON.stringify(addr)} (${args.mode})`);
  return bridge;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`dude2-desktop-bridge: ${e?.message || e}`);
    process.exit(1);
  });
}
