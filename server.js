'use strict';

/**
 * kis-relay: persistent KIS OpenAPI real-time relay.
 *
 *  - Holds ONE long-lived plain-ws connection to KIS (ws://ops.koreainvestment.com:21000).
 *  - Phone clients connect here over WebSocket and send
 *    {"type":"subscribe","stocks":[...],"viewed":"..."}.
 *  - Raw KIS frames are forwarded verbatim to the clients that watch
 *    those stocks; subscription accept/reject + connection state are
 *    reported as {"type":"status",...}.
 *  - GET /health -> { ok, kisConnected, subs, uptimeSeconds }.
 *
 * Env: KIS_APP_KEY, KIS_APP_SECRET, KIS_ENV=real, PORT (Render provides),
 *      KIS_MAX_SUBS (default 3, the measured limit for this app key).
 *
 * No order functions. Market-data receive only.
 * Keys/secrets are never logged and never stored in the repo.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const { KisClient } = require('./lib/kis');
const { Screener } = require('./lib/screener');
const { SubscriptionManager } = require('./lib/subs');
const { ClientRelay } = require('./lib/relay');
const { splitFrame } = require('./lib/parser');
const { trSetFor, trKeyFor } = require('./lib/session');

// Minimal .env loader for local dev (Render supplies real env vars).
// .env is git-ignored; never commit keys.
(function loadDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch {
    // ignore .env read errors; env vars just stay unset
  }
})();

const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_SUBS = parseInt(process.env.KIS_MAX_SUBS || '3', 10);
const SCREENER_ENABLED = process.env.SCREENER_ENABLED !== '0';
const SCREENER_POLL_MS = parseInt(process.env.SCREENER_POLL_MS || '20000', 10);
const startedAt = Date.now();

const logger = {
  log: (...args) => console.log(new Date().toISOString(), ...args),
};

const subs = new SubscriptionManager({ maxSubs: MAX_SUBS, logger });
let relay = null;
let kisConnected = false;
let lastKisReason = 'starting';

/** Current desired subscription list, from the clients' union. */
function currentDesired() {
  if (!relay) return [];
  const { stocks, viewed } = relay.desired();
  const enriched = stocks.map((s) => ({ ...s, trKey: trKeyFor(s) }));
  const trSetOf = (stock) => trSetFor(stock.market, new Date());
  return SubscriptionManager.desiredList(enriched, viewed, trSetOf, MAX_SUBS);
}

/** Diff desired vs current and send subscribe/unsubscribe via KIS. */
function applyDesired() {
  if (!kisConnected) return;
  const desired = currentDesired();
  const { toSubscribe, toUnsubscribe } = subs.diff(desired);
  for (const u of toUnsubscribe) {
    kis.sendUnsubscribe(u.trId, u.trKey);
    subs.markUnsubscribed(u.trId, u.trKey);
    logger.log(`[relay] unsubscribe ${u.trId}/${u.trKey}`);
  }
  if (toSubscribe.length > 0) {
    for (const s of toSubscribe) subs.markPending(s.trId, s.trKey);
    kis.enqueueSubs(toSubscribe);
    logger.log(`[relay] subscribe ${toSubscribe.map((s) => `${s.trId}/${s.trKey}`).join(', ')}`);
  }
}

function broadcastStatus() {
  if (!relay) return;
  const snap = subs.snapshot();
  relay.broadcastStatus({
    connected: kisConnected,
    subs: snap.subs,
    rejected: snap.rejected,
    reason: kisConnected ? undefined : lastKisReason,
  });
}

const kis = new KisClient({
  appKey: process.env.KIS_APP_KEY,
  appSecret: process.env.KIS_APP_SECRET,
  logger,
  onFrame: (raw) => {
    const parsed = splitFrame(raw);
    if (parsed.kind === 'json') {
      const result = subs.applyResult(parsed.data);
      if (result) {
        logger.log(
          `[kis] subscribe ${result.accepted ? 'ACCEPTED' : 'REJECTED'} ` +
            `${result.trId}/${result.trKey} ${result.msgCd} ${result.msg}`,
        );
        if (!result.accepted && result.msgCd === 'OPSP0011') {
          // Our approval key was invalidated (a concurrent issuance
          // elsewhere). The current socket cannot subscribe any more;
          // force a reconnect with a fresh key.
          logger.log('[kis] OPSP0011: approval key invalidated, forcing reconnect');
          if (kis.ws) {
            try {
              kis.ws.close();
            } catch {
              // ignore
            }
          }
        }
        broadcastStatus();
      }
      return; // control frames are not forwarded to clients
    }
    if (parsed.kind === 'data') {
      if (relay) relay.forwardFrame(raw);
      return;
    }
    // pingpong / encrypted / unknown: handled or ignored inside KisClient.
  },
  onStatus: (status) => {
    const was = kisConnected;
    kisConnected = status.connected;
    lastKisReason = status.reason || (status.connected ? 'connected' : 'unknown');
    if (!kisConnected) {
      // Server-side subscriptions are gone with the socket.
      subs.resetAll();
    } else if (!was) {
      // Fresh connection: rejected marks from the dead socket do not apply.
      subs.resetRejected();
      applyDesired();
    }
    broadcastStatus();
  },
});

// --- US small-cap surge screener (REST ranking poll, no websocket subs) -----
// Reuses kis.getAccessToken()'s cache: no extra tokenP issuance, so it
// cannot invalidate the token the v2 app holds. Polls only in the US
// session (04:00-16:00 ET); hits at GET /screener. See lib/screener.js.
const screener = new Screener({
  kis,
  logger,
  pollMs: SCREENER_POLL_MS,
  onHit: (hit) => {
    logger.log(`[screener] HIT ${hit.symb} $${hit.price} +${hit.rate}% (${hit.excd})`);
  },
});

// --- HTTP server: /health + info -------------------------------------------
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    const snap = subs.snapshot();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      kisConnected,
      subs: snap.subs,
      rejected: snap.rejected,
      frames: kis.stats.frames,
      lastFrameAt: kis.stats.lastFrameAt,
      reconnects: kis.stats.reconnects,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    }));
    return;
  }
  if (url.pathname === '/screener') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ enabled: SCREENER_ENABLED, ...screener.snapshot() }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    service: 'kis-relay',
    version: '1.0.0',
    kisConnected,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    websocket: 'connect here and send {"type":"subscribe","stocks":[...],"viewed":"..."}',
    health: '/health',
  }));
});

relay = new ClientRelay({
  httpServer: server,
  logger,
  onDesiredChange: () => {
    // A client's watchlist/viewed changed, or a client left.
    // Rejected marks are cleared so a changed desired set can retry.
    subs.resetRejected();
    applyDesired();
    broadcastStatus();
  },
});

// --- Session ticker: re-evaluate TR sets every 30s --------------------------
// Pre-market 08:00-09:00 uses unified TRs, regular/after uses KRX TRs, so
// the subscription set must flip at 09:00 (and drop at 20:00 / weekends).
setInterval(() => {
  applyDesired();
}, 30000).unref();

server.listen(PORT, () => {
  logger.log(`[relay] listening on port ${PORT} (health: /health)`);
  if (!kis.hasKeys()) {
    logger.log('[relay] WARNING: KIS_APP_KEY / KIS_APP_SECRET are not set. Set them in Render env vars; the relay serves /health and waits for clients meanwhile.');
  }
  kis.connect();
  if (SCREENER_ENABLED) {
    screener.start();
    logger.log(`[screener] started, poll every ${SCREENER_POLL_MS}ms in US session (GET /screener for hits)`);
  }
});

process.on('SIGTERM', () => {
  logger.log('[relay] SIGTERM, shutting down');
  kis.stop();
  if (relay) relay.stop();
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  logger.log('[relay] SIGINT, shutting down');
  kis.stop();
  if (relay) relay.stop();
  server.close(() => process.exit(0));
});
