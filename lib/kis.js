'use strict';

/**
 * KIS OpenAPI client: access-token cache, approval-key issuance, and one
 * long-lived plain-websocket connection to the real-time server.
 *
 * Rules that matter (measured 2026-11-26/27, official docs):
 *  - Access token: 24h valid, 1-issuance-per-day principle. Cache it and
 *    re-issue only from 5 minutes before expiry. Never call tokenP in a
 *    tight loop.
 *  - Approval key: issue once per connection and use it immediately.
 *    Issuing a new approval key invalidates a previously issued, unused
 *    key (OPSP0011), so issuance and connect must not be separated by
 *    other issuance paths.
 *  - Websocket is plain ws only (wss gets no response):
 *    ws://ops.koreainvestment.com:21000 (real).
 *  - Subscribe sends are spaced 0.5s apart (official sample).
 *  - PINGPONG text frames are answered with a websocket pong.
 *  - Reconnect: fresh approval key, backoff min(2^retry, 30)s, never
 *    give up permanently.
 */

const WebSocket = require('ws');

const TOKEN_URL = 'https://openapi.koreainvestment.com:9443/oauth2/tokenP';
const APPROVAL_URL = 'https://openapi.koreainvestment.com:9443/oauth2/Approval';
const WS_REAL_URL = 'ws://ops.koreainvestment.com:21000';

const TOKEN_REFRESH_BEFORE_MS = 5 * 60 * 1000; // re-issue from 5 min before expiry
const SUBSCRIBE_GAP_MS = 500;
const FETCH_TIMEOUT_MS = 30000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJson(url, body, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // keep data null; caller reports the raw text
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

class KisClient {
  /**
   * @param {object} opts
   * @param {string} opts.appKey
   * @param {string} opts.appSecret
   * @param {function(string):void} opts.onFrame - raw KIS data frame
   * @param {function(object):void} opts.onStatus - { connected, reason? }
   * @param {object} [opts.logger=console]
   */
  constructor({ appKey, appSecret, onFrame, onStatus, logger = console }) {
    this.appKey = appKey || '';
    this.appSecret = appSecret || '';
    this.onFrame = onFrame;
    this.onStatus = onStatus || (() => {});
    this.logger = logger;

    this.ws = null;
    this.connected = false;
    this.stopping = false;
    this.retryCount = 0;
    this.reconnectTimer = null;
    this.sendQueue = Promise.resolve();

    // Access-token cache: { token, expiresAtMs }
    this.tokenCache = null;
    // The approval key of the current connection (never logged).
    this.approvalKey = null;

    this.stats = { frames: 0, lastFrameAt: null, reconnects: 0 };
  }

  hasKeys() {
    return Boolean(this.appKey && this.appSecret);
  }

  /** Cached access token; re-issues only from 5 min before expiry. */
  async getAccessToken() {
    const now = Date.now();
    if (
      this.tokenCache &&
      this.tokenCache.expiresAtMs - now > TOKEN_REFRESH_BEFORE_MS
    ) {
      return this.tokenCache.token;
    }
    const data = await postJson(TOKEN_URL, {
      grant_type: 'client_credentials',
      appkey: this.appKey,
      appsecret: this.appSecret,
    });
    if (!data || !data.access_token) {
      throw new Error(`tokenP returned no access_token: ${JSON.stringify(data).slice(0, 200)}`);
    }
    const expiresInMs = (data.expires_in || 86400) * 1000;
    this.tokenCache = { token: data.access_token, expiresAtMs: now + expiresInMs };
    this.logger.log('[kis] access token issued (cached, 24h)');
    return data.access_token;
  }

  /** One approval key per connection, issued immediately before connect. */
  async issueApprovalKey() {
    const data = await postJson(APPROVAL_URL, {
      grant_type: 'client_credentials',
      appkey: this.appKey,
      secretkey: this.appSecret,
    });
    if (!data || !data.approval_key) {
      throw new Error(`Approval returned no approval_key: ${JSON.stringify(data).slice(0, 200)}`);
    }
    return data.approval_key;
  }

  /**
   * Open (or re-open) the KIS websocket. Subscriptions are driven by the
   * caller via onStatus({connected:true}) -> applyDesired(); this client
   * only owns auth, the socket, and frame delivery.
   */
  async connect() {
    if (this.stopping) return false;
    if (!this.hasKeys()) {
      this.logger.log('[kis] no KIS_APP_KEY/KIS_APP_SECRET set; relay runs without KIS link');
      this.onStatus({ connected: false, reason: 'no_keys' });
      return false;
    }

    let approvalKey;
    try {
      // Warm the token cache first (also proves the credentials work);
      // the Approval call itself only needs appkey/secretkey.
      await this.getAccessToken();
      approvalKey = await this.issueApprovalKey();
    } catch (err) {
      this.logger.log(`[kis] auth failed: ${err.message}`);
      this.onStatus({ connected: false, reason: 'auth_failed' });
      this.scheduleReconnect();
      return false;
    }
    this.approvalKey = approvalKey;

    return new Promise((resolve) => {
      const ws = new WebSocket(WS_REAL_URL);
      this.ws = ws;
      let settled = false;
      const settle = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };

      ws.on('open', () => {
        this.connected = true;
        this.retryCount = 0;
        this.logger.log('[kis] websocket connected');
        this.onStatus({ connected: true });
        settle(true);
      });

      ws.on('message', (data) => {
        const text = data.toString('utf8');
        if (text.startsWith('PINGPONG')) {
          try {
            ws.pong(text);
          } catch {
            // ignore pong errors; the socket is going away anyway
          }
          return;
        }
        this.stats.frames += 1;
        this.stats.lastFrameAt = new Date().toISOString();
        this.onFrame(text);
      });

      const onGone = (reason) => {
        if (this.ws !== ws) return; // stale socket
        this.ws = null;
        this.connected = false;
        this.logger.log(`[kis] websocket closed (${reason})`);
        this.onStatus({ connected: false, reason });
        settle(false);
        if (!this.stopping) this.scheduleReconnect();
      };
      ws.on('close', () => onGone('closed'));
      ws.on('error', (err) => {
        this.logger.log(`[kis] websocket error: ${err.message}`);
        onGone('error');
      });
    });
  }

  /** Queue subscription sends with 0.5s gaps; unsubscribes go first. */
  enqueueSubs(desired) {
    this.sendQueue = this.sendQueue.then(async () => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      for (const sub of desired) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.sendSubscribe(sub.trId, sub.trKey);
        await sleep(SUBSCRIBE_GAP_MS);
      }
    });
  }

  /** Send one subscribe/unsubscribe immediately (caller handles spacing). */
  sendSubscribe(trId, trKey) {
    this.sendFrame(trId, trKey, '1');
  }

  sendUnsubscribe(trId, trKey) {
    this.sendFrame(trId, trKey, '2');
  }

  sendFrame(trId, trKey, trType) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.approvalKey) return false;
    const msg = {
      header: {
        approval_key: this.approvalKey,
        custtype: 'P',
        tr_type: trType,
        'content-type': 'utf-8',
      },
      body: { input: { tr_id: trId, tr_key: trKey } },
    };
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      this.logger.log(`[kis] send failed ${trId}/${trKey}: ${err.message}`);
      return false;
    }
  }

  scheduleReconnect() {
    if (this.stopping || this.reconnectTimer) return;
    const delay = Math.min(2 ** this.retryCount, 30) * 1000;
    this.retryCount += 1;
    this.stats.reconnects += 1;
    this.logger.log(`[kis] reconnecting in ${delay / 1000}s (attempt ${this.retryCount})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** Close the socket and stop reconnecting. */
  stop() {
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
  }
}

module.exports = { KisClient, TOKEN_URL, APPROVAL_URL, WS_REAL_URL };
