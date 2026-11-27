'use strict';

/**
 * Market-session logic (KST for KR, America/New_York for US).
 *
 * KR (KST, no DST):
 *  - pre-market 08:00-09:00 : NXT pre-market is live continuous trading,
 *    so the unified TRs (KRX+NXT) carry the data. KRX-only TRs accept the
 *    subscription in this window but deliver no frames (measured 2026-11-27).
 *  - regular    09:00-15:30 : KRX TRs
 *  - after      15:30-20:00 : KRX TRs (after-hours-only TRs H0STOAA0 etc.
 *    have unconfirmed current support, so they are NOT used)
 *  - closed otherwise (incl. weekends)
 * US (ET):
 *  - open 04:00-16:00 ET (pre 04:00-09:30, regular 09:30-16:00, after
 *    16:00 is not covered by the free HDFS feed in this relay)
 *  - closed otherwise (incl. weekends; US holidays are not modelled)
 *
 * All functions accept an optional Date (default: now) so tests can inject
 * fixed moments.
 */

const US_MARKET_CODES = Object.freeze({
  NAS: 'NAS', // NASDAQ
  NYS: 'NYS', // NYSE
  AMS: 'AMS', // AMEX
});

function kstParts(date = new Date()) {
  // KST = UTC+9, no DST.
  const kst = new Date(date.getTime() + 9 * 3600 * 1000);
  return {
    day: kst.getUTCDay(), // 0 Sun .. 6 Sat
    minutes: kst.getUTCHours() * 60 + kst.getUTCMinutes(),
  };
}

function etParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(date).map((p) => [p.type, p.value]),
  );
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  let hour = parseInt(parts.hour, 10);
  if (hour === 24) hour = 0; // Intl can emit "24" at midnight
  return {
    day: dayMap[parts.weekday],
    minutes: hour * 60 + parseInt(parts.minute, 10),
  };
}

function isWeekend(day) {
  return day === 0 || day === 6;
}

/** 'pre' | 'regular' | 'after' | 'closed' */
function krSession(date = new Date()) {
  const { day, minutes } = kstParts(date);
  if (isWeekend(day)) return 'closed';
  if (minutes >= 8 * 60 && minutes < 9 * 60) return 'pre';
  if (minutes >= 9 * 60 && minutes < 15 * 60 + 30) return 'regular';
  if (minutes >= 15 * 60 + 30 && minutes < 20 * 60) return 'after';
  return 'closed';
}

/** 'open' | 'closed' */
function usSession(date = new Date()) {
  const { day, minutes } = etParts(date);
  if (isWeekend(day)) return 'closed';
  if (minutes >= 4 * 60 && minutes < 16 * 60) return 'open';
  return 'closed';
}

/** TR pair for a market in a session, or null when the market is closed. */
function trSetFor(market, date = new Date()) {
  if (market === 'KR') {
    const s = krSession(date);
    if (s === 'pre') return { cnt: 'H0UNCNT0', asp: 'H0UNASP0' };
    if (s === 'regular' || s === 'after') return { cnt: 'H0STCNT0', asp: 'H0STASP0' };
    return null;
  }
  if (market === 'US') {
    if (usSession(date) === 'open') return { cnt: 'HDFSCNT0', asp: 'HDFSASP0' };
    return null;
  }
  return null;
}

/** tr_key for a stock: KR code as-is; US "D" + market(3) + symbol. */
function trKeyFor(stock) {
  if (stock.market === 'US') {
    const mkt = US_MARKET_CODES[stock.exchange] || 'NAS';
    return `D${mkt}${stock.code}`;
  }
  return stock.code;
}

module.exports = {
  krSession,
  usSession,
  trSetFor,
  trKeyFor,
  US_MARKET_CODES,
  kstParts,
  etParts,
};
