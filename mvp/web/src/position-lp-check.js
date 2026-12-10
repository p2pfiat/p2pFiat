/**
 * Whether "Close at Spot" may be offered for an open position: the LP (the DLC counterparty)
 * answered over NIP-17, and its price agrees with the wallet's own price. The wallet checks
 * again at the click; this only decides what the button shows.
 */

/** Own-price sources the LP does not control. */
export const INDEPENDENT_SPOT_SOURCES = ["own", "nostracle", "public"];

/** How long a successful check stays valid before it is repeated. */
export const LP_CHECK_TTL_MS = 30_000;

/**
 * `check`: `{ state: "checking" | "unreachable" | "answered", lpSpot, error }`.
 * `own`: the live-spot result `{ price, source, stale }`.
 * Returns `{ ok, text, title }`; `text` is shown next to the button when `ok` is false.
 */
export function closeAtSpotVerdict(check, own, { limitPct = 0.5, sym = "$" } = {}) {
  if (!check || check.state === "checking") {
    return { ok: false, text: "Connecting to the LP…", title: "Opening a NIP-17 connection to the LP" };
  }
  if (check.state === "unreachable") {
    return {
      ok: false,
      text: "Cannot reach the LP",
      title: `The LP did not answer over NIP-17${check.error ? ` (${check.error})` : ""}. Use ⚡ Emergency below if it stays offline.`,
    };
  }
  const lpSpot = Number(check.lpSpot || 0);
  if (!(lpSpot > 0)) {
    return { ok: false, text: "No price from the LP yet", title: "The LP answered without a price for this currency" };
  }
  const ownSpot = Number(own?.price || 0);
  const independent = ownSpot > 0 && INDEPENDENT_SPOT_SOURCES.includes(own?.source) && !own?.stale;
  if (!independent) {
    return { ok: false, text: "No own price yet", title: "The app has no recent price of its own to check the LP's price against" };
  }
  const diffPct = (Math.abs(lpSpot - ownSpot) / ownSpot) * 100;
  const fmt = (v) => `${sym}${Math.round(v).toLocaleString("en-US")}`;
  if (diffPct > limitPct) {
    return {
      ok: false,
      text: "No price agreement yet",
      title: `LP ${fmt(lpSpot)} vs own ${fmt(ownSpot)}: ${diffPct.toFixed(2)}% apart, more than ${limitPct}%. Checked again every 30 s.`,
    };
  }
  return {
    ok: true,
    text: "",
    title: `LP ${fmt(lpSpot)} and own ${fmt(ownSpot)} agree within ${limitPct}% (${diffPct.toFixed(2)}%)`,
  };
}
