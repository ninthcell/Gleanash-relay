// Relay behaviour against a local `wrangler dev` (workerd): health, routing,
// presence, forwarding, limits, duplicate ids, origin check.
//   node test/relay.test.mjs        (needs `npm install` first)
// No check depends on how fast the machine is: a reply is waited for, and the exact rate limits are checked in this
// process with a clock the test sets.
import fs from "node:fs";
import { startRelay } from "./dev.mjs";

// The relays this test starts take BASE .. BASE+4 (and wrangler's inspector ports +1000 of those). `--port N` moves the
// block (so two runs at once never meet); a bare run keeps 8811.
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const BASE = +arg("port", 8811);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, what, got) => { console.log((ok ? "  ok   " : "  FAIL ") + what + (ok || got === undefined ? "" : "  — got " + JSON.stringify(got))); if (!ok) fails++; };
const room = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A test client: collects text notices and binary frames. */
function client(base, rm, id, inst = "i1", headers) {
  const ws = new WebSocket(`${base}/v1/room/${rm}?id=${id}&inst=${inst}`, headers ? { headers } : undefined);
  ws.binaryType = "arraybuffer";
  const c = { ws, texts: [], bins: [], closed: null };
  c.open = new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (e) => { if (typeof e.data === "string") c.texts.push(e.data === "pong" ? { t: "pong" } : JSON.parse(e.data)); else c.bins.push(new Uint8Array(e.data)); };
  ws.onclose = (e) => { c.closed = { code: e.code, reason: e.reason }; };
  c.until = async (f, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = f(c); if (v) return v; await sleep(20); } return null; };
  c.text = (t) => c.until((x) => x.texts.find((m) => m.t === t));
  c.sendTo = (to, payload) => { const tb = new TextEncoder().encode(to); const f = new Uint8Array(1 + tb.length + payload.length); f[0] = tb.length; f.set(tb, 1); f.set(payload, 1 + tb.length); ws.send(f); };
  return c;
}

/** A BLOB session frame (session frame layout): 0x11 ‖ tag(4) ‖ seq(8) ‖ stream(4) ‖ offset(8) ‖ gmac(16) ‖ payload. */
function blobFrame(offset, payload) {
  const f = new Uint8Array(41 + payload.length);
  f[0] = 0x11;
  new DataView(f.buffer).setBigUint64(17, BigInt(offset));
  f.set(payload, 41);
  return f;
}

/** A BATCH session frame: 0x05 ‖ (u32 len ‖ frame)* (never nests). */
function batch(...frames) {
  const b = new Uint8Array(1 + frames.reduce((s, f) => s + 4 + f.length, 0));
  b[0] = 0x05;
  let i = 1;
  for (const f of frames) {
    new DataView(b.buffer).setUint32(i, f.length);
    b.set(f, i + 4);
    i += 4 + f.length;
  }
  return b;
}

/** The frame as the target receives it: [u8 id len][sender id][payload]. */
function wireFrame(from, payload) {
  const id = new TextEncoder().encode(from);
  const f = new Uint8Array(1 + id.length + payload.length);
  f[0] = id.length;
  f.set(id, 1);
  f.set(payload, 1 + id.length);
  return f;
}

const bytesEq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** The Room class of src/index.js, loaded into this process with a stand-in for the runtime's base class. */
async function loadRoom() {
  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const code = src.replace(/^import .* from "cloudflare:workers";/m, "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
  return (await import("data:text/javascript," + encodeURIComponent(code))).Room;
}

/**
 * One Room with two connections and a clock that moves only when told to: `send(n)` has f1 send n messages to f2 at
 * one instant, `wait(ms)` advances the clock. A running relay cannot show the exact limits: its bucket refills while
 * it works through a burst, so a slow machine lets a longer burst through.
 */
function rateBench(Room, env) {
  const socket = (id) => ({
    got: 0, texts: [], code: null,
    deserializeAttachment: () => ({ id, inst: "i1" }),
    send(m) { if (typeof m === "string") this.texts.push(JSON.parse(m)); else this.got++; },
    close(code) { this.code = code; },
  });
  const f1 = socket("f1"), f2 = socket("f2");
  const ctx = { setWebSocketAutoResponse() {}, getWebSockets: (id) => [f1, f2].filter((w) => !id || w.deserializeAttachment().id === id) };
  globalThis.WebSocketRequestResponsePair ??= class {};
  const room = new Room(ctx, env);
  const frame = new Uint8Array([2, ...new TextEncoder().encode("f2"), 1]).buffer;
  let now = Date.parse("2026-01-01T00:00:00Z");
  return {
    f1, f2,
    wait(ms) { now += ms; },
    send(n) {
      const real = Date.now;
      Date.now = () => now;
      try { for (let i = 0; i < n; i++) room.webSocketMessage(f1, frame); } finally { Date.now = real; }
    },
  };
}

const relays = [];
try {
  console.log("relay: defaults");
  const r = await startRelay({ port: BASE, vars: { ALLOWED_ORIGINS: "https://app.example" } });
  relays.push(r);
  const h = await fetch(r.http + "/health");
  check(h.status === 200 && (await h.json()).ok === true, "GET /health");
  check((await fetch(r.http + "/v1/room/xyz")).status === 404, "bad room id is 404");
  check((await fetch(r.http + "/v1/room/" + room() + "?id=a&inst=b")).status === 426, "plain GET on a room is 426");

  const rm = room();
  const a = client(r.ws, rm, "alice");
  await a.open;
  const w = await a.text("welcome");
  check(w && w.you === "alice" && w.peers.length === 0, "welcome to an empty room", w);
  const b = client(r.ws, rm, "bob");
  await b.open;
  const wb = await b.text("welcome");
  check(wb && wb.peers.join() === "alice", "welcome lists alice", wb);
  check(!!(await a.until((x) => x.texts.find((m) => m.t === "join" && m.peer === "bob"))), "alice sees bob join");

  a.sendTo("bob", new Uint8Array([1, 2, 3]));
  const got = await b.until((x) => x.bins[0]);
  const from = got && new TextDecoder().decode(got.subarray(1, 1 + got[0]));
  check(from === "alice" && got && got.subarray(1 + got[0]).join() === "1,2,3", "binary forwarded with sender id", from);
  a.sendTo("nobody", new Uint8Array([1]));
  check(!!(await a.until((x) => x.texts.find((m) => m.t === "gone" && m.peer === "nobody"))), "unknown target: gone notice");

  a.ws.send("ping");
  check(!!(await a.text("pong")), "ping answered pong");

  a.sendTo("bob", new Uint8Array(256 * 1024 - 3)); // 1 + "bob" + payload = 256 KiB + 1
  check(!!(await a.until((x) => x.texts.find((m) => m.t === "error" && m.why === "too big"))), "message over 256 KiB rejected");
  check(a.ws.readyState === WebSocket.OPEN, "connection survives an oversize message");
  const ok = new Uint8Array(256 * 1024 - 7);
  b.bins.length = 0;
  a.sendTo("bob", ok);
  check(!!(await b.until((x) => x.bins.find((f) => f.length === ok.length + 6))), "256 KiB including routing header passes");

  // Same id, same instance: replaces the old socket.
  const a2 = client(r.ws, rm, "alice", "i1");
  await a2.open;
  check((await a.until((x) => x.closed))?.code === 4000, "same instance reconnecting replaces the old socket", a.closed);
  // Same id, other instance while the first is live: refused as duplicate.
  const a3 = client(r.ws, rm, "alice", "other");
  await a3.open.catch(() => {});
  const dupMsg = await a3.text("dup");
  // (The close frame 4001 follows; Node fires onclose only after workerd drops TCP, so the notice is what clients act on.)
  check(!!dupMsg && !a3.texts.some((m) => m.t === "welcome"), "another live instance with the same id gets dup, no welcome", a3.texts);
  a3.ws.close();
  check(a2.ws.readyState === WebSocket.OPEN, "the first instance keeps its connection");
  b.texts.length = 0;
  a2.ws.close();
  check(!!(await b.until((x) => x.texts.find((m) => m.t === "leave" && m.peer === "alice"))), "leave when the last socket of an id closes");

  // Room limit.
  const rm2 = room();
  const many = [];
  for (let i = 0; i < 16; i++) { const c = client(r.ws, rm2, "p" + i); many.push(c); }
  await Promise.all(many.map((c) => c.open));
  await Promise.all(many.map((c) => c.text("welcome")));
  const extra = client(r.ws, rm2, "p16");
  await extra.open.catch(() => {});
  const full = await extra.until((x) => x.texts.find((m) => m.t === "error" && m.why === "room full"));
  check(!!full && !extra.texts.some((m) => m.t === "welcome"), "17th connection refused (room full)", extra.texts);
  extra.ws.close();
  many.forEach((c) => c.ws.close());

  // Origin check.
  const bad = client(r.ws, room(), "x", "i", { Origin: "https://evil.example" });
  const badRes = await bad.open.then(() => "open", () => "refused");
  check(badRes === "refused", "foreign browser origin refused");
  const good = client(r.ws, room(), "x", "i", { Origin: "https://app.example" });
  check(await good.open.then(() => true, () => false), "configured web app origin accepted");
  good.ws.close();
  b.ws.close();
  await r.stop();
  relays.length = 0;

  console.log("relay: small limits");
  const s = await startRelay({ port: BASE + 1, vars: { RATE_PER_SEC: "1", RATE_BURST: "40", DAILY_BYTES: "300000" } }); // 1/s: 100 messages are over the limit even if they take a minute
  relays.push(s);
  const rm3 = room();
  const x = client(s.ws, rm3, "x"), y = client(s.ws, rm3, "y");
  await Promise.all([x.open, y.open]);
  for (let i = 0; i < 100; i++) x.sendTo("y", new Uint8Array(10));
  check((await x.until((c) => c.closed))?.code === 4029, "message rate over the limit closes with 4029", x.closed);
  const z = client(s.ws, rm3, "z");
  await z.open;
  for (let i = 0; i < 6; i++) { z.sendTo("y", new Uint8Array(60000)); await sleep(60); }
  check((await z.until((c) => c.closed))?.code === 4030, "room daily byte cap closes with 4030", z.closed);
  y.ws.close();

  console.log("relay: daily message cap");
  const d = await startRelay({ port: BASE + 3, vars: { DAILY_MESSAGES: "50" } });
  relays.push(d);
  const rm5 = room();
  const m1 = client(d.ws, rm5, "m1"), m2 = client(d.ws, rm5, "m2");
  await Promise.all([m1.open, m2.open]);
  await Promise.all([m1.text("welcome"), m2.text("welcome")]);
  // Pings are answered by the runtime and are not counted.
  for (let i = 0; i < 120; i++) { m1.ws.send("ping"); if (i % 20 === 19) await sleep(30); }
  await m1.until((x) => x.texts.filter((t) => t.t === "pong").length >= 120, 15000);
  check(m1.texts.filter((t) => t.t === "pong").length === 120 && !m1.closed, "120 pings are answered and not counted against the cap", m1.texts.length);
  for (let i = 0; i < 45; i++) { m1.sendTo("m2", new Uint8Array(10)); if (i % 15 === 14) await sleep(30); }
  check(!!(await m2.until((x) => x.bins.length === 45)) && !m1.closed, "45 messages under the cap of 50 are forwarded", m2.bins.length);
  m1.ws.send("not a ping"); // a text frame reaches the object: counted (#46), answered with an error
  check(!!(await m1.until((x) => x.texts.find((t) => t.t === "error" && t.why === "text frames are not forwarded"))), "a text frame is answered, not forwarded");
  for (let i = 0; i < 6; i++) { m1.sendTo("m2", new Uint8Array(10)); await sleep(20); }
  check(!!(await m1.until((x) => x.texts.find((t) => t.t === "error" && t.why === "daily messages"))), "message over the cap: sender told daily messages");
  check((await m1.until((x) => x.closed))?.code === 4030, "message over the cap closes with 4030 (same as the byte cap)", m1.closed);
  await m2.until((x) => x.bins.length >= 49); // m1's close can arrive before m2 has everything
  check(m2.bins.length === 49 || m2.bins.length === 50, "messages up to the cap were still delivered", m2.bins.length);
  m2.sendTo("m1", new Uint8Array(10)); // the whole room is over the cap, not just m1
  check((await m2.until((x) => x.closed))?.code === 4030, "another connection in the same room is closed 4030 too", m2.closed);
  const m3 = client(d.ws, room(), "m3"), m4 = client(d.ws, rm5, "m4");
  await Promise.all([m3.open, m4.open]);
  m3.sendTo("m4", new Uint8Array(10));
  await sleep(300);
  check(!m3.closed, "a different room is not affected by that room's cap", m3.closed);
  m3.ws.close();
  m4.ws.close();

  console.log("relay: default rate (300/s, burst 600)");
  const dr = await startRelay({ port: BASE + 4 });
  relays.push(dr);
  const rm6 = room();
  const f1 = client(dr.ws, rm6, "f1"), f2 = client(dr.ws, rm6, "f2");
  await Promise.all([f1.open, f2.open]);
  await Promise.all([f1.text("welcome"), f2.text("welcome")]);
  for (let i = 0; i < 500; i++) f1.sendTo("f2", new Uint8Array(1000));
  check(!!(await f2.until((x) => x.bins.length === 500)) && !f1.closed, "a burst of 500 messages (under the burst of 600) is forwarded", f2.bins.length);
  f1.ws.close();
  f2.ws.close();

  console.log("relay: default rate, with a clock the test sets");
  const Room = await loadRoom();
  const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const deployed = Object.fromEntries([...toml.matchAll(/^(RATE_\w+)\s*=\s*"(\d+)"/gm)].map((m) => [m[1], m[2]]));
  for (const [name, env] of [["the code's defaults", {}], ["wrangler.toml", deployed]]) {
    const t = rateBench(Room, env);
    t.send(600);
    check(t.f2.got === 600 && t.f1.code === null, `${name}: a burst of 600 messages at one instant is forwarded`, [t.f2.got, t.f1.code]);
    t.wait(1000);
    t.send(300);
    check(t.f2.got === 900 && t.f1.code === null, `${name}: one second later 300 more pass`, [t.f2.got, t.f1.code]);
    t.send(1);
    check(t.f2.got === 900 && t.f1.code === 4029 && t.f1.texts.some((m) => m.why === "rate"), `${name}: the next one closes the sender with 4029`, [t.f2.got, t.f1.code, t.f1.texts]);
    const u = rateBench(Room, env);
    u.send(1);
    u.wait(60000);
    u.send(1000);
    check(u.f2.got === 601 && u.f1.code === 4029, `${name}: a long pause refills no more than the burst of 600`, [u.f2.got, u.f1.code]);
  }

  console.log("relay: blob cap");
  const g = await startRelay({ port: BASE + 2, vars: { BLOB_CAP: "1000" } });
  relays.push(g);
  const rm4 = room();
  const p = client(g.ws, rm4, "p"), q = client(g.ws, rm4, "q");
  await Promise.all([p.open, q.open]);
  await Promise.all([p.text("welcome"), q.text("welcome")]);

  q.bins.length = 0;
  const below = blobFrame(0, new Uint8Array(900));
  p.sendTo("q", below);
  check(!!(await q.until((x) => x.bins.find((f) => bytesEq(f, wireFrame("p", below))))), "BLOB below the cap is forwarded");

  q.bins.length = 0;
  const atCap = blobFrame(100, new Uint8Array(900)); // 100 + 900 = BLOB_CAP
  p.sendTo("q", atCap);
  check(!!(await q.until((x) => x.bins.find((f) => bytesEq(f, wireFrame("p", atCap))))), "BLOB exactly at the cap is forwarded");

  // A fresh sender for each drop: the relay closes the sender with 4031.
  q.bins.length = 0;
  const bs = client(g.ws, rm4, "s");
  await bs.open;
  await bs.text("welcome");
  bs.sendTo("q", blobFrame(500, new Uint8Array(501)));
  check(!!(await bs.until((x) => x.texts.find((m) => m.t === "error" && m.why === "blob cap"))), "over-cap BLOB: sender told blob cap");
  check((await bs.until((x) => x.closed))?.code === 4031, "over-cap BLOB: sender closed 4031", bs.closed);
  await sleep(200);
  check(q.bins.length === 0, "over-cap BLOB is not delivered to the target", q.bins.length);

  q.bins.length = 0;
  const bt = client(g.ws, rm4, "t");
  await bt.open;
  await bt.text("welcome");
  bt.sendTo("q", batch(blobFrame(0, new Uint8Array(100)), blobFrame(900, new Uint8Array(200))));
  check(!!(await bt.until((x) => x.texts.find((m) => m.t === "error" && m.why === "blob cap"))), "over-cap BLOB inside BATCH: sender told blob cap");
  check((await bt.until((x) => x.closed))?.code === 4031, "over-cap BLOB inside BATCH: sender closed 4031", bt.closed);
  await sleep(200);
  check(q.bins.length === 0, "a BATCH with an over-cap BLOB is not delivered", q.bins.length);

  q.bins.length = 0;
  const bu = client(g.ws, rm4, "u");
  await bu.open;
  await bu.text("welcome");
  const okBatch = batch(blobFrame(0, new Uint8Array(100)), blobFrame(100, new Uint8Array(900)));
  bu.sendTo("q", okBatch);
  check(!!(await q.until((x) => x.bins.find((f) => bytesEq(f, wireFrame("u", okBatch))))), "BATCH with BLOBs under the cap is forwarded");

  q.bins.length = 0;
  const bv = client(g.ws, rm4, "v");
  await bv.open;
  await bv.text("welcome");
  const shortBlob = new Uint8Array([0x11, 0, 0, 0, 0]); // shorter than the 41-byte BLOB header
  bv.sendTo("q", shortBlob);
  check(!!(await q.until((x) => x.bins.find((f) => bytesEq(f, wireFrame("v", shortBlob))))), "malformed BLOB is forwarded, not crashed on");
  const shortBatch = new Uint8Array([0x05, 0, 0, 0]); // truncated u32 length
  bv.sendTo("q", shortBatch);
  check(!!(await q.until((x) => x.bins.find((f) => bytesEq(f, wireFrame("v", shortBatch))))), "malformed BATCH is forwarded, not crashed on");
  check(bv.ws.readyState === WebSocket.OPEN, "malformed frames do not close the sender");
  p.ws.close();
  q.ws.close();
  bu.ws.close();
  bv.ws.close();
} catch (e) {
  console.log("  FAIL " + (e.stack || e));
  fails++;
} finally {
  for (const r of relays) await r.stop();
}
console.log(fails ? `${fails} FAILED` : "all relay tests passed");
process.exit(fails ? 1 : 0);
