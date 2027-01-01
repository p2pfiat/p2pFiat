// What the operator's console needs for "Make Order": the market rate and the offers of others, as the
// web app reads them. The console itself has no way out to the internet; the LP asks for it.

import { loadMarketRates } from "../web/src/market-curve.js";
import { LocalOrderBook } from "../web/src/offerbook.js";

const KEEP_MS = 60_000;
/** What the form uses of an offer; the rest (signed event, routes, oracles) stays out. */
const FIELDS = ["offerKey", "orderId", "pubkey", "lpName", "makerType", "makerSide", "takerSide", "termSecs", "longLock", "fundingRateBpsPerDay", "spreadBps", "lockFeeBps", "spotPrice", "minNotionalUsd", "maxNotionalUsd", "exactNotional", "availableLiquiditySats", "canFill"];
const slim = (offer) => Object.fromEntries(FIELDS.filter((k) => offer[k] !== undefined).map((k) => [k, offer[k]]));

/** The live offers on `relays`, read once: as soon as every relay answered or failed, or after `timeoutMs`. */
export function readOffers(relays, { network, timeoutMs = 5_000, book = new LocalOrderBook() } = {}) {
  book.setNetwork(network);
  if (!relays.length) return Promise.resolve(book);
  return new Promise((resolve) => {
    let sub = null;
    const done = () => {
      clearTimeout(timer);
      sub?.close();
      resolve(book);
    };
    const timer = setTimeout(done, timeoutMs);
    sub = book.subscribeRelays(relays, {
      onStatus: (s) => {
        const states = Object.values(s);
        if (states.length >= relays.length && states.every((x) => ["live", "error", "closed"].includes(x))) queueMicrotask(done);
      },
    });
  });
}

/** `load(currency)`: { offers, rates }. Asked again within a minute it answers from memory. */
export function createOrderMarket({ relays, network, read = readOffers, loadRates = loadMarketRates, now = Date.now }) {
  const kept = new Map(); // what loadMarketRates keeps in a browser
  const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
  let book = null;
  let at = -Infinity;
  return async function load(currency) {
    const [fresh, rates] = await Promise.all([
      now() - at < KEEP_MS ? book : read([...relays()], { network }),
      loadRates({ storage, nowMs: now() }).catch(() => ({ today: null, weeks: [] })),
    ]);
    if (fresh !== book) [book, at] = [fresh, now()];
    return { offers: book.getOffers({ pair: `BTC-${currency}`, nowSecs: Math.floor(now() / 1000) }).map(slim), rates };
  };
}
