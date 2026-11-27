# kis-relay

Persistent relay for the Korea Investment & Securities (KIS) OpenAPI
real-time websocket. It holds **one long-lived connection** to KIS and
forwards live trade/book frames to phone clients over WebSocket.

## Why this exists

The v2 stock app runs in an artifact environment where every server call
spawns a fresh process, so a websocket connection cannot be kept alive
there. The workaround (poll windows that issue a key, connect, subscribe
and drain frames) kept breaking: window gaps, approval keys invalidating
each other (OPSP0011), and the 3-subscription budget being split across
windows. This server fixes that structurally: connect once, stay
connected, and push frames as they arrive.

Data source is the KIS OpenAPI only. No other market-data vendor.
No order functions — market-data receive only.

## Architecture

```
phone app  <--WebSocket-->  kis-relay  <--plain ws-->  KIS ops.koreainvestment.com:21000
                              |  /health (GET)
                              +-- token cache (24h, refresh 5 min before expiry)
                              +-- approval key: 1 per connection, issued right before connect
                              +-- subscription manager (max 3, viewed stock's trade+book first)
                              +-- session TR switching (see below)
```

- **KIS websocket is plain `ws` only** (`ws://ops.koreainvestment.com:21000`).
  `wss://` gets no response.
- **Approval key**: issued once per connection and used immediately.
  Issuing a new key invalidates a previously issued unused key (OPSP0011),
  so issuance and connect are never separated by other issuance paths.
- **Access token**: cached 24h, re-issued only from 5 min before expiry
  (1-issuance-per-day principle — never call `tokenP` in a loop).
- **Subscribe sends** are spaced 0.5s apart (official sample).
  Unsubscribe uses `tr_type: "2"`.
- **PINGPONG** text frames are answered with a websocket pong.
- **Reconnect**: backoff `min(2^retry, 30)`s, fresh approval key, restore
  subscriptions. Never gives up permanently.
- **Frames are forwarded verbatim** (raw strings) to the clients that
  watch those stocks. This server does not parse data frames; the client
  already has the parser.

## Session TR selection (KST)

| Session | TRs |
|---|---|
| KR pre-market 08:00–09:00 | `H0UNCNT0` / `H0UNASP0` (unified KRX+NXT) |
| KR regular 09:00–15:30 | `H0STCNT0` / `H0STASP0` |
| KR after-hours 15:30–20:00 | `H0STCNT0` / `H0STASP0` |
| US open (04:00–16:00 ET) | `HDFSCNT0` / `HDFSASP0`, key `D`+market(3)+symbol (e.g. `DNASAAPL`) |

KRX-only TRs accept the subscription in pre-market but deliver no frames
(measured 2026-11-27) — that is why the unified TRs are used 08:00–09:00.
After-hours-only TRs (`H0STOAA0` etc.) are NOT used: their current support
is unconfirmed. US holidays and KR holidays are not modelled.

## Subscription budget

This app key accepts **3 subscriptions** (measured; the 4th is rejected
with `OPSP0008 MAX SUBSCRIBE OVER`). Allocation: the currently viewed
stock's trade+book pair first, then the next stock's trade. Accept/reject
per subscription is tracked and exposed in status/`/health`.

## Client protocol

Phone client connects to the relay over WebSocket (same host/port) and sends:

```json
{ "type": "subscribe", "stocks": [{ "code": "005930", "market": "KR" }], "viewed": "005930" }
```

- `market`: `"KR"` or `"US"`. For US, optional `"exchange"`: `"NAS"` (default), `"NYS"`, `"AMS"`.
- Send again whenever the watchlist or the viewed stock changes.

Server sends back:

- Raw KIS frames (strings) for the stocks that client watches.
- `{"type":"status","connected":true,"subs":[...],"rejected":[...]}`
  on connection/subscription changes.
- `{"type":"error","message":"..."}` on malformed client messages.

When a client disconnects, only its delivery stops; the KIS connection
stays up for the remaining clients.

## Environment variables

| Name | Required | Notes |
|---|---|---|
| `KIS_APP_KEY` | yes | KIS Developers app key (~36 chars). Enter in Render dashboard, never in code/chat. |
| `KIS_APP_SECRET` | yes | KIS app secret (~180 chars). Same. |
| `KIS_ENV` | no | `real` (default path uses the real endpoint). |
| `KIS_MAX_SUBS` | no | Subscription budget, default `3`. |
| `PORT` | no | Provided by Render. Local default `3000`. |

Without keys the server still boots and serves `/health`
(`kisConnected: false`) so deployment can be verified before keys exist.

## Run locally

```bash
npm install
npm test        # unit tests (parser multi-record split, sub diff, sessions)
cp .env.example .env   # fill in your keys (never commit .env)
npm start
curl localhost:3000/health
```

## Deploy on Render (free tier first)

1. Create a **Web Service** from this repo.
2. **Build command:** `npm install`
3. **Start command:** `npm start`
4. **Environment variables:** `KIS_APP_KEY`, `KIS_APP_SECRET`, `KIS_ENV=real`
   (set in Dashboard → Service → Environment; `PORT` is set by Render).
5. **Health check path:** `/health`
6. Runtime: Node 20+ (see `engines` in `package.json`).

Free tier note: a free Render web service spins down after 15 minutes
without inbound traffic, which drops the KIS connection (the relay
reconnects automatically when it wakes). To keep it awake on the free
tier, ping `GET /health` every 5 minutes from an external cron. For a
truly always-on relay, use a paid instance (Starter, $7/mo).

## Health

`GET /health` →

```json
{ "ok": true, "kisConnected": true, "subs": [], "rejected": [],
  "frames": 1234, "lastFrameAt": "2026-11-27T...", "reconnects": 0,
  "uptimeSeconds": 3600 }
```

## Tests

`npm test` — Node's built-in test runner, no extra dependencies.
Fixtures include real `H0UNASP0` frames captured from a live probe
(2026-11-27 08:52 KST): one record of 66 fields, quantities changing
frame to frame.

## Security

- App key/secret live only in environment variables. They are never
  logged, never written to disk by this server, and never committed.
- `.gitignore` covers `.env` and `node_modules/`.
