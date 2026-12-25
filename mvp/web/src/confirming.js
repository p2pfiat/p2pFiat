// A signed open or close that Arkade is still confirming. The server needs about 15 to 25 seconds
// (measured December 2026), so the app shows this state right after signing instead of waiting.
// Pure and DOM-free so it can be unit-tested in Node.

/** Longer than this is not normal any more: the app then shows its usual warnings again. */
export const CONFIRM_SECS = 60;

/**
 * "open" or "close" while position `p` is being confirmed, else null. An open counts from the
 * moment it was signed (`pendingSince`), a close from its first step (`checkpointInFlight`).
 * An open the LP refused (`openRefused`) is no longer being confirmed.
 */
export function confirmingKind(p, nowSecs) {
  const young = (since) => Number(since) > 0 && nowSecs - Number(since) < CONFIRM_SECS;
  // a strict open waits for a batch and says so itself
  if (p?.status === "pending") return p.openMode !== "strict" && !p.openRefused && young(p.pendingSince) ? "open" : null;
  if (p?.status === "open" && p.checkpointInFlight?.kind === "close") {
    return young(p.checkpointInFlight.startedAt) ? "close" : null;
  }
  return null;
}
