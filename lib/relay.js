'use strict';

/**
 * Phone-client side of the relay: a WebSocket server that phone clients
 * connect to, plus raw-frame forwarding and status broadcasts.
 *
 * Client -> server:
 *   { "type": "subscribe", "stocks": [{ "code", "market", "exchange"? }],
 *     "viewed": "<code>" }
 *   Sent whenever the watchlist or the viewed stock changes.
 *
 * Server -> client:
 *   - Raw KIS frames, forwarded verbatim as strings (the client already
 *     has the parser; this server does not parse data frames).
 *   - { "type": "status", "connected": bool, "subs": [...], "rejected": [...] }
 *   - { "type": "error", "message": "..." }
 *
 * When a client disconnects, only its delivery stops; the KIS connection
 * stays up for the remaining clients. Desired subscriptions are the union
 * across connected clients, with the most recently reported `viewed`
 * stock taking allocation priority.
 */

const WebSocket = require('ws');
const { extractTrKey, trKeyToSymbol } = require('./parser');

class ClientRelay {
  /**
   * @param {object} opts
   * @param {import('http').Server} opts.httpServer
   * @param {function(): void} opts.onDesiredChange - called when the union
   *   of desired stocks/viewed changes
   * @param {object} [opts.logger=console]
   */
  constructor({ httpServer, onDesiredChange, logger = console }) {
    this.onDesiredChange = onDesiredChange || (() => {});
    this.logger = logger;
    /** Map<WebSocket, { stocks: Array, viewed: string|null }> */
    this.clients = new Map();
    this.stats = { forwarded: 0 };

    this.wss = new WebSocket.Server({ server: httpServer });
    this.wss.on('connection', (ws) => this.handleConnection(ws));

    // Drop dead clients.
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }
    }, 30000);
    this.heartbeat.unref?.();
  }

  handleConnection(ws) {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    this.clients.set(ws, { stocks: [], viewed: null });
    this.logger.log(`[relay] client connected (${this.clients.size} total)`);
    ws.on('message', (data) => this.handleMessage(ws, data));
    ws.on('close', () => {
      this.clients.delete(ws);
      this.logger.log(`[relay] client disconnected (${this.clients.size} total)`);
      this.onDesiredChange();
    });
    ws.on('error', () => {
      // 'close' follows; nothing to do here
    });
  }

  handleMessage(ws, data) {
    let msg = null;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      this.sendError(ws, 'message must be JSON');
      return;
    }
    if (!msg || msg.type !== 'subscribe') {
      this.sendError(ws, 'unknown message type (expected {"type":"subscribe",...})');
      return;
    }
    const stocks = Array.isArray(msg.stocks) ? msg.stocks : [];
    const cleaned = stocks
      .filter((s) => s && typeof s.code === 'string' && s.code.length > 0)
      .map((s) => ({
        code: s.code,
        market: s.market === 'US' ? 'US' : 'KR',
        exchange: typeof s.exchange === 'string' ? s.exchange : undefined,
      }));
    const state = this.clients.get(ws) || { stocks: [], viewed: null };
    state.stocks = cleaned;
    state.viewed = typeof msg.viewed === 'string' ? msg.viewed : null;
    this.clients.set(ws, state);
    this.onDesiredChange();
  }

  /** Union of desired stocks + latest viewed code across clients. */
  desired() {
    const byCode = new Map();
    let viewed = null;
    let viewedAt = -1;
    let i = 0;
    for (const state of this.clients.values()) {
      for (const s of state.stocks) {
        if (!byCode.has(s.code)) byCode.set(s.code, s);
      }
      if (state.viewed) {
        // Last writer wins: iterate in insertion order, later clients
        // overwrite earlier ones.
        viewed = state.viewed;
        viewedAt = i;
      }
      i += 1;
    }
    void viewedAt;
    return { stocks: [...byCode.values()], viewed };
  }

  /** Forward one raw KIS frame to clients whose watchlist contains it. */
  forwardFrame(raw) {
    const trKey = extractTrKey(raw);
    const symbol = trKeyToSymbol(trKey);
    let sent = 0;
    for (const [ws, state] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const codes = new Set(state.stocks.map((s) => s.code));
      if (symbol && !codes.has(symbol)) continue;
      try {
        ws.send(raw);
        sent += 1;
      } catch {
        // ignore send errors; heartbeat will reap dead sockets
      }
    }
    this.stats.forwarded += sent;
  }

  broadcastStatus(status) {
    const text = JSON.stringify({ type: 'status', ...status });
    for (const ws of this.clients.keys()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try {
        ws.send(text);
      } catch {
        // ignore
      }
    }
  }

  sendError(ws, message) {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'error', message }));
    } catch {
      // ignore
    }
  }

  stop() {
    clearInterval(this.heartbeat);
    for (const ws of this.wss.clients) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.wss.close();
  }
}

module.exports = { ClientRelay };
