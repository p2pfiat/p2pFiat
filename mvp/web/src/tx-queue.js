// Keeping wallet transactions from running into each other.
//
// Every lock, roll, close and send spends this wallet's coins. Two of them at once can pick the
// same coin: Arkade then rejects the second, which leaves a confusing half-made position. Two
// layers prevent that:
//  - createTxQueue(): the app runs its coin-spending operations (manual and automatic) one at a
//    time, and the UI can show which one is running;
//  - createCoinReservations(): a coin picked for a transaction is reserved until that transaction
//    is done or failed, so no other transaction picks it (also for P2P maker requests, which
//    arrive from other people and do not go through the app's queue).
// Pure and DOM-free so it can be unit-tested in Node.

import { byLifeThenValue, isLiveCoin } from "./vtxo-refresh.js";

/** Run async jobs strictly one after another; `current()` names the running job. */
export function createTxQueue() {
  let chain = Promise.resolve();
  let running = null;
  let waiting = 0;
  const listeners = new Set();
  const notify = () => {
    for (const cb of listeners) {
      try {
        cb({ running, waiting });
      } catch {}
    }
  };
  return {
    /** Queue `fn` under `label`; resolves or rejects with fn's result. */
    run(label, fn) {
      waiting++;
      notify();
      const job = chain.then(async () => {
        waiting--;
        running = label;
        notify();
        try {
          return await fn();
        } finally {
          running = null;
          notify();
        }
      });
      chain = job.catch(() => {});
      return job;
    },
    current: () => running,
    busy: () => running !== null || waiting > 0,
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

export const COIN_RESERVATION_TTL_MS = 10 * 60_000;

const coinKey = (c) => `${String(c.txid).toLowerCase()}:${Number(c.vout)}`;

/**
 * Coins set aside for a transaction in progress. A reservation ends with release(), or by
 * itself after `ttlMs` so a crashed flow cannot hold a coin forever.
 */
export function createCoinReservations({ ttlMs = COIN_RESERVATION_TTL_MS } = {}) {
  const held = new Map();
  const lastHeld = new Map(); // coin -> when it was last set aside
  const hold = (key, now) => {
    held.set(key, now + ttlMs);
    lastHeld.set(key, now);
  };
  const live = (key, now) => {
    const until = held.get(key);
    if (until === undefined) return false;
    if (until <= now) {
      held.delete(key);
      return false;
    }
    return true;
  };
  return {
    isReserved: (coin, now = Date.now()) => live(coinKey(coin), now),
    /** Was `coin` set aside after `since`? It may then be spent, also when it is released again. */
    heldSince: (coin, since) => (lastHeld.get(coinKey(coin)) ?? -Infinity) > since,
    reserve(coin, now = Date.now()) {
      hold(coinKey(coin), now);
      return coinKey(coin);
    },
    release(coinOrKey) {
      held.delete(typeof coinOrKey === "string" ? coinOrKey : coinKey(coinOrKey));
    },
    /**
     * The unreserved coin of at least `minValue` that lives longest (then the largest), reserved
     * for the caller; null when
     * there is none. Pick and reserve happen together, so two callers never get the same coin.
     */
    pick(coins, minValue, now = Date.now()) {
      const coin = (coins || [])
        .filter((c) => isLiveCoin(c, now / 1000) && Number(c.value) >= Number(minValue) && !live(coinKey(c), now))
        .sort(byLifeThenValue(now / 1000))[0];
      if (!coin) return null;
      hold(coinKey(coin), now);
      return coin;
    },
    size: () => held.size,
  };
}
