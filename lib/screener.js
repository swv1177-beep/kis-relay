'use strict';

/**
 * US small-cap surge screener (condition-search style, no order book).
 *
 * Why this exists: the KIS websocket subscription limit for this app key
 * measured 3 (2026-11-27, KIS_MAX_SUBS=41 applied, 30 subscribe attempts,
 * 3 accepted, rest OPSP0008). Subscribing to the whole US market is
 * structurally impossible, so discovery runs over REST ranking APIs and
 * only matching symbols are reported. The user asked for alerts within
 * tens of seconds of a surge, not tick-by-tick quotes.
 *
 * Design (2 steps, server-side so the phone can stay off):
 *  1. Poll HHDFS76290000 (up-down rate, GUBN=1 rising, NDAY=0 today) and
 *     HHDFS76270000 (volume surge, MINX=0 = 1 min ago) per exchange
 *     (NAS/NYS/AMS), every SCREENER_POLL_MS (default 20s, plan target
 *     10-30s), only while the US session is open (04:00-16:00 ET).
 *  2. Keep a symbol only if it is on BOTH lists (volume surge + rising),
 *     price <= $10 and day change >= +8%. A symbol alerts once per day.
 *
 * Token discipline: ranking calls reuse KisClient.getAccessToken(), the
 * same 24h cache the websocket path uses. No extra tokenP issuance, so
 * this cannot invalidate the token the v2 app holds (the 2026-11-27
 * 15:18 token-expiry incident was a second issuer sharing one app key).
 *
 * Endpoints (verified against the official KIS examples in
 * workspace/kis-open-trading-api/examples_llm/overseas_stock/):
 *  - /uapi/overseas-stock/v1/ranking/updown-rate, TR HHDFS76290000,
 *    params EXCD/NDAY/GUBN/VOL_RANG/AUTH/KEYB, output2 rows: symb, name, last,
 *    rate, tvol.
 *  - /uapi/overseas-stock/v1/ranking/volume-surge, TR HHDFS76270000,
 *    params EXCD/MINX/VOL_RANG/AUTH/KEYB, output2 rows carry symb.
 *  AUTH/KEYB must be present (empty string is fine) — the API rejects
 *  the call with "ERROR INPUT FIELD NOT FOUND [AUTH]" without them
 *  (found live 2026-11-27 23:25 KST).
 *  Headers: authorization Bearer <token>, appkey, appsecret,
 *  tr_id, custtype P, tr_cont (empty on first page).
 *
 * NOT verified live yet: ranking-API rate limits, whether pre-market
 * data appears in these rankings, and response latency. The first live
 * run must be watched during a US session and the poll interval tuned
 * from what it shows. No alert channel is wired here yet (chat / news
 * viewer / v2 app — user decision pending); hits are exposed via
 * snapshot() and the relay's GET /screener endpoint.
 */

const BASE_URL = 'https://openapi.koreainvestment.com:9443';
const UPDOWN_URL = '/uapi/overseas-stock/v1/ranking/updown-rate';
const VOLUME_SURGE_URL = '/uapi/overseas-stock/v1/ranking/volume-surge';
const TR_UPDOWN = 'HHDFS76290000';
const TR_VOLUME_SURGE = 'HHDFS76270000';
const EXCHANGES = ['NAS', 'NYS', 'AMS'];
const FETCH_TIMEOUT_MS = 15000;
// KIS rejects bursts with "초당 거래건수를 초과하였습니다" (per-second
// transaction limit). The ranking calls are therefore serialized with a
// 1s gap between them instead of Promise.all (found live 2026-11-27
// 23:36 KST: HHDFS76270000 failed HTTP 500 rt_cd=1 on parallel calls).
const CALL_DELAY_MS = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULTS = {
  maxPrice: 10, // USD, user condition: $10 or less
  minRate: 8, // %, user condition: +8% or more vs previous day
  pollMs: 20000, // plan target 10-30s; 20s default, tune from live run
  maxHits: 200,
};

/** US session window (ET): pre-market 04:00 through regular close 16:00. */
function isUsSession(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  const weekday = get('weekday');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return minutes >= 4 * 60 && minutes < 16 * 60;
}

function toNumber(value) {
  if (value == null || String(value).trim() === '') return NaN;
  const n = Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

/**
 * One up-down-rate row passes the user's price / change conditions.
 * Row fields are the KIS output2 names (last, rate as strings).
 */
function passesFilter(row, { maxPrice, minRate } = DEFAULTS) {
  const price = toNumber(row.last);
  const rate = toNumber(row.rate);
  if (!row.symb || Number.isNaN(price) || Number.isNaN(rate)) return false;
  return price <= maxPrice && rate >= minRate;
}

/** Keep only symbols present on both the rising list and the surge list. */
function intersectCandidates(updownRows, surgeSymbols) {
  const surge = new Set([...surgeSymbols].map((s) => String(s)));
  return updownRows.filter((row) => surge.has(String(row.symb)));
}

async function fetchRanking({ baseUrl, path, trId, params, token, appKey, appSecret, fetchFn }) {
  const url = new URL(path, baseUrl);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        appkey: appKey,
        appsecret: appSecret,
        tr_id: trId,
        custtype: 'P',
        tr_cont: '',
      },
      signal: ctrl.signal,
    });
    const data = await res.json();
    if (!res.ok || data.rt_cd !== '0') {
      throw new Error(
        `ranking ${trId} failed: HTTP ${res.status} rt_cd=${data.rt_cd} msg=${data.msg1 || ''}`.trim(),
      );
    }
    return Array.isArray(data.output2) ? data.output2 : [];
  } finally {
    clearTimeout(timer);
  }
}

class Screener {
  /**
   * @param {object} opts
   * @param {object} opts.kis - KisClient (token cache + appKey/appSecret)
   * @param {object} [opts.logger=console]
   * @param {number} [opts.pollMs=20000]
   * @param {object} [opts.filter] - { maxPrice, minRate }
   * @param {function} [opts.fetchRanking] - injected ranking fetcher (tests)
   * @param {function} [opts.onHit] - called with each new hit
   * @param {function} [opts.now] - clock injection (tests)
   */
  constructor({ kis, logger = console, pollMs = DEFAULTS.pollMs, filter, fetchRanking: fetchRankingFn, onHit, now }) {
    this.kis = kis;
    this.logger = logger;
    this.pollMs = pollMs;
    this.filter = { ...DEFAULTS, ...(filter || {}) };
    this.fetchRanking = fetchRankingFn || fetchRanking;
    this.onHit = onHit || (() => {});
    this.now = now || (() => new Date());
    this.timer = null;
    this.seen = new Set(); // symb + ET date, alerts once per day
    this.hits = [];
    this.polls = 0;
    this.lastPollAt = null;
    this.lastError = null;
    this.lastSkippedOutsideSession = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.pollOnce().catch((err) => {
        this.lastError = String(err && err.message ? err.message : err);
        this.logger.log(`[screener] poll error: ${this.lastError}`);
      });
    }, this.pollMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One poll cycle. Returns { skipped } outside the US session. */
  async pollOnce() {
    const now = this.now();
    if (!isUsSession(now)) {
      this.lastSkippedOutsideSession = true;
      return { skipped: true, newHits: [] };
    }
    this.lastSkippedOutsideSession = false;
    if (!this.kis.hasKeys()) throw new Error('no KIS keys set');
    const token = await this.kis.getAccessToken();
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
    const newHits = [];
    for (const excd of EXCHANGES) {
      // Serialized with a 1s gap: parallel calls trip the KIS per-second
      // transaction limit ("초당 거래건수를 초과하였습니다").
      const updownRows = await this.fetchRanking({
        baseUrl: BASE_URL,
        path: UPDOWN_URL,
        trId: TR_UPDOWN,
        params: { EXCD: excd, NDAY: '0', GUBN: '1', VOL_RANG: '0', AUTH: '', KEYB: '' },
        token,
        appKey: this.kis.appKey,
        appSecret: this.kis.appSecret,
        fetchFn: fetch,
      });
      await sleep(CALL_DELAY_MS);
      const surgeRows = await this.fetchRanking({
        baseUrl: BASE_URL,
        path: VOLUME_SURGE_URL,
        trId: TR_VOLUME_SURGE,
        params: { EXCD: excd, MINX: '0', VOL_RANG: '0', AUTH: '', KEYB: '' },
        token,
        appKey: this.kis.appKey,
        appSecret: this.kis.appSecret,
        fetchFn: fetch,
      });
      await sleep(CALL_DELAY_MS);
      const candidates = intersectCandidates(updownRows, surgeRows.map((r) => r.symb || r.rsym));
      for (const row of candidates) {
        if (!passesFilter(row, this.filter)) continue;
        const key = `${day}:${row.symb}`;
        if (this.seen.has(key)) continue;
        this.seen.add(key);
        const hit = {
          symb: String(row.symb),
          name: row.name || '',
          excd,
          price: toNumber(row.last),
          rate: toNumber(row.rate),
          volume: toNumber(row.tvol),
          at: now.toISOString(),
        };
        this.hits.push(hit);
        if (this.hits.length > this.filter.maxHits) this.hits.shift();
        newHits.push(hit);
        this.onHit(hit);
      }
    }
    this.polls += 1;
    this.lastPollAt = now.toISOString();
    this.lastError = null;
    if (newHits.length > 0) {
      this.logger.log(
        `[screener] ${newHits.length} new hit(s): ` +
          newHits.map((h) => `${h.symb} $${h.price} +${h.rate}%`).join(', '),
      );
    }
    return { skipped: false, newHits };
  }

  snapshot() {
    return {
      running: Boolean(this.timer),
      pollMs: this.pollMs,
      filter: { maxPrice: this.filter.maxPrice, minRate: this.filter.minRate },
      polls: this.polls,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      outsideSession: this.lastSkippedOutsideSession,
      hits: [...this.hits],
    };
  }
}

module.exports = {
  Screener,
  isUsSession,
  passesFilter,
  intersectCandidates,
  DEFAULTS,
  TR_UPDOWN,
  TR_VOLUME_SURGE,
};
