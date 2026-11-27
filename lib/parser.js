'use strict';

/**
 * KIS real-time frame helpers.
 *
 * Frame shapes (KIS OpenAPI, real-time websocket):
 *  - JSON control frames: {"header":{"tr_id","tr_key","encrypt"},"body":{...}}
 *    e.g. SUBSCRIBE SUCCESS (msg_cd OPSP0000) or errors (OPSP0008/OPSP0011/...).
 *  - Data frames: `0|TR_ID|RECORD_COUNT|field^field^...`
 *    The 3rd field is the record count; fields are `^`-separated and each
 *    record has a fixed field count per TR. One message can carry several
 *    records; split them by the per-TR field count.
 *  - Encrypted frames start with `1|` (only for order-notice TRs, unused here).
 *  - Heartbeat: a text message starting with `PINGPONG` -> answer with a
 *    websocket pong carrying the same payload.
 */

// Response field counts per record, verified against the official KIS
// full-document Excel (331 APIs) and live probes (2026-11-27).
// H0NXCNT0 count is not in the verified set; unknown TRs are handled
// gracefully by splitRecords (whole body returned as one record).
const FIELD_COUNTS = Object.freeze({
  H0STCNT0: 47, // KR trade (KRX)
  H0STASP0: 63, // KR 10-level book (KRX)
  H0UNCNT0: 47, // unified trade (KRX+NXT)
  H0UNASP0: 66, // unified 10-level book (KRX+NXT)
  H0NXASP0: 62, // NXT 10-level book
  HDFSCNT0: 26, // overseas trade (RSYM first)
  HDFSASP0: 71, // overseas 10-level book (RSYM first)
});

/**
 * Split one raw KIS websocket message.
 * Returns:
 *  - { kind: 'json', data } for JSON control frames
 *  - { kind: 'data', trId, records: string[][] } for data frames
 *  - { kind: 'pingpong', payload } for heartbeat frames
 *  - { kind: 'encrypted', trId } for `1|` frames
 *  - { kind: 'unknown', raw } for anything else
 */
function splitFrame(raw) {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');

  if (text.startsWith('PINGPONG')) {
    return { kind: 'pingpong', payload: text };
  }
  if (text.startsWith('{')) {
    try {
      return { kind: 'json', data: JSON.parse(text) };
    } catch {
      return { kind: 'unknown', raw: text };
    }
  }
  if (text.startsWith('0|')) {
    const parts = text.split('|');
    const trId = parts[1] || '';
    const recordCount = parseInt(parts[2], 10) || 0;
    const body = parts.slice(3).join('|');
    const fields = body === '' ? [] : body.split('^');
    const ncols = FIELD_COUNTS[trId];
    if (!ncols) {
      // Unknown TR layout: return the whole body as a single record so
      // callers can still forward/inspect it.
      return { kind: 'data', trId, records: fields.length ? [fields] : [] };
    }
    const records = [];
    const usable = Math.min(recordCount, Math.floor(fields.length / ncols));
    for (let i = 0; i < usable; i += 1) {
      records.push(fields.slice(i * ncols, (i + 1) * ncols));
    }
    return { kind: 'data', trId, records, recordCount, fieldCount: ncols };
  }
  if (text.startsWith('1|')) {
    const parts = text.split('|');
    return { kind: 'encrypted', trId: parts[1] || '' };
  }
  return { kind: 'unknown', raw: text };
}

/**
 * Extract the stock key (tr_key) a data/control frame belongs to, for
 * per-client filtering. Returns the raw tr_key string, or null.
 *  - JSON frames: header.tr_key
 *  - Data frames: first field of the body (the subscribed tr_key)
 */
function extractTrKey(raw) {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text);
      return (data && data.header && data.header.tr_key) || null;
    } catch {
      return null;
    }
  }
  if (text.startsWith('0|')) {
    const body = text.split('|').slice(3).join('|');
    const first = body.split('^')[0];
    return first || null;
  }
  return null;
}

/**
 * Map a KIS tr_key back to a plain stock symbol for client filtering.
 *  - KR: tr_key is the 6-digit code itself (e.g. "005930").
 *  - US: tr_key is "D" + market(3) + symbol (e.g. "DNASAAPL" -> "AAPL").
 */
function trKeyToSymbol(trKey) {
  if (!trKey) return null;
  if (/^D[A-Z]{3}/.test(trKey)) return trKey.slice(4);
  return trKey;
}

module.exports = { FIELD_COUNTS, splitFrame, extractTrKey, trKeyToSymbol };
