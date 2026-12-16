/**
 * session reviewer http server — node stdlib only (no express, no npm).
 *
 * binds 127.0.0.1 only; tailscale serve provides transport. auth is optional
 * (tailnet-only by default, bearer token if DUDE2_REVIEW_TOKEN is set).
 * serves the mobile SPA and a small JSON api over the review db.
 */

import fs from "fs";
import http from "http";
import path from "path";
import zlib from "zlib";
import { once } from "events";
import { fileURLToPath } from "url";
import {
  listSessions,
  getSession,
  getItem,
  annotateSession,
  annotateItem,
  saveProgress,
  buildTree,
  overview,
  overviewRows,
  stats,
} from "./store.js";
import { truncatePreview } from "./parse.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(MODULE_DIR, "public");
const PREVIEW_LIMIT = 8192;
const FULL_LIMIT = 32768;
const BODY_LIMIT = 1_000_000;

/**
 * an Error carrying an HTTP status for the JSON error handler.
 * @param {string} message
 * @param {number} status
 * @returns {Error & { status: number }}
 */
function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/** @type {Record<string, string>} */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

/**
 * @param {any} res
 */
function acceptsGzip(res) {
  return /\bgzip\b/.test(String(res.req?.headers?.["accept-encoding"] ?? ""));
}

/**
 * @param {any} res
 * @param {any} status
 * @param {any} body
 */
function json(res, status, body) {
  let payload = Buffer.from(JSON.stringify(body));
  /** @type {Record<string, string|number>} */
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  // the overview/session payloads are a few hundred KB of highly repetitive
  // json; gzip takes them down by ~90% for phones on tailscale.
  if (payload.length > 1024 && acceptsGzip(res)) {
    payload = zlib.gzipSync(payload);
    headers["content-encoding"] = "gzip";
    headers.vary = "accept-encoding";
  }
  headers["content-length"] = payload.length;
  res.writeHead(status, headers);
  res.end(payload);
}

const STREAM_FIRST_BATCH = 40;
const STREAM_BATCH = 80;

/**
 * NDJSON overview stream: stats, then tree-ordered session rows in small
 * batches, then the compact tree. the first batch leaves the server almost
 * immediately so the reviewer paints before the full payload is transferred.
  * @param {any} req
 * @param {any} res
 * @param {any} db
 * @param {any} opts
*/
async function streamOverview(req, res, db, opts) {
  const { rows, tree, stats: totals } = overviewRows(db, opts);
  const gzip = acceptsGzip(res);
  /** @type {Record<string, string|number>} */
  const headers = {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
  };
  if (gzip) {
    headers["content-encoding"] = "gzip";
    headers.vary = "accept-encoding";
  }
  res.writeHead(200, headers);

  let sink = res;
  let gz = null;
  if (gzip) {
    gz = zlib.createGzip({ level: 6 });
    gz.on("error", () => res.destroy());
    gz.pipe(res);
    sink = gz;
  }
  let closed = false;
  const onClose = () => {
    closed = true;
    gz?.destroy();
  };
  res.on("close", onClose);

  const flush = () =>
    new Promise(/**
     * @param {any} resolve
     */
    (resolve) => {
      if (!gz) return resolve(undefined);
      gz.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve(undefined));
    });
    /**
   * @param {any} obj
   */
const write = /**
 * @param {any} obj
 */async (obj) => {
    if (closed) return false;
    if (!sink.write(`${JSON.stringify(obj)}\n`)) {
      await Promise.race([once(sink, "drain"), once(res, "close")]);
    }
    return !closed;
  };

  if (!(await write({ type: "stats", stats: totals }))) return;
  let offset = 0;
  const first = rows.slice(0, STREAM_FIRST_BATCH);
  offset = first.length;
  if (first.length && !(await write({ type: "sessions", rows: first }))) return;
  await flush();

  while (offset < rows.length) {
    const batch = rows.slice(offset, offset + STREAM_BATCH);
    offset += batch.length;
    if (!(await write({ type: "sessions", rows: batch }))) return;
  }
  await write({ type: "tree", tree });
  res.off("close", onClose);
  if (gz) gz.end();
  else res.end();
}

/**
 * @param {any} header
 * @param {any} name
 */
function cookieValue(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/**
 * @param {any} cfg
 * @param {any} req
 */
function authorized(cfg, req) {
  if (!cfg.reviewToken) return true;
  const auth = req.headers.authorization ?? "";
  if (auth === `Bearer ${cfg.reviewToken}`) return true;
  return cookieValue(req.headers.cookie, "review_token") === cfg.reviewToken;
}

/**
 * @param {any} req
 * @param {any} limit
 */
function readBody(req, limit = BODY_LIMIT) {
  return new Promise(/**
   * @param {any} resolve
   * @param {any} reject
   */
  (resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", /**
     * @param {any} chunk
     */
    (chunk) => {
      if (tooLarge) return; // drain the rest so the 413 can be written
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        reject(httpError("payload too large", 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(httpError("invalid json", 400));
      }
    });
    req.on("error", reject);
  });
}

/**
 * cap an item for the detail/list payload. keeps small fixtures intact, drops
 * full-body fields, and keeps the serialized item around 8 KB. system prompts
 * are exempt: they are small and truncating them hid the skills manifest.
  * @param {any} item
 * @param {any} limit
*/
export function previewItem(item, limit = PREVIEW_LIMIT) {
  if (item?.kind === "systemPrompt") {
    const clone = JSON.parse(JSON.stringify(item));
    delete clone.fullText;
    delete clone.fullThinking;
    if (typeof clone.text === "string") clone.truncated = false;
    return clone;
  }
  const clone = JSON.parse(JSON.stringify(item));
  delete clone.fullText;
  delete clone.fullThinking;
  if (typeof clone.text === "string") clone.text = truncatePreview(clone.text, Math.min(limit - 512, 4096));
  if (typeof clone.thinking === "string") clone.thinking = truncatePreview(clone.thinking, 2048);
  if (typeof clone.arguments !== "undefined") {
    const s = JSON.stringify(clone.arguments);
    if (s && s.length > 2048) clone.arguments = truncatePreview(s, 2048);
  }
  if (clone.result) {
    const full = clone.result.text ?? clone.result.preview ?? "";
    clone.result.preview = truncatePreview(full, Math.min(limit - 1024, 4096));
    clone.result.truncated = Boolean(clone.result.truncated) || full.length > clone.result.preview.length;
    delete clone.result.text;
  }
  if (Buffer.byteLength(JSON.stringify(clone)) <= limit) return clone;
  return {
    id: clone.id,
    kind: clone.kind,
    ts: clone.ts,
    model: clone.model ?? null,
    annotation: clone.annotation ?? null,
    preview: truncatePreview(JSON.stringify(clone), limit - 64),
    truncated: true,
  };
}

/** cap an item for the lazy full-body endpoint (32 KB per string body).  * @param {any} item
 * @param {any} limit
*/
export function fullItem(item, limit = FULL_LIMIT) {
  const clone = JSON.parse(JSON.stringify(item));
  if (typeof clone.text === "string") clone.text = truncatePreview(clone.text, limit);
  if (typeof clone.fullText === "string") clone.fullText = truncatePreview(clone.fullText, limit);
  if (typeof clone.thinking === "string") clone.thinking = truncatePreview(clone.thinking, limit);
  if (typeof clone.fullThinking === "string") clone.fullThinking = truncatePreview(clone.fullThinking, limit);
  if (clone.result) {
    if (typeof clone.result.text === "string") clone.result.text = truncatePreview(clone.result.text, limit);
    if (typeof clone.result.preview === "string") clone.result.preview = truncatePreview(clone.result.preview, limit);
  }
  return clone;
}

/**
 * @param {any} req
 * @param {any} res
 * @param {any} urlPath
 * @param {any} fsMod
 */
function serveStatic(req, res, urlPath, fsMod) {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  // shared.js is the one module shared verbatim with node; serve it from the
  // module dir instead of duplicating it into public/.
  const full = rel === "shared.js" ? path.join(MODULE_DIR, "shared.js") : path.resolve(PUBLIC_DIR, rel);
  if (rel !== "shared.js" && !full.startsWith(PUBLIC_DIR + path.sep)) return json(res, 404, { error: "not found" });
  let data;
  try {
    data = fsMod.readFileSync(full);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "content-length": data.length,
    "cache-control": "no-cache",
  });
  res.end(data);
}

/** create the server. port 0 is allowed for ephemeral tests.  * @param {any} arg0
*/
export function createServer({ cfg, db, fsMod = fs, sync = null }) {
  const server = http.createServer(/**
   * @param {any} req
   * @param {any} res
   */
  async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = decodeURIComponent(url.pathname);
    if (!authorized(cfg, req)) return json(res, 401, { error: "unauthorized" });
    // a GET might be the first thing to notice a just-finished session. the
    // scheduler throttles internally, so this is cheap on hot paths.
    if (req.method === "GET" && sync) {
      try {
        sync();
      } catch {
        /* scheduler logs its own errors; never fail the request over it */
      }
    }
    try {
      if (req.method === "GET" && p === "/api/overview/stream") {
        return streamOverview(req, res, db, {
          query: url.searchParams.get("q") || null,
          sort: url.searchParams.get("sort") || "newest",
          needsReview: url.searchParams.get("needsReview") === "1" || url.searchParams.get("stage") === "needs-review",
        });
      }
      if (req.method === "GET" && p === "/api/overview") {
        return json(
          res,
          200,
          overview(db, {
            query: url.searchParams.get("q") || null,
            sort: url.searchParams.get("sort") || "newest",
            needsReview: url.searchParams.get("needsReview") === "1" || url.searchParams.get("stage") === "needs-review",
          }),
        );
      }
      if (req.method === "GET" && p === "/api/sessions") {
        return json(res, 200, {
          sessions: listSessions(db, {
            query: url.searchParams.get("q") || null,
            sort: url.searchParams.get("sort") || "newest",
            needsReview: url.searchParams.get("needsReview") === "1" || url.searchParams.get("stage") === "needs-review",
            before: url.searchParams.get("before") || null,
            after: url.searchParams.get("after") || null,
            only: url.searchParams.get("only") || null,
            hash: url.searchParams.get("hash") || null,
          }),
        });
      }
      if (req.method === "GET" && p === "/api/tree") {
        return json(res, 200, { tree: buildTree(db) });
      }
      if (req.method === "GET" && p === "/api/stats") {
        return json(res, 200, stats(db));
      }
      let m = p.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === "GET" && m) {
        const got = getSession(db, m[1]);
        if (!got) return json(res, 404, { error: "session not found" });
        return json(res, 200, {
          session: got.session,
          items: got.items.map(/**
           * @param {any} i
           */
          (i) => previewItem(i)),
        });
      }
      m = p.match(/^\/api\/sessions\/([^/]+)\/items\/([^/]+)$/);
      if (req.method === "GET" && m) {
        const item = getItem(db, m[1], m[2]);
        if (!item) return json(res, 404, { error: "item not found" });
        return json(res, 200, { item: fullItem(item) });
      }
      m = p.match(/^\/api\/sessions\/([^/]+)\/progress$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        try {
          const session = saveProgress(db, m[1], { index: body.index, itemId: body.itemId ?? null });
          if (!session) return json(res, 404, { error: "session not found" });
          return json(res, 200, { session });
        } catch (e) {
          if (e instanceof RangeError) return json(res, 400, { error: e.message });
          throw e;
        }
      }
      m = p.match(/^\/api\/sessions\/([^/]+)\/rating$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        if (body.rating == null && body.reviewed !== true) {
          return json(res, 400, { error: "rating or reviewed is required" });
        }
        try {
          const session = annotateSession(
            db,
            m[1],
            { rating: body.rating ?? null, notes: body.notes ?? null, reviewed: body.reviewed === true },
            { cfg, openDb: undefined },
          );
          if (!session) return json(res, 404, { error: "session not found" });
          return json(res, 200, { session });
        } catch (e) {
          if (e instanceof RangeError) return json(res, 400, { error: e.message });
          throw e;
        }
      }
      m = p.match(/^\/api\/sessions\/([^/]+)\/items\/([^/]+)\/annotation$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        try {
          const item = annotateItem(db, m[1], m[2], {
            rating: body.rating ?? null,
            tags: body.tags ?? [],
            note: body.note ?? null,
          });
          if (!item) return json(res, 404, { error: "item not found" });
          return json(res, 200, { item: previewItem(item) });
        } catch (e) {
          if (e instanceof RangeError) return json(res, 400, { error: e.message });
          throw e;
        }
      }
      if (req.method === "GET" && !p.startsWith("/api/")) {
        return serveStatic(req, res, p, fsMod);
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err?.status) return json(res, err.status, { error: err.message });
      return json(res, 500, { error: err?.message || "internal error" });
    }
  });
  return {
    server,
    /**
     * @param {any} port
     * @param {any} host
     */
    listen(port = cfg.reviewPort ?? 4723, host = "127.0.0.1") {
      return new Promise(/**
       * @param {any} resolve
       * @param {any} reject
       */
      (resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise(/**
       * @param {any} resolve
       */
      (resolve) => server.close(() => resolve(undefined)));
    },
  };
}
