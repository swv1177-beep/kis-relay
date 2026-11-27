'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { krSession, usSession, trSetFor, trKeyFor } = require('../lib/session');

// 2026-11-27 is a Friday. KST = UTC+9, ET = UTC-5 (EST after Nov 1).
const utc = (...args) => new Date(Date.UTC(...args));

test('krSession: pre-market 08:30 KST -> pre', () => {
  assert.equal(krSession(utc(2026, 10, 26, 23, 30)), 'pre'); // Fri 08:30 KST
});

test('krSession: regular 09:30 KST -> regular', () => {
  assert.equal(krSession(utc(2026, 10, 27, 0, 30)), 'regular'); // Fri 09:30 KST
});

test('krSession: after-hours 16:00 KST -> after', () => {
  assert.equal(krSession(utc(2026, 10, 27, 7, 0)), 'after'); // Fri 16:00 KST
});

test('krSession: 21:00 KST -> closed; Saturday -> closed', () => {
  assert.equal(krSession(utc(2026, 10, 27, 12, 0)), 'closed'); // Fri 21:00 KST
  assert.equal(krSession(utc(2026, 10, 28, 1, 0)), 'closed'); // Sat 10:00 KST
});

test('trSetFor: KR pre-market uses unified TRs, regular uses KRX TRs', () => {
  assert.deepEqual(trSetFor('KR', utc(2026, 10, 26, 23, 30)), {
    cnt: 'H0UNCNT0',
    asp: 'H0UNASP0',
  });
  assert.deepEqual(trSetFor('KR', utc(2026, 10, 27, 0, 30)), {
    cnt: 'H0STCNT0',
    asp: 'H0STASP0',
  });
  assert.equal(trSetFor('KR', utc(2026, 10, 27, 12, 0)), null);
});

test('usSession: 10:00 ET open, 02:00 ET closed', () => {
  assert.equal(usSession(utc(2026, 10, 27, 15, 0)), 'open'); // Fri 10:00 ET
  assert.equal(usSession(utc(2026, 10, 27, 7, 0)), 'closed'); // Fri 02:00 ET
});

test('trKeyFor: KR code as-is, US D+market+symbol', () => {
  assert.equal(trKeyFor({ code: '005930', market: 'KR' }), '005930');
  assert.equal(trKeyFor({ code: 'TSLA', market: 'US', exchange: 'NAS' }), 'DNASTSLA');
  assert.equal(trKeyFor({ code: 'AAPL', market: 'US', exchange: 'NAS' }), 'DNASAAPL');
  assert.equal(trKeyFor({ code: 'TSLA', market: 'US' }), 'DNASTSLA'); // default NAS
});
