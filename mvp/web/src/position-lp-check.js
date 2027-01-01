/**
 * Whether "Close at Spot" may be offered for an open position: the LP (the DLC counterparty)
 * answered over NIP-17, and its price agrees with the wallet's own price. The wallet checks
 * again at the click; this only decides what the button shows.
 */

import { plainError } from "./close-recovery.js";

/** Own-price sources the LP does not control. */
export const INDEPENDENT_SPOT_SOURCES = ["own", "nostracle", "public"];

/** How long a successful check stays valid before it is repeated. */
export const LP_CHECK_TTL_MS = 30_000;

/** How soon a failed check (no answer, no LP price, no agreement) is repeated. */
export const LP_RETRY_MS = 10_000;

/** After this long of failing on the LP's side, the Nostracle exit is offered next to the button. */
export const LP_GIVE_UP_MS = 60_000;

/**
 * The oldest LP price a close may use: the LP prices a close with its last good price up to
 * 2 min old (`CLOSE_SPOT_MAX_AGE_MS` in lp.mjs). An older one would be refused at the click.
 */
export const LP_SPOT_MAX_AGE_MS = 120_000;

/**
 * The LP's price for `currency` from its `/health`, and how old it is (`null` when an older LP
 * does not say).
 */
export function lpSpotFromHealth(health, currency = "USD") {
  const cur = String(currency || "USD").toUpperCase();
  const v = Number(health?.spots?.[cur] ?? (cur === "EUR" ? health?.spotEur : cur === "USD" ? health?.spotUsd : 0));
  const lpSpot = Number.isFinite(v) && v > 0 ? v : 0;
  const age = Number(health?.spotAgesMs?.[cur]);
  return { lpSpot, lpSpotAgeMs: lpSpot > 0 && Number.isFinite(age) && age >= 0 ? age : null };
}

/** Reasons that lie with the LP: these count towards offering the Nostracle exit. */
export const LP_SIDE_KINDS = ["unreachable", "nolpprice", "mismatch"];

/**
 * The time the LP side started failing, after a new verdict: cleared when Close at Spot is
 * possible, kept while the app itself has no price, started on the first LP-side failure.
 */
export function nextFailingSince(prevFailingSince, verdict, nowMs = Date.now()) {
  if (verdict.ok) return null;
  if (!LP_SIDE_KINDS.includes(verdict.kind)) return prevFailingSince || null;
  return prevFailingSince || nowMs;
}

/**
 * `check`: `{ state: "checking" | "unreachable" | "answered", lpSpot, lpSpotAgeMs, error }`.
 * `own`: the live-spot result `{ price, source, stale }`.
 * `opts.p2p`: a position with another user. Their app names no price beforehand: it takes its own when
 * the close is asked, and the wallet checks that one. So its answer and an own price are enough.
 * Returns `{ ok, text, title }`; `text` is shown next to the button when `ok` is false.
 */
export function closeAtSpotVerdict(check, own, opts = {}) {
  const v = baseVerdict(check, own, opts);
  const nowMs = opts.nowMs ?? Date.now();
  const failingMs = check?.failingSince ? nowMs - check.failingSince : 0;
  v.offerNostracles = !v.ok && LP_SIDE_KINDS.includes(v.kind) && failingMs >= LP_GIVE_UP_MS;
  if (v.offerNostracles) {
    const mins = Math.max(1, Math.floor(failingMs / 60_000));
    v.text = `${v.kind === "mismatch" ? "No price agreement" : v.kind === "unreachable" ? "LP unreachable" : "No price from the LP"} for ${mins} min`;
  }
  return v;
}

function baseVerdict(check, own, { limitPct = 0.5, sym = "$", p2p = false } = {}) {
  if (!check || check.state === "checking") {
    return { ok: false, kind: "connecting", text: "Connecting to the LP…", title: "Opening a NIP-17 connection to the LP" };
  }
  if (check.state === "unreachable") {
    return {
      ok: false,
      kind: "unreachable",
      text: "Cannot reach the LP",
      title: `The LP did not answer over NIP-17${check.error ? ` (${plainError(check.error)})` : ""}. Use ⚡ Emergency below if it stays offline.`,
    };
  }
  const ownSpot = Number(own?.price || 0);
  const independent = ownSpot > 0 && INDEPENDENT_SPOT_SOURCES.includes(own?.source) && !own?.stale;
  const noOwnPrice = { ok: false, kind: "noown", text: "No own price yet", title: "The app has no recent price of its own to check the other price against" };
  if (p2p) return independent ? { ok: true, kind: "ok", text: "", title: "The other user's app answers" } : noOwnPrice;
  const lpSpot = Number(check.lpSpot || 0);
  if (!(lpSpot > 0)) {
    return { ok: false, kind: "nolpprice", text: "No price from the LP yet", title: "The LP answered without a price for this currency" };
  }
  const lpAge = Number(check.lpSpotAgeMs);
  if (check.lpSpotAgeMs != null && Number.isFinite(lpAge) && lpAge > LP_SPOT_MAX_AGE_MS) {
    return {
      ok: false,
      kind: "nolpprice",
      text: "The LP has no fresh price",
      title: `The LP's last price is ${Math.round(lpAge / 60_000)} min old: its price feeds do not answer, so it would refuse the close. Checked again every 10 s.`,
    };
  }
  if (!independent) return noOwnPrice;
  const diffPct = (Math.abs(lpSpot - ownSpot) / ownSpot) * 100;
  const fmt = (v) => `${sym}${Math.round(v).toLocaleString("en-US")}`;
  if (diffPct > limitPct) {
    return {
      ok: false,
      kind: "mismatch",
      text: "No price agreement yet",
      title: `LP ${fmt(lpSpot)} vs own ${fmt(ownSpot)}: ${diffPct.toFixed(2)}% apart, more than ${limitPct}%. Checked again every 10 s.`,
    };
  }
  return {
    ok: true,
    kind: "ok",
    text: "",
    title: `LP ${fmt(lpSpot)} and own ${fmt(ownSpot)} agree within ${limitPct}% (${diffPct.toFixed(2)}%)`,
  };
}
