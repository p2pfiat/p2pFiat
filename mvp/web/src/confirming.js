// A signed open or close that Arkade is still confirming. The server needs about 15 to 25 seconds
// (measured December 2026), so the app shows this state right after signing instead of waiting.
// Pure and DOM-free so it can be unit-tested in Node.

/** Shown while a signed step still needs this app. */
export const KEEP_OPEN_TEXT = "Keep the app open.";
/** Shown once the LP has written down what it needs to finish the transaction on its own. */
export const SAFE_TO_CLOSE_TEXT =
  "You can close the app now: the LP has your signature. The app checks on Arkade that it went through when you next open it.";
/** Added to it for a new contract, when a watchtower is set: only the app tells it. */
export const WATCHTOWER_LATER_TEXT = "If you do, your watchtower hears of the new contract when you next open the app.";

/** Instead of SAFE_TO_CLOSE_TEXT while another transaction waits its turn: closing would drop it. */
export const SAFE_BUT_WAITING_TEXT =
  "The LP has your signature for this one. Keep the app open: another transaction is still waiting.";

/** A step as it is shown with `waiting` other transactions queued behind the running one. */
export function stepShown(text, waiting) {
  return waiting > 0 ? String(text).replace(SAFE_TO_CLOSE_TEXT, SAFE_BUT_WAITING_TEXT) : text;
}

/** Longer than this is not normal any more: the app then shows its usual warnings again. */
export const CONFIRM_SECS = 60;

/**
 * "close" or "roll" when the LP did not finish that step and the coin is still locked by it, else
 * null. The user may then leave through the Nostracles, which starts with an exit to Bitcoin.
 */
export function stuckStep(p, nowSecs) {
  const fl = p?.checkpointInFlight;
  if (p?.status !== "open" || p.onchain || !fl?.arkTxid) return null;
  // `failed`: it did not merely take long, so it is shown at once
  return fl.failed || nowSecs - Number(fl.startedAt || 0) >= CONFIRM_SECS ? fl.kind : null;
}

/**
 * "open" or "close" while position `p` is being confirmed, else null. An open counts from the
 * moment it was signed (`pendingSince`), a close from its first step (`checkpointInFlight`).
 * An open the LP refused (`openRefused`) is no longer being confirmed.
 */
export function confirmingKind(p, nowSecs) {
  const young = (since) => Number(since) > 0 && nowSecs - Number(since) < CONFIRM_SECS;
  // a strict open waits for a batch and says so itself
  if (p?.status === "pending") return p.openMode !== "strict" && !p.openRefused && young(p.pendingSince) ? "open" : null;
  if (p?.status === "open" && p.checkpointInFlight?.kind === "close" && !p.checkpointInFlight.failed) {
    return young(p.checkpointInFlight.startedAt) ? "close" : null;
  }
  return null;
}
