/**
 * reviewer API tests — ephemeral 127.0.0.1 server, temp db/session dir.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { loadConfig } from "../src/dude2/config.js";
import { openReviewDb, syncSessions } from "../src/dude2/reviewer/store.js";
import { createServer, previewItem } from "../src/dude2/reviewer/server.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, "fixtures/reviewer", name), "utf8");
const PUBLIC_DIR = path.join(here, "..", "src", "dude2", "reviewer", "public");

async function harness(t, { token = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dude2-review-api-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, DUDE2_CONFIG_DIR: path.join(root, ".config/dude2") };
  const cfg = { ...loadConfig(env), reviewToken: token, reviewExtraSessionDirs: [] };
  const dir = path.join(cfg.sessionDir, "run-1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "2026-11-30T10-00-00-000Z_sess-happy.jsonl"), fixture("happy-session.jsonl"));
  const db = openReviewDb(cfg);
  syncSessions(cfg, db);
  const app = createServer({ cfg, db });
  const addr = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = `http://127.0.0.1:${addr.port}`;
  const req = async (p, opts = {}) => {
    const headers = { ...(opts.headers ?? {}) };
    if (token && opts.auth !== false) headers.authorization = `Bearer ${token}`;
    if (opts.body) headers["content-type"] = "application/json";
    return fetch(base + p, { ...opts, headers });
  };
  return { root, cfg, db, app, addr, base, req };
}

test("binds 127.0.0.1 only", async (t) => {
  const h = await harness(t);
  assert.equal(h.addr.address, "127.0.0.1");
});

test("GET /api/overview: one batched request for list + compact tree + stats", async (t) => {
  const h = await harness(t);
  const res = await h.req("/api/overview");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.sessions.length, 1);
  assert.equal(data.stats.sessions, 1);
  assert.equal(data.tree[0].id, "sess-happy");
  assert.equal(data.tree[0].session, undefined);
  assert.deepEqual(data.tree[0].children, []);
});

test("GET /api/overview/stream: stats first, rows top-to-bottom, tree last", async (t) => {
  const h = await harness(t);
  const res = await h.req("/api/overview/stream", { headers: { "accept-encoding": "identity" } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/x-ndjson/);
  const events = (await res.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(events[0].type, "stats");
  assert.equal(events[0].stats.sessions, 1);
  assert.equal(events[1].type, "sessions");
  assert.equal(events[1].rows[0].session.sessionId, "sess-happy");
  assert.equal(events[1].rows[0].depth, 0);
  assert.equal(events.at(-1).type, "tree");
  assert.equal(events.at(-1).tree[0].id, "sess-happy");

  // phones get the same stream gzipped
  const gz = await h.req("/api/overview/stream", { headers: { "accept-encoding": "gzip" } });
  assert.equal(gz.headers.get("content-encoding"), "gzip");
  assert.equal((await gz.text()).trim().split("\n").length, events.length);
});

test("GET /api/sessions: list metadata, search, needs-review", async (t) => {
  const h = await harness(t);
  const res = await h.req("/api/sessions");
  assert.equal(res.status, 200);
  const { sessions } = await res.json();
  assert.equal(sessions.length, 1);
  const s = sessions[0];
  assert.equal(s.sessionId, "sess-happy");
  assert.deepEqual(s.models, ["test/model-a"]);
  assert.equal(s.turns, 1);
  assert.equal(s.toolCalls, 1);
  assert.equal(s.errors, 0);
  assert.equal(s.rating, null);
  assert.equal(s.reviewed, false);
  assert.equal(s.itemCount, 4);
  assert.equal(s.progress.total, 4);
  assert.equal(s.progress.percent, 0);

  assert.equal((await (await h.req("/api/sessions?q=model-a")).json()).sessions.length, 1);
  assert.equal((await (await h.req("/api/sessions?q=nope")).json()).sessions.length, 0);
  assert.equal((await (await h.req("/api/sessions?needsReview=1")).json()).sessions.length, 1);
});

test("GET /api/sessions: revision filters", async (t) => {
  const h = await harness(t);
  h.db.prepare("UPDATE sessions SET dude_version = ?").run("abc123");
  const ids = async (qs) => (await (await h.req(`/api/sessions${qs}`)).json()).sessions.map((s) => s.sessionId);
  assert.deepEqual(await ids("?before=abc"), []);
  assert.deepEqual(await ids("?after=abc"), []);
  assert.deepEqual(await ids("?only=abc"), ["sess-happy"]);
  assert.deepEqual(await ids("?hash=abc"), ["sess-happy"]);
  assert.deepEqual(await ids("?before=nope"), []);
});

test("previewItem: large system prompt stays whole (no 8 KB truncation)", () => {
  const text = "y".repeat(12000) + "\n\n<available_skills></available_skills>";
  const item = previewItem({ id: "sp1", kind: "systemPrompt", text, truncated: false });
  assert.equal(item.text, text);
  assert.equal(item.truncated, false);
});

test("GET detail returns ordered preview items <= 8 KB; lazy full endpoint", async (t) => {
  const h = await harness(t);
  const { session, items } = await (await h.req("/api/sessions/sess-happy")).json();
  assert.equal(session.sessionId, "sess-happy");
  assert.deepEqual(items.map((i) => i.id), ["u1", "a1", "a1:2", "a2"]);
  for (const item of items) assert.ok(Buffer.byteLength(JSON.stringify(item)) <= 8192, item.id);
  const full = await (await h.req("/api/sessions/sess-happy/items/a1:2")).json();
  assert.equal(full.item.id, "a1:2");
  assert.match(full.item.result.text, /hi/);
});

test("session rating: 1..10 + notes -> reviewed; mark-reviewed-only allowed; bad values 400", async (t) => {
  const h = await harness(t);
  let res = await h.req("/api/sessions/sess-happy/rating", {
    method: "POST",
    body: JSON.stringify({ rating: 7, notes: "decent" }),
  });
  assert.equal(res.status, 200);
  const got = await (await h.req("/api/sessions/sess-happy")).json();
  assert.equal(got.session.rating, 7);
  assert.equal(got.session.notes, "decent");
  assert.equal(got.session.reviewed, true);

  for (const rating of [0, 11, "abc"]) {
    res = await h.req("/api/sessions/sess-happy/rating", {
      method: "POST",
      body: JSON.stringify({ rating }),
    });
    assert.equal(res.status, 400, `rating ${rating}`);
  }
});

test("mark reviewed with no score leaves rating null", async (t) => {
  const h = await harness(t);
  const res = await h.req("/api/sessions/sess-happy/rating", {
    method: "POST",
    body: JSON.stringify({ reviewed: true }),
  });
  assert.equal(res.status, 200);
  const { session } = await (await h.req("/api/sessions/sess-happy")).json();
  assert.equal(session.rating, null);
  assert.equal(session.reviewed, true);
});

test("progress endpoint: save, resume point, clamp, bad input, 404", async (t) => {
  const h = await harness(t);
  let res = await h.req("/api/sessions/sess-happy/progress", {
    method: "POST",
    body: JSON.stringify({ index: 2, itemId: "a1:2" }),
  });
  assert.equal(res.status, 200);
  let { session } = await res.json();
  assert.equal(session.progress.index, 2);
  assert.equal(session.progress.itemId, "a1:2");
  assert.equal(session.progress.maxIndex, 2);
  assert.equal(session.progress.percent, 75);

  const list = await (await h.req("/api/sessions")).json();
  assert.equal(list.sessions[0].progress.index, 2);
  assert.equal(list.sessions[0].progress.percent, 75);

  res = await h.req("/api/sessions/sess-happy/progress", {
    method: "POST",
    body: JSON.stringify({ index: 99 }),
  });
  session = (await res.json()).session;
  assert.equal(session.progress.index, 3);

  for (const body of [{}, { index: -1 }, { index: "abc" }]) {
    res = await h.req("/api/sessions/sess-happy/progress", { method: "POST", body: JSON.stringify(body) });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(
    (await h.req("/api/sessions/nope/progress", { method: "POST", body: JSON.stringify({ index: 0 }) })).status,
    404,
  );
});

test("item annotation rating+tags+note persists; unknown tags filtered", async (t) => {
  const h = await harness(t);
  const res = await h.req("/api/sessions/sess-happy/items/a1:2/annotation", {
    method: "POST",
    body: JSON.stringify({ rating: 9, tags: ["good", "nonsense"], note: "fast" }),
  });
  assert.equal(res.status, 200);
  const { item } = await res.json();
  assert.equal(item.annotation.rating, 9);
  assert.deepEqual(item.annotation.tags, ["good"]);
  assert.equal(item.annotation.note, "fast");
  const revisited = await (await h.req("/api/sessions/sess-happy")).json();
  const tool = revisited.items.find((i) => i.id === "a1:2");
  assert.equal(tool.annotation.rating, 9);
  const bad = await h.req("/api/sessions/sess-happy/items/a1:2/annotation", {
    method: "POST",
    body: JSON.stringify({ rating: 42 }),
  });
  assert.equal(bad.status, 400);
});

test("404s, path traversal, oversized body", async (t) => {
  const h = await harness(t);
  assert.equal((await h.req("/api/sessions/nope")).status, 404);
  assert.equal((await h.req("/api/sessions/sess-happy/items/nope")).status, 404);
  assert.equal((await h.req("/%2e%2e/package.json")).status, 404);
  const big = "x".repeat(1_100_000);
  const res = await h.req("/api/sessions/sess-happy/rating", {
    method: "POST",
    body: JSON.stringify({ notes: big }),
  });
  assert.equal(res.status, 413);
});

test("auth: token unset = open; token set = bearer required (static too)", async (t) => {
  const open = await harness(t);
  assert.equal((await open.req("/api/sessions")).status, 200);

  const locked = await harness(t, { token: "sekret" });
  assert.equal((await locked.req("/api/sessions", { auth: false })).status, 401);
  assert.equal((await locked.req("/", { auth: false })).status, 401);
  assert.equal((await locked.req("/api/sessions")).status, 200);
  assert.equal((await locked.req("/")).status, 200);
});

test("GET / has required DOM ids, local scripts only, vendored gsap, < 250 KB", async (t) => {
  const h = await harness(t);
  const html = await (await h.req("/")).text();
  for (const id of [
    "session-list",
    "review-view",
    "card-track",
    "annotation-drawer",
    "rating-control",
    "swipe-hint",
    "session-search",
    "needs-review",
    "hash-filter",
    "hash-direction",
    "hash-options",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /src="vendor\/gsap\.min\.js"/);
  assert.match(html, /href="style\.css"/);
  assert.doesNotMatch(html, /https?:\/\//);
  const juice = await (await h.req("/juice.js")).text();
  assert.match(juice, /juiceEnabled/);
  assert.match(juice, /onScreenTransition/);
  assert.match(juice, /onAnnotationOpen[\s\S]*direction/);
  assert.match(juice, /onAnnotationClose/);
  // the sheet must track the finger in both directions, not just snap in
  assert.match(juice, /onAnnotationTrackOpen/);
  assert.match(juice, /onAnnotationTrackClose/);
  assert.match(juice, /onAnnotationSnap/);
  // a right swipe must pull the sheet in from the left, not the right edge
  assert.match(juice, /annotationSheetOffset/);
  const sharedjs = await (await h.req("/shared.js")).text();
  assert.match(sharedjs, /annotationSheetOffset/);
  const pricingjs = await (await h.req("/pricing.js")).text();
  assert.match(pricingjs, /COMPARISON_MODELS/);
  assert.match(pricingjs, /estimateCost/);
  const css = await (await h.req("/style.css")).text();
  // horizontal swipes must stay ours; without this mobile browsers eat them
  assert.match(css, /#card-track[^}]*touch-action:\s*pan-y/s);
  assert.match(css, /#annotation-drawer[^}]*touch-action:\s*pan-y/s);
  assert.match(css, /\.progress-track/);
  const appjs = await (await h.req("/app.js")).text();
  assert.match(appjs, /setPointerCapture/);
  assert.match(appjs, /pointercancel/);
  // left swipe on the open sheet closes it (go back), not just back-to-list
  assert.match(appjs, /closeDrawer\("left"\)/);
  assert.match(appjs, /\/progress/);
  assert.match(appjs, /resumeIndex/);
  assert.match(appjs, /formatCentralDateTime/);
  assert.match(appjs, /\/api\/overview/);
  assert.match(appjs, /\/api\/overview\/stream/);
  assert.match(appjs, /getReader\(\)/);
  assert.match(appjs, /TextDecoder/);
  assert.match(appjs, /LIST_BATCH_SIZE/);
  assert.match(appjs, /CARD_BATCH_SIZE/);
  assert.match(appjs, /requestAnimationFrame/);
  // reopening a reviewed session must wait out the screen transition, then
  // glide to the saved card instead of being reset to the top by clearProps.
  assert.match(appjs, /scroll:\s*false/);
  assert.match(appjs, /scrollToCard\(resume, \{ behavior: "smooth" \}\)/);
  assert.match(appjs, /onComplete/);
  assert.match(appjs, /loadEarlierCards/);
  assert.match(appjs, /CARD_PREFETCH_PX/);
  assert.match(appjs, /resumeGliding/);
  assert.match(appjs, /scrollend/);
  const juicejs = await (await h.req("/juice.js")).text();
  assert.match(juicejs, /direction = "forward", onComplete/);
  assert.match(juicejs, /onComplete\?\.\(\)/);
  const gsap = await (await h.req("/vendor/gsap.min.js")).text();
  assert.match(gsap.slice(0, 400), /GSAP 3\.13\.0/);
  assert.match(gsap.slice(0, 400), /license/i);

  let total = 0;
  for (const name of ["index.html", "app.js", "style.css", "juice.js", "vendor/gsap.min.js"]) {
    total += fs.statSync(path.join(PUBLIC_DIR, name)).size;
  }
  // shared.js is shared with node but still served
  total += fs.statSync(path.join(here, "..", "src", "dude2", "reviewer", "shared.js")).size;
  assert.ok(total < 250 * 1024, `static payload ${total} bytes`);
});
