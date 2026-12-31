// The order that this user has out, kept in this browser. The app answers for it as long as it is
// open: after a reload it goes on with the order, and of two open copies of the app only one fills it.

const KEY = "p2pfiat_my_p2p_order";
/** As an LP does: the relays show it for 5 minutes, so an app that was closed leaves no dead order. */
export const ORDER_SHOWN_SECS = 5 * 60;
/** And the app sends it again, with the price of that moment, every 2 minutes. */
export const ORDER_REFRESH_SECS = 2 * 60;
/** How long after a try to fill it without any trace the order is free again. */
const FILL_TRACE_SECS = 120;

const read = () => {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "null");
  } catch {
    return null;
  }
};

/** Keeps the order; false when the browser does not let us. `owner`: the Nostr key that posted it. */
export function saveMyOrder({ onOrderFilled, ...order }, owner) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...order, owner }));
    return true;
  } catch {
    return false;
  }
}

/** The kept order of `owner`, or null. */
export function loadMyOrder(owner) {
  const order = read();
  return order && order.owner === owner && order.id ? order : null;
}

export function clearMyOrder(id) {
  if (read()?.id === id) localStorage.removeItem(KEY);
}

/**
 * What became of a try to fill the order: "free" (it can be taken), "busy" (not known yet), or "filled".
 * `filling`: { positionId, at }, noted right before the open was sent. `positions`: this wallet's records.
 */
export function fillState(filling, positions, nowSecs) {
  if (!filling) return "free";
  const p = positions[filling.positionId];
  if (!p) return nowSecs - filling.at > FILL_TRACE_SECS ? "free" : "busy";
  if (p.status !== "pending") return "filled";
  return p.openRefused ? "free" : "busy";
}
