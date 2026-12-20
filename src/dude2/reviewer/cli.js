#!/usr/bin/env node
/**
 * dude2-reviewer cli — parse args/env, sync sessions, serve the SPA.
 *
 * env-first (nix module supplies DUDE2_REVIEW_*), flags for local runs:
 *   --port 4723 --db path --session-dir path --extra-session-dirs a:b --token t
 */

import path from "path";
import { loadConfig } from "../config.js";
import { openReviewDb, syncSessions, startSessionSync, generateMissingTitles } from "./store.js";
import { openRouterTitleCall } from "./title.js";
import { createServer } from "./server.js";

/** pure arg/env parse (exported separately from main for tests).  * argv
*/
export function parseArgs(argv = [], env = process.env) {
  const out = {};
    /**
   */
const next = /**
 */(i) => {
    const v = argv[i + 1];
    if (v == null || v.startsWith("--")) throw new Error(`missing value for ${argv[i]}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") out.reviewPort = Number(next(i++));
    else if (a === "--db") out.reviewDb = next(i++);
    else if (a === "--session-dir") out.sessionDir = next(i++);
    else if (a === "--extra-session-dirs") out.reviewExtraSessionDirs = next(i++).split(":").map(/**
     */
    (s) => s.trim()).filter(Boolean);
    else if (a === "--token") out.reviewToken = next(i++);
    else if (a === "--help" || a === "-h") out.help = true;
    else if (!a.startsWith("-")) {
      // positional ignored: keep startup forgiving for systemd
    } else {
      throw new Error(`unknown flag ${a}`);
    }
  }
  if (out.reviewExtraSessionDirs === undefined && env.DUDE2_REVIEW_EXTRA_SESSION_DIRS !== undefined) {
    out.reviewExtraSessionDirs = env.DUDE2_REVIEW_EXTRA_SESSION_DIRS.split(":").map(/**
     */
    (s) => s.trim()).filter(Boolean);
  }
  return out;
}

/**
 */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const overrides = parseArgs(argv, env);
  if (overrides.help) {
    console.log("usage: dude2-reviewer [--port N] [--db path] [--session-dir path] [--extra-session-dirs a:b] [--token t]");
    return null;
  }
  const cfg = { ...loadConfig(env), ...overrides };
  // `--db`/config can point anywhere; ensure the parent is created by the store
  const db = openReviewDb(cfg);
  const summary = syncSessions(cfg, db);
  console.log(
    `dude2-reviewer: ${summary.total} session file(s), parsed ${summary.parsed}, skipped ${summary.skipped}, pruned ${summary.pruned}`,
  );
  // cli.js owns the boot sync; the scheduler keeps the db current afterwards
  // (periodic rescan + throttled rescan on GET so new sessions show up live).
  const sessionSync = startSessionSync(cfg, db, { intervalMs: cfg.reviewSyncMs });
  // titles: one mega-cheap model call per new session. no key -> deterministic
  // prompt/id fallback written by sync; this loop just upgrades them.
  const titleCall = env.OPENROUTER_API_KEY
    ? openRouterTitleCall({ apiKey: env.OPENROUTER_API_KEY })
    : null;
  /** @type {ReturnType<typeof setInterval>|null} */
  let titleTimer = null;
  if (titleCall) {
    /** @type {() => Promise<void>} */
    const tick = async () => {
      try {
        await generateMissingTitles(db, { model: cfg.desktopTitleModel, callModel: titleCall });
      } catch (e) {
        console.error(`dude2-reviewer: title generation failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    void tick();
    titleTimer = setInterval(tick, 60_000);
    titleTimer.unref?.();
  }
  const app = createServer({ cfg, db, sync: () => sessionSync.maybeSync() });
  const addr = await app.listen(cfg.reviewPort ?? 4723, "127.0.0.1");
  console.log(`dude2-reviewer listening on http://127.0.0.1:${addr.port} (db=${path.resolve(cfg.reviewDb)})`);
  const close = app.close;
  const wrapped = {
    ...app,
    close: () => {
      sessionSync.stop();
      if (titleTimer) clearInterval(titleTimer);
      return close();
    },
  };
  // keep shutdown tidy on systemd stop; unref'd timer won't hold us open
  process.once("SIGTERM", () => { sessionSync.stop(); if (titleTimer) clearInterval(titleTimer); });
  process.once("SIGINT", () => { sessionSync.stop(); if (titleTimer) clearInterval(titleTimer); });
  return { cfg, db, ...wrapped, sessionSync, address: addr };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith("cli.js");
if (isMain) {
  main().catch(/**
   */
  (e) => {
    console.error(`dude2-reviewer failed: ${e?.stack || e}`);
    process.exit(1);
  });
}
