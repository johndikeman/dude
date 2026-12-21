/**
 * desktop query bridge — loopback HTTP/NDJSON in front of the normal dude2
 * dispatcher. quick is trigger-parity with discord: it enqueues a real queue
 * prompt and streams that run's pi session jsonl. no provider calls here.
 */

import fs from "fs";
import http from "http";
import path from "path";
import { resolveDudeVersionHash } from "../version.js";
import { enqueueQuickRun, newestSessionFile, tailRunStream } from "./quick.js";

const BODY_LIMIT = 200_000;

/** permissive-but-local CORS for the packaged tauri webview (tauri://localhost). */
function corsHeaders(req) {
  const origin = String(req.headers.origin ?? "") || "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

/** @param {import("http").ServerResponse} res */
function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data), ...(res.__cors ?? {}) });
  res.end(data);
}

/** @param {import("http").IncomingMessage} req */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (/** @type {Buffer} */ c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/** read the optional bearer token from the configured file. never log it. */
export function readBridgeToken(cfg, fsMod = fs) {
  const file = cfg.desktopBridgeTokenFile;
  if (!file) return null;
  try {
    const token = fsMod.readFileSync(file, "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

/** constant-time-ish bearer check. */
function authorized(token, req) {
  if (!token) return true;
  const header = String(req.headers.authorization ?? "");
  const got = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (got.length !== token.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= got.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

/**
 * @param {{
 *   cfg: { sessionDir: string, model: string, desktopBridgePort?: number, desktopBridgeTokenFile?: string|null } & Record<string, any>,
 *   piSdk: { enqueue: (input: Record<string, unknown>) => unknown, isRunDone?: (runId: string) => boolean|Promise<boolean> },
 *   fsMod?: typeof fs,
 *   probe?: (() => Promise<boolean>|boolean)|null,
 * }} args
 */
export function createBridge({ cfg, piSdk, fsMod = fs, probe = null }) {
  const token = readBridgeToken(cfg, fsMod);
  const version = resolveDudeVersionHash({ env: { ...process.env, DUDE2_VERSION_HASH: process.env.DUDE2_VERSION_HASH } });
  let reachable = false;
  let probing = null;

  const checkHealth = async () => {
    if (!probe) return false;
    if (!probing) {
      probing = Promise.resolve()
        .then(probe)
        .then((/** @type {any} */ result) => (typeof result === "object" ? Boolean(result?.reviewer) : Boolean(result)))
        .catch(() => false)
        .finally(() => { probing = null; });
    }
    reachable = await probing;
    return reachable;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = decodeURIComponent(url.pathname);
    // tauri webviews have their own origin; allow the bridge preflight so
    // quick NDJSON can stream without going through a command shim.
    res.__cors = corsHeaders(req);
    if (req.method === "OPTIONS") {
      res.writeHead(204, res.__cors);
      res.end();
      return;
    }
    if (!authorized(token, req)) return json(res, 401, { error: "unauthorized" });

    try {
      if (req.method === "GET" && p === "/api/health") {
        const ok = await checkHealth();
        return json(res, 200, { ok: true, version, model: cfg.model, reviewer: ok });
      }

      if (req.method === "POST" && p === "/api/quick") {
        const body = await readBody(req);
        const prompt = String(body?.prompt ?? "").trim();
        if (!prompt) return json(res, 400, { error: "prompt is required" });
        // follow-up mode: when a parent run id is supplied, continue that
        // session instead of starting a brand-new one. `resume` defaults on
        // when a parentRunId is present; the run keeps the same transcript.
        const parentRunId = String(body?.parentRunId ?? "").trim() || null;
        const resume = Boolean(parentRunId) && body?.resume !== false;
        let args = [];
        let streamDir = null;
        if (resume) {
          const file = newestSessionFile(cfg.sessionDir, parentRunId, fsMod);
          if (file) {
            args = ["--resume-session", file];
            streamDir = path.dirname(file);
          }
        }
        let enqueued;
        try {
          enqueued = enqueueQuickRun({
            enqueue: piSdk.enqueue,
            prompt,
            context: body?.context ?? null,
            // only set lineage when this is a fresh child; a resumed run
            // continues the same conversation, so keep the api trigger.
            parentRunId: resume ? null : parentRunId,
            args,
          });
        } catch (e) {
          return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
        const runId = enqueued.runId;
        res.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          ...res.__cors,
        });
        /** @param {Record<string, unknown>} event */
        const send = (event) => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`${JSON.stringify({ ...event, runId })}\n`);
        };
        send({ type: "run", runId });
        const ac = new AbortController();
        let closed = false;
        req.on("close", () => {
          closed = true;
          ac.abort();
        });
        const runDone = piSdk.isRunDone;
        try {
          await tailRunStream({
            cfg,
            runId,
            fsMod,
            dir: streamDir,
            signal: ac.signal,
            onEvent: (event) => {
              if (event.type === "done") send({ type: "done", runId });
              else send({ ...event, runId });
            },
            isDone: runDone ? () => runDone(runId) : null,
          });
        } catch (e) {
          if (!closed) send({ type: "error", message: e instanceof Error ? e.message : String(e), runId });
        }
        if (!closed) {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      if (req.method === "POST" && p === "/api/full") {
        const body = await readBody(req);
        const runId = String(body?.runId ?? "").trim();
        if (!runId) return json(res, 400, { error: "runId is required" });
        // never enqueue here: quick already owns the run.
        return json(res, 200, { runId });
      }

      return json(res, 404, { error: "not found" });
    } catch (e) {
      const status = Number(/** @type {any} */ (e)?.status) || 500;
      return json(res, status, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  return {
    server,
    /** @param {string} [host] @param {number} [port] */
    listen(host = "127.0.0.1", port = cfg.desktopBridgePort ?? 4725) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      });
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((/** @type {(v?:any)=>void} */ resolve) => {
        const timer = setTimeout(resolve, 50);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}
