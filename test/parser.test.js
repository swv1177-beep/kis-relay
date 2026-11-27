'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { splitFrame, extractTrKey, trKeyToSymbol } = require('../lib/parser');

// Real H0UNASP0 frames captured from a live kisWsPoll probe on 2026-11-27
// 08:52 KST (Samsung 005930, unified book, pre-market/auction window).
// Quantities change frame to frame: field[33] 1380 -> 2932, field[44]
// 2082 -> 3761.
const FRAME_1 =
  '0|H0UNASP0|001|005930^085154^B^166200^168000^168900^0^0^0^0^0^0^0^166000^165900^165800^0^0^0^0^0^0^0^151^133^4^0^0^0^0^0^0^0^1380^220^482^0^0^0^0^0^0^0^288^2082^0^12^166000^131560^131560^-5300^5^-3.09^884583^0^0^0^0^0^0^0^0^0^0^0^1';
const FRAME_2 =
  '0|H0UNASP0|001|005930^085200^B^166200^168000^168900^0^0^0^0^0^0^0^166000^165900^165800^0^0^0^0^0^0^0^173^133^4^0^0^0^0^0^0^0^2932^311^518^0^0^0^0^0^0^0^310^3761^0^12^166000^131343^131343^-5300^5^-3.09^884583^0^12^0^0^0^0^0^0^0^0^0^1';

test('splitFrame: real H0UNASP0 frame -> 1 record of 66 fields', () => {
  const out = splitFrame(FRAME_1);
  assert.equal(out.kind, 'data');
  assert.equal(out.trId, 'H0UNASP0');
  assert.equal(out.records.length, 1);
  assert.equal(out.records[0].length, 66);
  assert.equal(out.records[0][0], '005930');
});

test('splitFrame: quantities change between consecutive real frames', () => {
  const a = splitFrame(FRAME_1).records[0];
  const b = splitFrame(FRAME_2).records[0];
  assert.equal(a.length, 66);
  assert.equal(b.length, 66);
  assert.notEqual(a[33], b[33]); // 1380 -> 2932
  assert.notEqual(a[44], b[44]); // 2082 -> 3761
});

test('splitFrame: multi-record frame splits by per-TR field count', () => {
  const rec = Array(47).fill('7').join('^');
  const frame = `0|H0STCNT0|002|${rec}^${rec}`;
  const out = splitFrame(frame);
  assert.equal(out.kind, 'data');
  assert.equal(out.trId, 'H0STCNT0');
  assert.equal(out.records.length, 2);
  assert.equal(out.records[0].length, 47);
  assert.equal(out.records[1].length, 47);
});

test('splitFrame: JSON subscribe-success frame', () => {
  const raw =
    '{"header":{"tr_id":"H0STCNT0","tr_key":"005930","encrypt":"N"},' +
    '"body":{"rt_cd":"0","msg_cd":"OPSP0000","msg1":"SUBSCRIBE SUCCESS","output":{"iv":"x","key":"y"}}}';
  const out = splitFrame(raw);
  assert.equal(out.kind, 'json');
  assert.equal(out.data.body.msg_cd, 'OPSP0000');
});

test('splitFrame: PINGPONG heartbeat', () => {
  const out = splitFrame('PINGPONG');
  assert.equal(out.kind, 'pingpong');
});

test('extractTrKey / trKeyToSymbol', () => {
  assert.equal(extractTrKey(FRAME_1), '005930');
  assert.equal(trKeyToSymbol('005930'), '005930');
  assert.equal(trKeyToSymbol('DNASAAPL'), 'AAPL');
  assert.equal(trKeyToSymbol('DNASTSLA'), 'TSLA');
});
