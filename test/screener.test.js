'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Screener,
  isUsSession,
  passesFilter,
  intersectCandidates,
  TR_UPDOWN,
  TR_VOLUME_SURGE,
} = require('../lib/screener');

test('passesFilter: price $10 and +8% are the inclusive boundaries', () => {
  assert.equal(passesFilter({ symb: 'A', last: '10.00', rate: '8.0' }), true);
  assert.equal(passesFilter({ symb: 'A', last: '10.01', rate: '8.0' }), false);
  assert.equal(passesFilter({ symb: 'A', last: '9.99', rate: '7.99' }), false);
  assert.equal(passesFilter({ symb: 'A', last: '', rate: '12' }), false);
  assert.equal(passesFilter({ last: '5', rate: '12' }), false);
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
    return Promise.resolve([
      { symb: 'ABCD', name: 'Alpha', last: '5.00', rate: '12.5', tvol: '100000' },
      { symb: 'EFGH', name: 'Beta', last: '10.50', rate: '20', tvol: '100000' },
      { symb: 'IJKL', name: 'Gamma', last: '9.00', rate: '7.9', tvol: '100000' },
    ]);
  }
  if (trId === TR_VOLUME_SURGE) {
    return Promise.resolve([{ symb: 'ABCD' }, { symb: 'EFGH' }, { symb: 'IJKL' }, { symb: 'MNOP' }]);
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
