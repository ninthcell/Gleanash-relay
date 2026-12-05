// Gleanash relay: Cloudflare Worker + one Durable Object per room
// (the wire protocol is summarised below and in README.md).
//
// It lets the devices of a library find each other and forwards opaque,
// already-authenticated frames between them. It stores nothing, cannot read
// anything, and logs nothing (no console output; keep Workers Logs off).
//
//   GET /health                                  -> 200 {"ok":true,...}
//   GET /v1/room/<32 hex>?id=<peer>&inst=<inst>   (WebSocket)
//     relay -> client text:  {"t":"welcome","you":id,"peers":[..]} | {"t":"join","peer":id}
//                            | {"t":"leave","peer":id} | {"t":"gone","peer":id}
//                            | {"t":"dup"} | {"t":"error","why":..}
//     client -> relay binary: [u8 n][to id (n bytes)][payload]
//     relay -> client binary: [u8 n][from id][payload]
//     text "ping" is answered "pong" by the runtime without waking the object.
//   Close codes: 4000 replaced by the same instance, 4001 duplicate id (newcomer
//   refused), 4002 stale connection replaced, 4008 room full, 4029 rate limit,
//   4030 daily cap (bytes or messages), 4031 blob cap, 4400 protocol error.

import { DurableObject } from "cloudflare:workers";

const ROOM_RE = /^\/v1\/room\/([0-9a-f]{32})$/;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const INST_RE = /^[A-Za-z0-9_-]{1,64}$/;

function limits(env) {
  const n = (k, d) => {
    const v = Number(env && env[k]);
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  return {
    maxPeers: n("MAX_PEERS", 16),
    maxMessage: n("MAX_MESSAGE_BYTES", 256 * 1024),
    dailyBytes: n("DAILY_BYTES", 8 * 1024 ** 3),
    // Incoming messages per room per UTC day (pings are not counted). Each 20
    // messages are one billed Workers request, so this bounds a room's cost.
    dailyMessages: n("DAILY_MESSAGES", 200000),
    ratePerSec: n("RATE_PER_SEC", 300),
    rateBurst: n("RATE_BURST", 600),
    // A connection silent (no message, no auto-answered ping) for this long
    // may be replaced by another instance with the same id.
    staleMs: n("STALE_MS", 60000),
    // Media-blind backstop: a sealed BLOB chunk whose end passes this many
    // bytes is not forwarded. Keep in step
    // with the clients' direct-only size threshold.
    blobCap: n("BLOB_CAP", 10 * 1024 * 1024),
  };
}

function originAllowed(origin, env) {
  // Native clients (desktop app) send no Origin. Browsers always do; only the
  // configured web app origins (comma separated, or "*") may use the relay.
  if (!origin) return true;
  const list = String((env && env.ALLOWED_ORIGINS) || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes("*") || list.includes(origin);
}

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Session frame types the relay can read in plaintext (session frames, see README.md).
const FRAME_BATCH = 0x05;
const FRAME_BLOB = 0x11;
const BLOB_HEADER = 41; // type(1) tag(4) seq(8) stream(4) offset(8) gmac(16)
const BLOB_OFFSET = 17; // offset(8) ends at 25, payload starts at 41

// True when the BLOB at p[s..e) ends (offset + payload length) past cap. A
// frame shorter than its header is malformed: skip the check and let the
// endpoints reject it.
function blobOverCap(p, s, e, cap) {
  if (e - s < BLOB_HEADER) return false;
  let off = 0;
  for (let i = s + BLOB_OFFSET; i < s + BLOB_OFFSET + 8; i++) off = off * 256 + p[i];
  return off + (e - s - BLOB_HEADER) > cap;
}

// Stateless, media-blind backstop. Looks only
// at the first byte of an already-unwrapped payload: a BLOB, or the BLOBs of a
// BATCH (which never nests). Malformed BATCH bytes end the scan and the message
// is forwarded unchanged, as before. Reads no item id, MIME, size or stream
// state, and writes nothing.
function overBlobCap(p, cap) {
  if (!p.length) return false;
  if (p[0] === FRAME_BLOB) return blobOverCap(p, 0, p.length, cap);
  if (p[0] !== FRAME_BATCH) return false;
  let i = 1;
  while (i + 4 <= p.length) {
    const len = ((p[i] << 24) | (p[i + 1] << 16) | (p[i + 2] << 8) | p[i + 3]) >>> 0;
    const s = i + 4;
    const e = s + len;
    if (e > p.length) break; // truncated tail: malformed batch, forward as before
    if (len && p[s] === FRAME_BLOB && blobOverCap(p, s, e, cap)) return true;
    i = e;
  }
  return false;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json({ ok: true, service: "gleanash-relay", protocol: 1 });
    const m = url.pathname.match(ROOM_RE);
    if (!m) return new Response("not found", { status: 404 });
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    if (!originAllowed(req.headers.get("Origin"), env)) return new Response("origin not allowed", { status: 403 });
    const id = url.searchParams.get("id") || "";
    const inst = url.searchParams.get("inst") || "";
    if (!ID_RE.test(id) || !INST_RE.test(inst)) return new Response("bad id", { status: 400 });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.lim = limits(env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    // In memory only: reset when the object hibernates or is evicted (a soft
    // cap by design; the relay keeps no storage).
    this.day = "";
    this.bytes = 0;
    this.messages = 0;
    this.buckets = new Map(); // ws -> { tokens, t, last }
    this.closing = new Set();
  }

  live() {
    return this.ctx.getWebSockets().filter((ws) => {
      if (this.closing.has(ws)) return false;
      const a = ws.deserializeAttachment();
      return a && !a.rejected;
    });
  }

  peers(except) {
    return [...new Set(this.live().map((ws) => ws.deserializeAttachment().id))].filter((p) => p !== except);
  }

  lastSeen(ws) {
    const a = ws.deserializeAttachment() || {};
    let t = a.t || 0;
    const b = this.buckets.get(ws);
    if (b && b.last > t) t = b.last;
    try {
      const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      if (auto && auto.getTime() > t) t = auto.getTime();
    } catch (_) { /* older runtimes */ }
    return t;
  }

  close(ws, code, why) {
    this.closing.add(ws);
    try { ws.close(code, why); } catch (_) { /* already gone */ }
  }

  reject(server, code, why, notice) {
    this.ctx.acceptWebSocket(server, ["-rejected"]);
    server.serializeAttachment({ rejected: true });
    try { server.send(JSON.stringify(notice)); } catch (_) { /* gone */ }
    this.close(server, code, why);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const id = url.searchParams.get("id");
    const inst = url.searchParams.get("inst");
    const now = Date.now();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Same id already here: the same instance reconnecting replaces its old
    // socket; a stale socket is replaced; a live one from another instance
    // means two copies of one device: the newcomer is refused.
    let dup = false;
    for (const old of this.ctx.getWebSockets(id)) {
      if (this.closing.has(old)) continue;
      const a = old.deserializeAttachment() || {};
      if (a.rejected) continue;
      if (a.inst === inst) this.close(old, 4000, "replaced");
      else if (now - this.lastSeen(old) > this.lim.staleMs) this.close(old, 4002, "stale");
      else dup = true;
    }
    if (dup) {
      this.reject(server, 4001, "duplicate", { t: "dup" });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (this.live().length >= this.lim.maxPeers) {
      this.reject(server, 4008, "room full", { t: "error", why: "room full" });
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, inst, t: now });
    const others = this.peers(id);
    server.send(JSON.stringify({ t: "welcome", you: id, peers: others }));
    this.broadcast({ t: "join", peer: id }, id);
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(obj, except) {
    const s = JSON.stringify(obj);
    for (const ws of this.live()) {
      if (ws.deserializeAttachment().id !== except) { try { ws.send(s); } catch (_) { /* gone */ } }
    }
  }

  roll() {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.day) { this.day = day; this.bytes = 0; this.messages = 0; }
  }

  // Counts one incoming message (any frame that reached the object, so not the
  // auto-answered pings) against the room's UTC-day message cap.
  countMessage() {
    this.roll();
    this.messages += 1;
    return this.messages <= this.lim.dailyMessages;
  }

  charge(n) {
    this.roll();
    this.bytes += n;
    return this.bytes <= this.lim.dailyBytes;
  }

  // Token bucket per connection (messages per second).
  allow(ws) {
    const now = Date.now();
    let b = this.buckets.get(ws);
    if (!b) { b = { tokens: this.lim.rateBurst, t: now, last: now }; this.buckets.set(ws, b); }
    b.tokens = Math.min(this.lim.rateBurst, b.tokens + ((now - b.t) / 1000) * this.lim.ratePerSec);
    b.t = now;
    b.last = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  async webSocketMessage(ws, msg) {
    const a = ws.deserializeAttachment();
    if (!a || a.rejected || this.closing.has(ws)) return;
    if (!this.allow(ws)) {
      try { ws.send(JSON.stringify({ t: "error", why: "rate" })); } catch (_) { /* gone */ }
      this.close(ws, 4029, "rate limit");
      this.left(ws);
      return;
    }
    if (!this.countMessage()) {
      try { ws.send(JSON.stringify({ t: "error", why: "daily messages" })); } catch (_) { /* gone */ }
      this.close(ws, 4030, "daily messages");
      this.left(ws);
      return;
    }
    if (typeof msg === "string") {
      try { ws.send(JSON.stringify({ t: "error", why: "text frames are not forwarded" })); } catch (_) { /* gone */ }
      return;
    }
    const size = msg.byteLength;
    if (size > this.lim.maxMessage) {
      try { ws.send(JSON.stringify({ t: "error", why: "too big", size })); } catch (_) { /* gone */ }
      return;
    }
    if (!this.charge(size)) {
      try { ws.send(JSON.stringify({ t: "error", why: "daily cap" })); } catch (_) { /* gone */ }
      this.close(ws, 4030, "daily cap");
      this.left(ws);
      return;
    }
    const u = new Uint8Array(msg);
    const n = u[0];
    if (!n || 1 + n > u.length) { this.close(ws, 4400, "bad frame"); this.left(ws); return; }
    const to = new TextDecoder().decode(u.subarray(1, 1 + n));
    const payload = u.subarray(1 + n);
    if (overBlobCap(payload, this.lim.blobCap)) {
      try { ws.send(JSON.stringify({ t: "error", why: "blob cap" })); } catch (_) { /* gone */ }
      this.close(ws, 4031, "blob cap");
      this.left(ws);
      return;
    }
    const targets = this.ctx.getWebSockets(to).filter((t) => !this.closing.has(t) && !(t.deserializeAttachment() || {}).rejected);
    if (!targets.length) {
      try { ws.send(JSON.stringify({ t: "gone", peer: to })); } catch (_) { /* gone */ }
      return;
    }
    const fb = new TextEncoder().encode(a.id);
    const out = new Uint8Array(1 + fb.length + u.length - 1 - n);
    out[0] = fb.length;
    out.set(fb, 1);
    out.set(u.subarray(1 + n), 1 + fb.length);
    for (const t of targets) { try { t.send(out); } catch (_) { /* gone */ } }
  }

  left(ws) {
    const a = ws.deserializeAttachment();
    this.buckets.delete(ws);
    if (!a || a.rejected) return;
    const still = this.ctx.getWebSockets(a.id).some((w) => w !== ws && !this.closing.has(w) && !(w.deserializeAttachment() || {}).rejected);
    if (!still) this.broadcast({ t: "leave", peer: a.id }, a.id);
  }

  async webSocketClose(ws, code) {
    const wasClosing = this.closing.has(ws);
    try { ws.close(code === 1005 || code === 1006 || !code ? 1000 : code, "bye"); } catch (_) { /* already closed */ }
    this.closing.delete(ws);
    if (!wasClosing) this.left(ws);
    else this.buckets.delete(ws);
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws, 1011);
  }
}
