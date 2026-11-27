'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SubscriptionManager } = require('../lib/subs');

const KR_SET = { cnt: 'H0STCNT0', asp: 'H0STASP0' };
const trSetOf = () => KR_SET;
const stocks = [
  { code: '005930', market: 'KR', trKey: '005930' },
  { code: '000660', market: 'KR', trKey: '000660' },
  { code: '035420', market: 'KR', trKey: '035420' },
];

test('desiredList: viewed pair first, then next trade, within limit 3', () => {
  const list = SubscriptionManager.desiredList(stocks, '005930', trSetOf, 3);
  assert.deepEqual(list, [
    { trId: 'H0STCNT0', trKey: '005930' },
    { trId: 'H0STASP0', trKey: '005930' },
    { trId: 'H0STCNT0', trKey: '000660' },
  ]);
});

test('desiredList: single stock gets trade+book only', () => {
  const list = SubscriptionManager.desiredList(stocks.slice(0, 1), '005930', trSetOf, 3);
  assert.deepEqual(list, [
    { trId: 'H0STCNT0', trKey: '005930' },
    { trId: 'H0STASP0', trKey: '005930' },
  ]);
});

test('diff: subscribes new, unsubscribes dropped, keeps common', () => {
  const m = new SubscriptionManager({ maxSubs: 3 });
  m.markPending('H0STCNT0', '005930');
  m.applyResult({
    header: { tr_id: 'H0STCNT0', tr_key: '005930' },
    body: { rt_cd: '0', msg_cd: 'OPSP0000', msg1: 'SUBSCRIBE SUCCESS' },
  });
  m.markPending('H0STASP0', '005930');
  m.applyResult({
    header: { tr_id: 'H0STASP0', tr_key: '005930' },
    body: { rt_cd: '0', msg_cd: 'OPSP0000', msg1: 'SUBSCRIBE SUCCESS' },
  });
  const desired = [
    { trId: 'H0STASP0', trKey: '005930' },
    { trId: 'H0STCNT0', trKey: '000660' },
  ];
  const { toSubscribe, toUnsubscribe } = m.diff(desired);
  assert.deepEqual(toSubscribe, [{ trId: 'H0STCNT0', trKey: '000660' }]);
  assert.deepEqual(toUnsubscribe, [{ trId: 'H0STCNT0', trKey: '005930' }]);
});

test('applyResult: OPSP0008 rejection is recorded and not re-sent by diff', () => {
  const m = new SubscriptionManager({ maxSubs: 3 });
  m.markPending('H0STCNT0', '035420');
  const res = m.applyResult({
    header: { tr_id: 'H0STCNT0', tr_key: '035420' },
    body: { rt_cd: '1', msg_cd: 'OPSP0008', msg1: 'MAX SUBSCRIBE OVER' },
  });
  assert.equal(res.accepted, false);
  assert.equal(res.msgCd, 'OPSP0008');
  const { toSubscribe } = m.diff([{ trId: 'H0STCNT0', trKey: '035420' }]);
  assert.deepEqual(toSubscribe, [], 'rejected subs must not be re-sent');
  const snap = m.snapshot();
  assert.equal(snap.rejected.length, 1);
  assert.equal(snap.rejected[0].trKey, '035420');
  m.resetRejected();
  const again = m.diff([{ trId: 'H0STCNT0', trKey: '035420' }]);
  assert.deepEqual(again.toSubscribe, [{ trId: 'H0STCNT0', trKey: '035420' }]);
});
