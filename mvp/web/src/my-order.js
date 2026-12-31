// The order that this user has out, kept in this browser. The app answers for it as long as it is
// open: after a reload it goes on with the order, and of two open copies of the app only one fills it.

import { scopedStorageKey } from "./ark-config.js";

const KEY = "p2pfiat_my_p2p_order";
/** Per Arkade server, as the positions are: the record of a try to fill it is with those. */
const keyOf = (arkUrl) => scopedStorageKey(KEY, arkUrl);
const fillsKeyOf = (arkUrl) => scopedStorageKey(`${KEY}_fills`, arkUrl);
/** As an LP does: the relays show it for 5 minutes, so an app that was closed leaves no dead order. */
export const ORDER_SHOWN_SECS = 5 * 60;
/** And the app sends it again, with the price of that moment, every 2 minutes. */
export const ORDER_REFRESH_SECS = 2 * 60;
/** How long after a try to fill it without any trace the order is free again. */
const FILL_TRACE_SECS = 120;

const read = (arkUrl) => {
  try {
    return JSON.parse(localStorage.getItem(keyOf(arkUrl)) || "null");
  } catch {
    return null;
  }
};

/** Keeps the order; false when the browser does not let us. `owner`: the Nostr key that posted it. */
export function saveMyOrder({ onOrderFilled, fills, ...order }, owner, arkUrl) {
  try {
    localStorage.setItem(keyOf(arkUrl), JSON.stringify({ ...order, owner }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Every try to fill the order with this `id`: [{ positionId, at, notional, done }]. Apart from the order:
 * only the copy of the app that fills it writes this (see fillAlone), while all copies write the order.
 */
export function loadFills(id, arkUrl) {
  try {
    const kept = JSON.parse(localStorage.getItem(fillsKeyOf(arkUrl)) || "null");
    return kept?.id === id ? kept.fills : [];
  } catch {
    return [];
  }
}

export function saveFills(id, fills, arkUrl) {
  try {
    localStorage.setItem(fillsKeyOf(arkUrl), JSON.stringify({ id, fills }));
    return true;
  } catch {
    return false;
  }
}

/** The kept order of `owner`, or null. */
export function loadMyOrder(owner, arkUrl) {
  const order = read(arkUrl);
  return order && order.owner === owner && order.id ? order : null;
}

export function clearMyOrder(id, arkUrl) {
  if (read(arkUrl)?.id !== id) return;
  localStorage.removeItem(keyOf(arkUrl));
  localStorage.removeItem(fillsKeyOf(arkUrl));
}

/**
 * With the positions of this browser (another wallet, a restore, a log out) the orders go too: without
 * those records nobody can tell whether an order was already filled.
 */
export function clearAllMyOrders() {
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
  for (const k of keys) if (k?.startsWith(KEY)) localStorage.removeItem(k);
}

/** What a second taker, or a second copy of the app, hears. */
export const BEING_FILLED = "This order is being filled right now";

/**
 * Runs `fill` while no other copy of the app in this browser fills the order with this `id`. Held until
 * `fill` is done, so a copy that has not seen the other's note yet is stopped as well.
 */
export function fillAlone(id, fill) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return fill();
  return locks.request(`${KEY}:${id}`, { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error(BEING_FILLED);
    return fill();
  });
}

/**
 * What became of a try to fill the order: "free" (it failed), "busy" (not known yet), or "filled".
 * `filling`: { positionId, at }, noted right before the open was sent. `positions`: this wallet's records.
 * Once Arkade has the open (`awaitingFinalize`) the order is used up, also when it still has to be finished.
 */
export function fillState(filling, positions, nowSecs) {
  if (!filling) return "free";
  const p = positions[filling.positionId];
  if (!p) return nowSecs - filling.at > FILL_TRACE_SECS ? "free" : "busy";
  if (p.status !== "pending" || p.awaitingFinalize) return "filled";
  return p.openRefused ? "free" : "busy";
}
