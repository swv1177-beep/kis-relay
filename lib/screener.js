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
 *     The up-down call is paginated to 2 pages (top ~60 risers per
 *     exchange) because the ranking returns one page at a time (tr_cont
 *     M/F + ctx_area_nk) and a +8% stock can sit below page 1 on a busy
 *     day. The volume-surge call stays on page 1.
 *  2. Keep a symbol only if it is on BOTH lists (volume surge + rising),
 *     price <= $10 and day change >= +8%, then drop junk: warrants and
 *     leveraged/inverse ETPs (matched on the Korean name), and names with
 *     less than $5,000 traded value today (price x tvol). The ranking
 *     calls also ask for VOL_RANG=2 (>= 1,000 shares) at the API level.
 *     A symbol alerts once per day.
 *
 * Live evidence (2026-11-27 night, 1,136 polls, 0 errors, 135 hits):
 * 36 of the 135 hits were junk — 29 leveraged 2X ETPs and 7 warrants —
 * and 23 had under 1,000 shares traded (one had 12). The v2 filters
 * below cut those out: the same night's data leaves ~60 clean hits.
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
 *
 * v2 (2026-11-28): junk filters (warrants, leveraged ETPs), traded-value
 * floor, VOL_RANG=2, up-down pagination to 2 pages, overlap guard on the
 * poll timer. Pagination and the new filters are unit-tested; their live
 * effect needs the next US session (Mon 2026-11-30, pre-market 18:00 KST).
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
  // v2 quality gates (proven by the 2026-11-27 night data: 135 hits,
  // 36 junk, 23 under 1,000 shares). VOL_RANG=2 asks the API for
  // >= 1,000 shares; minTradedValue drops names nobody is trading.
  volRang: '2', // KIS volume condition: 0 all, 1 >=100, 2 >=1,000, 3 >=10,000
  minTradedValue: 5000, // USD, price x today's volume
  updownMaxPages: 2, // up-down ranking pages per exchange (1 page = top ~30)
};

// Warrants and leveraged/inverse ETPs are not small-cap stocks. Matched
// on the Korean name the ranking returns (every 2X product carries 2X,
// every warrant carries 워런트). Name-based so real stocks that merely
// end in W (TRAW, SBSW) survive. Missing name fails open (kept).
const JUNK_NAME_RE = /워런트|warrant|2X|3X|레버리지|인버스|LEVERAGE|DEFIANCE/i;

function isJunkRow(row) {
  const name = row && row.name ? String(row.name) : '';
  if (!name) return false;
  return JUNK_NAME_RE.test(name);
}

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
 * The traded-value floor drops names with almost no trading; a row
 * without a usable volume fails open (kept) rather than dropped.
 */
function passesFilter(row, { maxPrice, minRate, minTradedValue } = DEFAULTS) {
  const price = toNumber(row.last);
  const rate = toNumber(row.rate);
  if (!row.symb || Number.isNaN(price) || Number.isNaN(rate)) return false;
  if (!(price <= maxPrice && rate >= minRate)) return false;
  const vol = toNumber(row.tvol);
  if (!Number.isNaN(vol) && Number.isFinite(minTradedValue) && price * vol < minTradedValue) return false;
  return true;
}

/** Keep only symbols present on both the rising list and the surge list. */
function intersectCandidates(updownRows, surgeSymbols) {
  const surge = new Set([...surgeSymbols].map((s) => String(s)));
  return updownRows.filter((row) => surge.has(String(row.symb)));
}

/**
 * One ranking page. Returns { rows, nextKey }: nextKey is the KEYB for
 * the following page when the response header tr_cont is M/F, else null.
 * (Official pattern: tr_cont M/F = more pages, ctx_area_nk = next key.)
 */
async function fetchRanking({ baseUrl, path, trId, params, token, appKey, appSecret, fetchFn, trCont = '' }) {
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
        tr_cont: trCont,
      },
      signal: ctrl.signal,
    });
    const data = await res.json();
    if (!res.ok || data.rt_cd !== '0') {
      throw new Error(
        `ranking ${trId} failed: HTTP ${res.status} rt_cd=${data.rt_cd} msg=${data.msg1 || ''}`.trim(),
      );
    }
    const rows = Array.isArray(data.output2) ? data.output2 : [];
    const headers = res.headers && typeof res.headers.get === 'function' ? res.headers : null;
    const cont = headers ? String(headers.get('tr_cont') || '').toUpperCase() : '';
    const nextKey = (cont === 'M' || cont === 'F') && headers.get('ctx_area_nk')
      ? String(headers.get('ctx_area_nk'))
      : null;
    return { rows, nextKey };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch up to maxPages of a ranking, following the continuation key.
 * Tolerates a fetcher that returns a plain row array (no pagination).
 * Sleeps CALL_DELAY_MS between pages so the per-second limit is kept.
 */
async function fetchRankingPages(fetchRankingFn, args, maxPages) {
  const all = [];
  let nextKey = null;
  let trCont = '';
  for (let page = 0; page < maxPages; page += 1) {
    const params = { ...args.params };
    if (nextKey) params.KEYB = nextKey;
    const result = await fetchRankingFn({ ...args, params, trCont });
    const rows = Array.isArray(result) ? result : result.rows || [];
    const key = Array.isArray(result) ? null : result.nextKey || null;
    all.push(...rows);
    if (!key) break;
    nextKey = key;
    trCont = 'N';
    await sleep(CALL_DELAY_MS);
  }
  return all;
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
    this.polling = false; // overlap guard: never run two polls at once
    this.seen = new Set(); // symb + ET date, alerts once per day
    this.hits = [];
    this.polls = 0;
    this.lastPollAt = null;
    this.lastError = null;
    this.lastSkippedOutsideSession = false;
    this.junkFiltered = 0; // warrants / leveraged ETPs dropped
    this.valueFiltered = 0; // rows dropped by the traded-value floor
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.polling) {
        this.logger.log('[screener] previous poll still running, skipping tick');
        return;
      }
      this.polling = true;
      this.pollOnce()
        .catch((err) => {
          this.lastError = String(err && err.message ? err.message : err);
          this.logger.log(`[screener] poll error: ${this.lastError}`);
        })
        .finally(() => {
          this.polling = false;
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
      const updownRows = await fetchRankingPages(
        this.fetchRanking,
        {
          baseUrl: BASE_URL,
          path: UPDOWN_URL,
          trId: TR_UPDOWN,
          params: { EXCD: excd, NDAY: '0', GUBN: '1', VOL_RANG: this.filter.volRang, AUTH: '', KEYB: '' },
          token,
          appKey: this.kis.appKey,
          appSecret: this.kis.appSecret,
          fetchFn: fetch,
        },
        this.filter.updownMaxPages,
      );
      await sleep(CALL_DELAY_MS);
      const surgeRows = await fetchRankingPages(
        this.fetchRanking,
        {
          baseUrl: BASE_URL,
          path: VOLUME_SURGE_URL,
          trId: TR_VOLUME_SURGE,
          params: { EXCD: excd, MINX: '0', VOL_RANG: this.filter.volRang, AUTH: '', KEYB: '' },
          token,
          appKey: this.kis.appKey,
          appSecret: this.kis.appSecret,
          fetchFn: fetch,
        },
        1,
      );
      await sleep(CALL_DELAY_MS);
      const candidates = intersectCandidates(updownRows, surgeRows.map((r) => r.symb || r.rsym));
      for (const row of candidates) {
        if (isJunkRow(row)) {
          this.junkFiltered += 1;
          continue;
        }
        if (!passesFilter(row, this.filter)) {
          // Count only rows that passed price/rate but failed the value floor.
          const price = toNumber(row.last);
          const rate = toNumber(row.rate);
          const vol = toNumber(row.tvol);
          if (
            row.symb && !Number.isNaN(price) && !Number.isNaN(rate) &&
            price <= this.filter.maxPrice && rate >= this.filter.minRate &&
            !Number.isNaN(vol) && price * vol < this.filter.minTradedValue
          ) {
            this.valueFiltered += 1;
          }
          continue;
        }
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
      filter: {
        maxPrice: this.filter.maxPrice,
        minRate: this.filter.minRate,
        volRang: this.filter.volRang,
        minTradedValue: this.filter.minTradedValue,
        updownMaxPages: this.filter.updownMaxPages,
      },
      polls: this.polls,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      outsideSession: this.lastSkippedOutsideSession,
      junkFiltered: this.junkFiltered,
      valueFiltered: this.valueFiltered,
      hits: [...this.hits],
    };
  }
}

module.exports = {
  Screener,
  isUsSession,
  passesFilter,
  intersectCandidates,
  isJunkRow,
  fetchRankingPages,
  DEFAULTS,
  TR_UPDOWN,
  TR_VOLUME_SURGE,
};
