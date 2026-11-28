'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Screener,
  isUsSession,
  passesFilter,
  intersectCandidates,
  isJunkRow,
  fetchRankingPages,
  TR_UPDOWN,
  TR_VOLUME_SURGE,
} = require('../lib/screener');

test('passesFilter: price $10 and +8% are the inclusive boundaries', () => {
  assert.equal(passesFilter({ symb: 'A', last: '10.00', rate: '8.0', tvol: '100000' }), true);
  assert.equal(passesFilter({ symb: 'A', last: '10.01', rate: '8.0', tvol: '100000' }), false);
  assert.equal(passesFilter({ symb: 'A', last: '9.99', rate: '7.99', tvol: '100000' }), false);
  assert.equal(passesFilter({ symb: 'A', last: '', rate: '12', tvol: '100000' }), false);
  assert.equal(passesFilter({ last: '5', rate: '12', tvol: '100000' }), false);
});

test('passesFilter: traded-value floor drops thin names, missing volume fails open', () => {
  // $0.55 x 108 shares = $59.40 traded — the ONEN case from 2026-11-27.
  assert.equal(passesFilter({ symb: 'A', last: '0.55', rate: '9.88', tvol: '108' }), false);
  // $1.00 x 5,000 shares = $5,000 exactly — boundary passes.
  assert.equal(passesFilter({ symb: 'A', last: '1.00', rate: '9.0', tvol: '5000' }), true);
  // $1.00 x 4,999 shares = $4,999 — just below.
  assert.equal(passesFilter({ symb: 'A', last: '1.00', rate: '9.0', tvol: '4999' }), false);
  // No volume field at all: fail open, do not drop a real surge.
  assert.equal(passesFilter({ symb: 'A', last: '5.00', rate: '12.0' }), true);
});

test('isJunkRow: warrants and leveraged ETPs are junk, real W-ending stocks survive', () => {
  assert.equal(isJunkRow({ symb: 'BZFDW', name: '버즈피드 콜 워런트(2026-12-03)' }), true);
  assert.equal(isJunkRow({ symb: 'RGTIW', name: '리게티 컴퓨팅 콜 워런트(2027-02-03)' }), true);
  assert.equal(isJunkRow({ symb: 'PLUL', name: '레버리지셰어즈 플러그 파워(PLUG) 2X' }), true);
  assert.equal(isJunkRow({ symb: 'IONC', name: '코기 아이온큐(IONQ) 2X' }), true);
  assert.equal(isJunkRow({ symb: 'RAML', name: 'LEVERAGE SHARES MEMORY DAILY 2X' }), true);
  assert.equal(isJunkRow({ symb: 'DRAL', name: 'DEFIANCE DRAM DAILY 2X' }), true);
  assert.equal(isJunkRow({ symb: 'XXXX', name: '인버스 ETF' }), true);
  // Real companies that merely end in W must survive the filter.
  assert.equal(isJunkRow({ symb: 'TRAW', name: '트로스 파머' }), false);
  assert.equal(isJunkRow({ symb: 'SBSW', name: '시바녜 스틸워터(ADR)' }), false);
  assert.equal(isJunkRow({ symb: 'VS', name: '버서스 시스템스' }), false);
  // Missing name fails open.
  assert.equal(isJunkRow({ symb: 'ABCD' }), false);
  assert.equal(isJunkRow({ symb: 'ABCD', name: '' }), false);
});

test('fetchRankingPages: follows the continuation key, stops at maxPages and at no nextKey', async () => {
  const calls = [];
  const fetcher = async ({ params, trCont }) => {
    calls.push({ keyb: params.KEYB || '', trCont });
    if (calls.length === 1) return { rows: [{ symb: 'A' }], nextKey: 'K1' };
    if (calls.length === 2) return { rows: [{ symb: 'B' }], nextKey: 'K2' };
    return { rows: [{ symb: 'C' }], nextKey: null };
  };
  const rows = await fetchRankingPages(fetcher, { params: { EXCD: 'NAS', KEYB: '' } }, 2);
  assert.deepEqual(rows.map((r) => r.symb), ['A', 'B']);
  assert.equal(calls[0].trCont, '');
  assert.equal(calls[0].keyb, '');
  assert.equal(calls[1].trCont, 'N');
  assert.equal(calls[1].keyb, 'K1');
  assert.equal(calls.length, 2);

  // No nextKey on page 1: a single call, even with maxPages 2.
  const once = await fetchRankingPages(
    async () => ({ rows: [{ symb: 'Z' }], nextKey: null }),
    { params: {} },
    2,
  );
  assert.deepEqual(once.map((r) => r.symb), ['Z']);

  // Plain array fetcher (no pagination) still works.
  const plain = await fetchRankingPages(
    async () => [{ symb: 'P' }],
    { params: {} },
    2,
  );
  assert.deepEqual(plain.map((r) => r.symb), ['P']);
});

test('intersectCandidates: only symbols on both lists survive', () => {
  const rows = [
    { symb: 'ABCD', last: '5', rate: '12' },
    { symb: 'EFGH', last: '5', rate: '12' },
  ];
  assert.deepEqual(
    intersectCandidates(rows, ['ABCD', 'ZZZZ']).map((r) => r.symb),
    ['ABCD'],
  );
});

test('isUsSession: Friday 04:00 ET in, Thursday 22:00 ET out, Saturday out', () => {
  assert.equal(isUsSession(new Date('2026-11-27T09:00:00Z')), true); // 04:00 ET Fri
  assert.equal(isUsSession(new Date('2026-11-27T03:00:00Z')), false); // 22:00 ET Thu
  assert.equal(isUsSession(new Date('2026-11-28T14:30:00Z')), false); // Saturday
});

const fakeKis = {
  hasKeys: () => true,
  getAccessToken: async () => 'test-token',
  appKey: 'k',
  appSecret: 's',
};

function stubFetchRanking({ trId }) {
  if (trId === TR_UPDOWN) {
    return Promise.resolve({
      rows: [
        { symb: 'ABCD', name: 'Alpha', last: '5.00', rate: '12.5', tvol: '100000' },
        { symb: 'EFGH', name: 'Beta', last: '10.50', rate: '20', tvol: '100000' },
        { symb: 'IJKL', name: 'Gamma', last: '9.00', rate: '7.9', tvol: '100000' },
      ],
      nextKey: null,
    });
  }
  if (trId === TR_VOLUME_SURGE) {
    return Promise.resolve({
      rows: [{ symb: 'ABCD' }, { symb: 'EFGH' }, { symb: 'IJKL' }, { symb: 'MNOP' }],
      nextKey: null,
    });
  }
  throw new Error(`unexpected trId ${trId}`);
}

test('pollOnce: one hit (ABCD), price/rate filters and surge intersection apply, no repeat alert same day', async () => {
  const seen = [];
  const s = new Screener({
    kis: fakeKis,
    logger: { log: () => {} },
    fetchRanking: stubFetchRanking,
    onHit: (hit) => seen.push(hit.symb),
    now: () => new Date('2026-11-27T14:30:00Z'), // 09:30 ET Fri, regular open
  });
  const first = await s.pollOnce();
  assert.equal(first.skipped, false);
  assert.deepEqual(first.newHits.map((h) => h.symb), ['ABCD']);
  assert.equal(first.newHits[0].price, 5);
  assert.equal(first.newHits[0].rate, 12.5);
  assert.deepEqual(seen, ['ABCD']);
  const second = await s.pollOnce();
  assert.deepEqual(second.newHits, []);
  assert.equal(s.snapshot().hits.length, 1);
  assert.equal(s.snapshot().polls, 2);
});

test('pollOnce: junk rows and thin rows are dropped and counted, VOL_RANG=2 is requested', async () => {
  const seenParams = [];
  const fetcher = ({ trId, params }) => {
    seenParams.push({ trId, volRang: params.VOL_RANG });
    if (trId === TR_UPDOWN) {
      return Promise.resolve({
        rows: [
          { symb: 'GOOD', name: 'Good Co', last: '5.00', rate: '12.0', tvol: '20000' },
          { symb: 'WRNT', name: '썸씽 콜 워런트(2027-01-01)', last: '1.00', rate: '30.0', tvol: '50000' },
          { symb: 'LEV2', name: '레버리지셰어즈 썸씽 2X', last: '2.00', rate: '15.0', tvol: '50000' },
          { symb: 'THIN', name: 'Thin Co', last: '0.55', rate: '9.88', tvol: '108' },
        ],
        nextKey: null,
      });
    }
    return Promise.resolve({
      rows: [{ symb: 'GOOD' }, { symb: 'WRNT' }, { symb: 'LEV2' }, { symb: 'THIN' }],
      nextKey: null,
    });
  };
  const hits = [];
  const s = new Screener({
    kis: fakeKis,
    logger: { log: () => {} },
    fetchRanking: fetcher,
    onHit: (hit) => hits.push(hit.symb),
    now: () => new Date('2026-11-27T14:30:00Z'),
  });
  const res = await s.pollOnce();
  assert.deepEqual(res.newHits.map((h) => h.symb), ['GOOD']);
  assert.deepEqual(hits, ['GOOD']);
  // The fetcher returns the same rows for all 3 exchanges, so the junk
  // and thin rows are counted once per exchange (2 x 3, 1 x 3).
  assert.equal(s.snapshot().junkFiltered, 6);
  assert.equal(s.snapshot().valueFiltered, 3);
  assert.ok(seenParams.every((p) => p.volRang === '2'));
  assert.equal(seenParams.filter((p) => p.trId === TR_UPDOWN).length, 3);
});

test('pollOnce: outside the US session it skips without calling the API', async () => {
  let calls = 0;
  const s = new Screener({
    kis: fakeKis,
    logger: { log: () => {} },
    fetchRanking: (...args) => {
      calls += 1;
      return stubFetchRanking(...args);
    },
    now: () => new Date('2026-11-27T03:00:00Z'), // 22:00 ET Thu
  });
  const res = await s.pollOnce();
  assert.equal(res.skipped, true);
  assert.equal(calls, 0);
});
