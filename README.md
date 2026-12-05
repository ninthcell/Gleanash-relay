# Gleanash relay

**English** | [한국어](README.ko.md) | [日本語](README.ja.md) | [简体中文](README.zh.md)

The relay of Gleanash: a Cloudflare Worker with one
Durable Object per room (WebSocket Hibernation API).

Gleanash is an end-to-end encrypted image library with no server. Every device of a library keeps a
full replica and syncs with the others directly (WebRTC) when it can. The relay is the small piece in
the middle: it lets the devices of one library **find each other** in a room, and it **forwards
their frames** when no direct path exists. The frames are already encrypted and authenticated between
the devices, so the relay forwards opaque bytes. It stores nothing, cannot read anything, and logs
nothing (there is no `console` output in the code, and Workers Logs stay off).

This repository is a published copy of the relay folder of the Gleanash source tree. It is
self-contained: the Worker, its tests and its configuration. The apps are not part of it.

| path | |
|---|---|
| `src/index.js` | the Worker and the `Room` Durable Object (about 300 lines) |
| `wrangler.toml` | deploy configuration |
| `test/relay.test.mjs` | behaviour tests against a local `wrangler dev` |
| `test/dev.mjs` | starts the relay locally for the tests (`node test/dev.mjs 8811`) |

## Protocol

```
GET /health                                   -> 200 {"ok":true,"service":"gleanash-relay","protocol":1}
GET /v1/room/<32 hex>?id=<peer>&inst=<inst>      (WebSocket upgrade)
```

- **room**: 32 lowercase hex characters; the room id is the only thing a library's devices share with
  the relay. **id**: the device's peer id, 1–32 characters of `A-Za-z0-9_-`. **inst**: a per-process
  instance id, 1–64 characters of the same set. A bad request gets `400`, a wrong path `404`, a
  request without a WebSocket upgrade `426`, a browser origin that is not allowed `403`.
- **relay → client, text (JSON)**: `{"t":"welcome","you":id,"peers":[..]}` once on connect,
  `{"t":"join","peer":id}` and `{"t":"leave","peer":id}` as devices come and go,
  `{"t":"gone","peer":id}` when a frame was addressed to someone who is not there,
  `{"t":"dup"}` when the newcomer is refused, `{"t":"error","why":..}`.
- **client → relay, binary**: `[u8 n][to id, n bytes][payload]`.
  **relay → client, binary**: `[u8 n][from id, n bytes][payload]`, with the sender's id filled in by
  the relay. Text frames from a client are not forwarded.
- A text `ping` is answered `pong` by the runtime without waking the object.
- **Same id twice.** The same instance reconnecting replaces its old socket (close `4000`). A silent
  socket (no message, no ping for `STALE_MS`) is replaced by the newcomer (`4002`). A live socket of
  another instance means two copies of one device: the newcomer is refused (`4001`, `dup`).

| close code | meaning |
|---|---|
| `4000` | replaced by the same instance |
| `4001` | duplicate id; the newcomer is refused |
| `4002` | stale connection replaced |
| `4008` | room full (`MAX_PEERS`) |
| `4029` | rate limit (`RATE_PER_SEC`, `RATE_BURST`) |
| `4030` | daily cap (bytes or messages) |
| `4031` | blob cap (`BLOB_CAP`) |
| `4400` | protocol error (bad frame) |

### The one thing the relay looks at in a payload

The relay is media-blind, but it enforces a stateless cap on file transfers. It reads **only the
first byte** of an already-unwrapped payload. Session frames the relay can recognise:

- `0x11` BLOB: `type(1) tag(4) seq(8) stream(4) offset(8) gmac(16) payload`, a 41-byte header
  and then the sealed bytes of a file chunk.
- `0x05` BATCH: `0x05` followed by any number of `u32 big-endian length ‖ frame`; a batch never nests.

A BLOB whose end (`offset + payload length`) passes `BLOB_CAP` is not forwarded and its sender is
closed with `4031`. A frame shorter than its header, or a truncated batch, is malformed: the check is
skipped and the endpoints reject it. The relay reads no item id, MIME type, file size or per-file
state, and writes nothing. Set `BLOB_CAP` at least as high as the clients' direct-only threshold.

## Test locally

Node 18 or newer (22 was used). No Cloudflare account is needed.

```
npm install
npm test        # starts wrangler dev on 127.0.0.1:8811, 8812, 8814 and 8815, runs, stops them
```

`wrangler dev` also takes the port + 1000 for its inspector. `node test/dev.mjs 8811` starts one relay
by hand (it runs until killed).

## Deploy

You need a Cloudflare account. The free plan is enough to start (Durable Objects on the free plan must
be SQLite-backed; `wrangler.toml` declares that; nothing is ever written).

1. In `wrangler.toml`, set `ALLOWED_ORIGINS` to the origin(s) of your web app (comma separated, exact,
   with `https://`, no trailing slash). Native apps send no `Origin` header and are always allowed;
   browsers always send one and are checked (`*` allows every origin). Optionally uncomment `routes`
   for a custom domain on the same account.
2. Log in and deploy:
   ```
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   Wrangler prints the address, `https://<name>.<your-subdomain>.workers.dev`, where `<name>` is
   `name` in `wrangler.toml`. The relay origin for the clients is the same with `wss://`.
3. Check: `curl https://<address>/health` answers `{"ok":true,"service":"gleanash-relay","protocol":1}`.
4. Check the origin rule: a WebSocket-upgrade request with an allowed `Origin` to
   `/v1/room/00000000000000000000000000000000` answers `400` (allowed, but no id), with any other
   origin `403`.

### Settings to check in the Cloudflare dashboard

- **Workers & Pages → your Worker → Settings → Observability**: Workers Logs **off**
  (`wrangler.toml` sets `[observability] enabled = false`). Request logs would contain room ids in
  URLs. Do not run `wrangler tail` in normal operation for the same reason.
- **Durable Objects**: the `Room` namespace appears after the first deploy; nothing to configure.
  Storage stays at 0 bytes.
- **Security → WAF → Rate limiting rules** (recommended for a public launch; needs a custom domain,
  not available on `workers.dev`; the free plan allows one rule): one rule on the WebSocket upgrade,
  for example at most 60 requests per 10 s per IP to a path starting with `/v1/room/`, block for 10 s.
  It limits connection attempts (pairing-code guessing, room-full abuse, one client opening many
  rooms) before they reach the Worker. The limits inside the relay are per room and per connection;
  only this rule is per IP.
- **Plan**: for a public launch use **Workers Paid**. The free plan's 100,000 requests per day (an
  incoming WebSocket message counts 1/20 of a request) runs out at roughly a thousand active users,
  and when it does the relay stops for everyone that day.

### Limits (`[vars]` in `wrangler.toml`)

| var | default | |
|---|---|---|
| `MAX_PEERS` | 16 | connections per room |
| `MAX_MESSAGE_BYTES` | 262144 | per WebSocket message, routing header included |
| `DAILY_BYTES` | 8589934592 | soft per-room cap per UTC day, in memory (resets when the room goes idle) |
| `DAILY_MESSAGES` | 200000 | soft per-room cap on incoming messages per UTC day, in memory like `DAILY_BYTES`. Pings (answered by the runtime) are not counted. Over it: `error daily messages`, close `4030` |
| `RATE_PER_SEC` / `RATE_BURST` | 300 / 600 | messages per connection (token bucket) |
| `STALE_MS` | 60000 | a silent connection may be replaced by another instance of its id |
| `BLOB_CAP` | 10485760 | per BLOB chunk, `offset + payload` bytes: an over-cap chunk is not forwarded and its sender is closed with `4031` |

Why these values: 20 incoming messages bill as one request, so `DAILY_MESSAGES` bounds a room to
10,000 billed requests a day. A normal room sees far fewer than 2,000 messages a day. 8 GiB tunnelled
in 64 KiB chunks is 131,072 data messages, and 200,000 leaves room for batch, credit and ack messages
on top, so a real transfer is not cut off before `DAILY_BYTES` is. `RATE_PER_SEC` 300: a 5 MB/s
tunnel needs about 80 messages per second at 64 KiB per message. Both daily counters are soft: they
live in memory and reset when a room hibernates (the relay never writes storage), so they limit abuse
cost, they are not a hard guarantee. If you change a value, change this paragraph too.

Change them in `wrangler.toml` and run `npx wrangler deploy` again (or set them as variables in the
dashboard).

## Updating

`npx wrangler deploy` again. Open WebSockets are cut when a new version deploys; clients reconnect
with backoff and their sessions resume without data loss.

## How this repository is made

It is generated from the Gleanash source tree by a script that copies the relay folder, rewrites
references to the rest of the source tree out of the comments, and pushes the result here. Please do
not edit the files here by hand; they are overwritten on the next sync.
