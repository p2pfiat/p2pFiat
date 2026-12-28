// Coins this wallet signed away for an open that may never happen. The LP gets every signature of
// the user before anything reaches Arkade, so it can keep them and submit later, at the old price.
// Such a signature is worthless once its coin is spent, so the wallet then moves the coin to itself
// (see voidSignedCoins in wallet.js). Pure apart from the storage, so it can be tested in Node.

export const LS_SIGNED_COINS = "p2pfiat_signed_coins_v1";
/** This long the LP may still finish an open that it did not refuse; an honest LP gives up after 120 s. */
export const SIGNED_COIN_WAIT_SECS = 600;

const keyOf = (c) => `${String(c.txid).toLowerCase()}:${Number(c.vout)}`;

export function loadSignedCoins(storage = globalThis.localStorage) {
  try {
    const list = JSON.parse(storage.getItem(LS_SIGNED_COINS) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function save(list, storage) {
  try {
    storage.setItem(LS_SIGNED_COINS, JSON.stringify(list));
  } catch {}
}

/**
 * `at`: when the signature went out (unix seconds). `owner` and `ark`: the account and the Arkade
 * server the coin belongs to, the only ones that can move it. The latest signature of a coin counts.
 */
export function rememberSignedCoin({ txid, vout, positionId, at, owner, ark }, storage = globalThis.localStorage) {
  const coin = { txid: String(txid).toLowerCase(), vout: Number(vout), positionId, at: Number(at) || 0, owner, ark };
  save([...loadSignedCoins(storage).filter((c) => keyOf(c) !== keyOf(coin)), coin], storage);
}

export function forgetSignedCoin(coin, storage = globalThis.localStorage) {
  save(loadSignedCoins(storage).filter((c) => keyOf(c) !== keyOf(coin)), storage);
}

/**
 * True when the open of `entry` is not going to happen any more, so its coin should be moved:
 * the LP refused it, the app gave it up, or it has waited long enough. `position` is the wallet's
 * record of that open, if it still has one.
 */
export function signedCoinDue(entry, position, nowSecs) {
  if (position?.status === "pending" && !position.openRefused) {
    return nowSecs - Number(entry.at || 0) >= SIGNED_COIN_WAIT_SECS;
  }
  return true;
}
