'use strict';

/**
 * Subscription manager: desired-set computation, diffing, and
 * accept/reject bookkeeping for the KIS 3-subscription budget.
 *
 * Measured limit for this app key (2026-11-26): 3 subscriptions are
 * accepted; the 4th is rejected with OPSP0008 MAX SUBSCRIBE OVER.
 * Allocation priority: the currently viewed stock's trade+book pair
 * first, then the next stock's trade. A rejected subscription is not
 * re-sent until the desired set changes or a reconnect happens.
 */

const DEFAULT_MAX_SUBS = 3;

class SubscriptionManager {
  constructor({ maxSubs = DEFAULT_MAX_SUBS, logger = console } = {}) {
    this.maxSubs = maxSubs;
    this.logger = logger;
    // key `${trId}:${trKey}` -> { trId, trKey, status }
    // status: 'pending' | 'accepted' | 'rejected'
    this.current = new Map();
  }

  /**
   * Build the ordered desired subscription list from the client's stocks.
   * stocks: [{ code, market, exchange? }], viewed: code string.
   * trSet: { cnt, asp } TR pair for the stock's market/session (or null
   * when that market is closed -> the stock contributes nothing).
   * Returns [{ trId, trKey }] in priority order, at most maxSubs entries.
   */
  static desiredList(stocks, viewed, trSetOf, maxSubs = DEFAULT_MAX_SUBS) {
    const ordered = [];
    const push = (item) => {
      if (ordered.length >= maxSubs) return;
      const key = `${item.trId}:${item.trKey}`;
      if (!ordered.some((o) => `${o.trId}:${o.trKey}` === key)) {
        ordered.push(item);
      }
    };

    const byCode = new Map(stocks.map((s) => [s.code, s]));
    const viewedStock = viewed ? byCode.get(viewed) : null;

    // 1) Viewed stock: trade + book pair first.
    if (viewedStock) {
      const trSet = trSetOf(viewedStock);
      if (trSet) {
        push({ trId: trSet.cnt, trKey: viewedStock.trKey });
        push({ trId: trSet.asp, trKey: viewedStock.trKey });
      }
    }
    // 2) Remaining stocks (in client order): trade only, until budget ends.
    for (const stock of stocks) {
      if (viewedStock && stock.code === viewedStock.code) continue;
      const trSet = trSetOf(stock);
      if (!trSet) continue;
      push({ trId: trSet.cnt, trKey: stock.trKey });
      // 3) If budget is left after all trades, add books for the rest.
      // (With the measured limit of 3 this branch never fires for the
      // viewed pair + one trade, but it keeps the rule general.)
    }
    for (const stock of stocks) {
      if (viewedStock && stock.code === viewedStock.code) continue;
      const trSet = trSetOf(stock);
      if (!trSet) continue;
      push({ trId: trSet.asp, trKey: stock.trKey });
    }
    return ordered;
  }

  /**
   * Diff desired vs current accepted/pending subscriptions.
   * Returns { toSubscribe: [{trId,trKey}], toUnsubscribe: [{trId,trKey}] }.
   * Rejected subscriptions are NOT re-sent by diffing alone; they are
   * only retried when resetRejected() is called (session change /
   * reconnect / new client message).
   */
  diff(desired) {
    const desiredKeys = new Set(desired.map((d) => `${d.trId}:${d.trKey}`));
    const toSubscribe = [];
    const toUnsubscribe = [];

    for (const d of desired) {
      const key = `${d.trId}:${d.trKey}`;
      const cur = this.current.get(key);
      if (!cur || cur.status === 'rejected') {
        if (!cur) toSubscribe.push(d);
        // rejected: skip until resetRejected()
      }
    }
    for (const [key, cur] of this.current) {
      if (!desiredKeys.has(key) && cur.status !== 'rejected') {
        toUnsubscribe.push({ trId: cur.trId, trKey: cur.trKey });
      }
    }
    return { toSubscribe, toUnsubscribe };
  }

  markPending(trId, trKey) {
    this.current.set(`${trId}:${trKey}`, { trId, trKey, status: 'pending' });
  }

  markUnsubscribed(trId, trKey) {
    this.current.delete(`${trId}:${trKey}`);
  }

  /**
   * Apply a JSON subscribe-result frame from KIS.
   * Returns { trId, trKey, accepted, msgCd, msg } or null when the frame
   * is not a subscribe result.
   */
  applyResult(json) {
    const header = json && json.header;
    const body = json && json.body;
    if (!header || !body || !header.tr_id) return null;
    const trId = header.tr_id;
    const trKey = header.tr_key;
    const msgCd = body.msg_cd || '';
    const msg = body.msg1 || '';
    const accepted = body.rt_cd === '0' && msgCd === 'OPSP0000';
    const key = `${trId}:${trKey}`;
    if (accepted) {
      this.current.set(key, { trId, trKey, status: 'accepted' });
    } else {
      // OPSP0008 (over limit), OPSP0011 (invalid approval), OPSP8996
      // (already in use) and friends: record the rejection so we do not
      // spin re-subscribing the same item.
      this.current.set(key, { trId, trKey, status: 'rejected', reason: `${msgCd} ${msg}`.trim() });
    }
    return { trId, trKey, accepted, msgCd, msg };
  }

  /** Clear rejected marks so the next diff may retry them. */
  resetRejected() {
    for (const [key, cur] of this.current) {
      if (cur.status === 'rejected') this.current.delete(key);
    }
  }

  /** Clear all state (reconnect: the server-side subscriptions are gone). */
  resetAll() {
    this.current.clear();
  }

  /** Serializable snapshot for /health and client status messages. */
  snapshot() {
    const subs = [];
    const rejected = [];
    for (const cur of this.current.values()) {
      if (cur.status === 'accepted') subs.push({ trId: cur.trId, trKey: cur.trKey, accepted: true });
      else if (cur.status === 'rejected') rejected.push({ trId: cur.trId, trKey: cur.trKey, reason: cur.reason || '' });
      else subs.push({ trId: cur.trId, trKey: cur.trKey, accepted: false });
    }
    return { subs, rejected };
  }
}

module.exports = { SubscriptionManager, DEFAULT_MAX_SUBS };
