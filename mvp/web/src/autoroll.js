// Pure helpers for the client-side Auto-Rollover (no DOM, no wallet):
// kept separate so the decision logic can be unit-tested in Node.

import { longLockOf } from "./long-lock.js";
import {
  PUBLIC_SPOT_FEEDS,
  spotFeedsFor,
  parseFeedSpot,
  medianOf,
  fetchSpotReadings,
} from "./spot-methodology.js";
import { contractKeyState } from "./server-key.js";

export { PUBLIC_SPOT_FEEDS, spotFeedsFor, parseFeedSpot, medianOf, fetchSpotReadings };

export const AUTO_ROLL_FRACTION = 0.5;
export const AUTO_ROLL_RETRY_MS = 5 * 60_000;
export const AUTO_ROLL_MAX_DRIFT_PCT = 2.0;

const LS_AUTO_ROLL_NEW = "p2pfiat_autoroll_new";

/** Whether new positions get Auto-Roll: yes, unless the user switched it off. */
export function autoRollNewPositions(storage = globalThis.localStorage) {
  try {
    return storage.getItem(LS_AUTO_ROLL_NEW) !== "0";
  } catch {
    return true;
  }
}

export function setAutoRollNewPositions(on, storage = globalThis.localStorage) {
  storage.setItem(LS_AUTO_ROLL_NEW, on ? "1" : "0");
}

export function autoRollTermSecs(p) {
  return Math.max(60, Number(p?.termSecs || 86_400));
}

/** Unix seconds at which the position becomes due for auto-roll (50% of the current term). */
export function autoRollDueAt(p, nowSecs = Math.floor(Date.now() / 1000)) {
  const startTs = Number(p?.lastRolledAt || p?.openedAt || nowSecs);
  return startTs + Math.floor(autoRollTermSecs(p) * AUTO_ROLL_FRACTION);
}

export function isAutoRollDue(p, nowSecs = Math.floor(Date.now() / 1000)) {
  // a new term locks a v9 long again: only on the user's own tap
  if (p?.side === "long" && longLockOf(p.disputeManifest)) return false;
  if (p?.onchain) return false; // a contract on Bitcoin can only be closed
  if (contractKeyState(p, nowSecs) === "closed") return false; // Arkade does not sign for it any more
  return Boolean(p && p.status === "open" && p.autoRoll === true && nowSecs >= autoRollDueAt(p, nowSecs));
}

/** Spot for `currency` from an LP /health response (0 when absent). */
export function spotFromHealth(health, currency = "USD") {
  const cur = String(currency || "USD").toUpperCase();
  const v = Number(health?.spots?.[cur] ?? (cur === "EUR" ? health?.spotEur : cur === "USD" ? health?.spotUsd : 0));
  return Number.isFinite(v) && v > 0 ? v : 0;
}

// ── Independent price source for the ±2% guard ─────────────────────────────
// The guard compares the LP's roll quote with a "live" spot. If that spot came from the
// same LP's /health, the LP would be checked against itself. So the guard spot comes from
// sources the rolled LP does not control: other order-book LPs and public exchange feeds.
// The LP's own /health is used only when nothing else answers, and the UI says so.

export const GUARD_MAX_PEER_LPS = 3;
export const GUARD_SOURCE_TIMEOUT_MS = 5_000;

const normUrl = (u) => String(u || "").trim().replace(/\/+$/, "").toLowerCase();
const normKey = (k) => String(k || "").trim().toLowerCase();

/**
 * Other order-book LPs whose /health can serve as an independent spot: HTTP endpoint only,
 * one per pubkey, never the position's own LP (matched by pubkey or by URL).
 */
export function peerSpotTargets(offers, own = {}, max = GUARD_MAX_PEER_LPS) {
  if (!Array.isArray(offers)) return [];
  // The own LP may be known by pubkey, by URL, or both; an offer matching either one
  // also marks its other identifier as "own" (same LP under a second endpoint or key).
  const ownKeys = new Set([normKey(own.pubkey)].filter(Boolean));
  const ownUrls = new Set([normUrl(own.url)].filter(Boolean));
  for (let grew = true; grew; ) {
    grew = false;
    for (const o of offers) {
      const key = normKey(o?.pubkey);
      const url = normUrl(o?.endpointUrl);
      if ((key && ownKeys.has(key)) || (url && ownUrls.has(url))) {
        if (key && !ownKeys.has(key)) (ownKeys.add(key), (grew = true));
        if (url && !ownUrls.has(url)) (ownUrls.add(url), (grew = true));
      }
    }
  }
  const seenKeys = new Set();
  const seenUrls = new Set();
  const out = [];
  for (const o of offers) {
    if (out.length >= max) break;
    const key = normKey(o?.pubkey);
    const url = normUrl(o?.endpointUrl);
    if (!key || !url) continue;
    if (ownKeys.has(key) || ownUrls.has(url)) continue;
    if (seenKeys.has(key) || seenUrls.has(url)) continue;
    seenKeys.add(key);
    seenUrls.add(url);
    out.push({ url: o.endpointUrl, pubkey: o.pubkey, lpName: o.lpName || key.slice(0, 10) });
  }
  return out;
}

// Public spot feed list (`PUBLIC_SPOT_FEEDS`), `spotFeedsFor`, `parseFeedSpot`, `medianOf`, and
// `fetchSpotReadings` live in `./spot-methodology.js` so LP and Web App share one methodology.

/**
 * Pick the spot the guard compares the roll quote with.
 *  - `independent`: [{ name, spot }] from peer LPs and public feeds (failed ones may carry spot 0);
 *  - `selfSpot` + `allowSelfQuote`: the position's own LP /health spot, only when explicitly
 *    allowed and no independent source answered. Off by default: checking the LP's quote
 *    against its own price is no check, so Auto-Roll waits for an independent source instead.
 * Returns { spot, selfOnly, sources, note } or null when there is no usable spot.
 */
export function chooseGuardSpot({ independent = [], selfSpot = 0, allowSelfQuote = false } = {}) {
  const ok = independent.filter((s) => Number.isFinite(s?.spot) && s.spot > 0);
  if (ok.length > 0) {
    const names = ok.map((s) => s.name);
    return {
      spot: medianOf(ok.map((s) => s.spot)),
      selfOnly: false,
      sources: names,
      note: `guard: median of ${names.join(", ")}`,
    };
  }
  if (allowSelfQuote && Number.isFinite(selfSpot) && selfSpot > 0) {
    return { spot: selfSpot, selfOnly: true, sources: ["own LP"], note: "guard: LP self-quote only" };
  }
  return null;
}

/** NIP-17 relays an LP advertises in its current order-book offer (empty if none). */
export function lpRelaysFromOffers(offers, lpPubkey) {
  if (!lpPubkey || !Array.isArray(offers)) return [];
  const want = String(lpPubkey).toLowerCase();
  const o = offers.find((x) => x && typeof x.pubkey === "string" && x.pubkey.toLowerCase() === want);
  return Array.isArray(o?.nip17Relays) ? o.nip17Relays.filter((r) => typeof r === "string" && r) : [];
}

/** Turn a roll failure into a short, user-facing reason. */
export function describeAutoRollError(err) {
  const msg = String(err?.message || err || "unknown error");
  if (msg === NO_INDEPENDENT_SPOT_TEXT) return { kind: "no-price", text: msg };
  if (/deviates .*% from live spot/i.test(msg)) {
    return { kind: "spot", text: `price guard: ${msg.replace(/ — refusing to sign$/i, "")}` };
  }
  if (/mismatch|signature invalid|refusing/i.test(msg)) {
    return { kind: "verify", text: `LP proposal failed verification (${msg})` };
  }
  if (/timeout|timed out|relay|nostr|failed to fetch|networkerror|http 5\d\d|offline|ECONN/i.test(msg)) {
    return { kind: "unreachable", text: `LP unreachable (${msg})` };
  }
  return { kind: "lp", text: msg };
}

/** Asked before a click rolls at a worse rate. Rates are the user's: negative is what they pay. */
export function worseRateText(oldBps, newBps) {
  const apr = (bps) => `${bps >= 0 ? "+" : ""}${((bps * 365) / 100).toFixed(1)}% a year`;
  return `The LP's rate for the new term is worse: ${apr(newBps)}, now ${apr(oldBps)}.\n\nRoll anyway?`;
}

/** Asked before a click rolls into a contract that no longer pays the watchtower. */
export const LOST_BOUNTY_TEXT =
  "The LP no longer pays your watchtower in the new term: a watchtower that protects this position while you are offline may get nothing for it.\n\nRoll anyway?";

export function fmtShortDuration(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return `${s}s`;
  const totalMin = Math.round(s / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/**
 * One-line status for a position card with Auto-Roll on.
 * `status` is the last attempt record: { state: "blocked"|"rolling", text, at (ms) }.
 * `guard` is the last chooseGuardSpot() result for this position; when the guard fell back
 * to the LP's own quote, the line says so ("guard: LP self-quote only") and turns to a warning.
 */
export function autoRollStatusLine(p, status, nowMs = Date.now(), guard = null) {
  if (!p || p.status !== "open" || p.autoRoll !== true) return null;
  const selfOnly = guard?.selfOnly === true;
  const tail = selfOnly ? ` · ${guard.note}` : "";
  const infoTone = selfOnly ? "warn" : "info";
  const nowSecs = Math.floor(nowMs / 1000);
  const dueAt = autoRollDueAt(p, nowSecs);
  if (nowSecs < dueAt) {
    return {
      tone: infoTone,
      text: `↻ Auto-Roll scheduled in ${fmtShortDuration(dueAt - nowSecs)} (keep this tab open)${tail}`,
    };
  }
  if (status?.state === "rolling") return { tone: infoTone, text: `↻ Auto-Roll in progress…${tail}` };
  if (status?.state === "blocked") {
    const retryIn = Math.max(0, Math.ceil((status.at + AUTO_ROLL_RETRY_MS - nowMs) / 1000));
    return {
      tone: "warn",
      text: `⚠ Auto-Roll blocked: ${status.text}${retryIn > 0 ? ` · retry in ${fmtShortDuration(retryIn)}` : " · retrying now"}${tail}`,
    };
  }
  return { tone: infoTone, text: `↻ Auto-Roll due — will roll within a minute${tail}` };
}

/** Why Auto-Roll waits when no independent price source answered. */
export const NO_INDEPENDENT_SPOT_TEXT =
  "no independent price (Coinbase, Kraken and other LPs did not answer) — not rolling on the LP's own quote";

export function fmtTermLabel(secs) {
  const s = Math.max(60, Math.round(Number(secs || 86_400)));
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86_400) return `${Math.max(1, Math.round(s / 3600))}h`;
  return `${Math.max(1, Math.round(s / 86_400))}d`;
}

export function fmtTimeLeftShort(secs) {
  if (secs <= 0) return "Expired";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Pure rollover hint for a position card:
 * - Uses the position's actual `termSecs` (e.g. `1h` or `1d`) instead of hardcoded `24h`.
 * - Scales the expiry warning threshold to `min(6h, 25% of termSecs)` (15m for a 1h position).
 * - Compares yield against the same LP's matching `termSecs` offer first (preventing false
 *   "higher yield available" hints when a 1h position sits alongside a 24h tier).
 * - Always preserves remaining time (`Expires in ...`) even when a higher yield / lower funding hint is shown.
 */
export function formatRollReason(pos, liveOffers = [], nowSecs = Math.floor(Date.now() / 1000)) {
  const isLong = pos.side === "long";
  const termSecs = autoRollTermSecs(pos);
  const termLabel = fmtTermLabel(termSecs);
  const startTs = Number(pos.lastRolledAt || pos.openedAt || nowSecs);
  const secsLeft = startTs + termSecs - nowSecs;
  const posYield = Number(pos.fundingRateBpsPerDay ?? (isLong ? -3 : 3));
  const posCur = (pos.currency || "USD").toUpperCase();

  const lpPk = pos.lpPubkey || pos.lpPubHex;
  const offers = Array.isArray(liveOffers) ? liveOffers : [];
  const sameLpSameTerm = offers.find(
    (o) => o && o.pubkey === lpPk && Number(o.termSecs || 86_400) === termSecs
  );
  const sameLp = sameLpSameTerm || offers.find((o) => o && o.pubkey === lpPk);
  const bestSameTerm = offers.find((o) => o && Number(o.termSecs || 86_400) === termSecs);
  const refOffer = sameLpSameTerm || bestSameTerm || sameLp || offers[0];
  const rawRef = refOffer?.fundingRateBpsPerDay;
  const refYield = Number.isFinite(rawRef) ? (isLong ? -Math.abs(rawRef) : rawRef) : NaN;
  const fmtSignedApr = (bpsPerDay) => {
    const apr = (bpsPerDay * 365) / 100;
    return `${apr >= 0 ? "+" : ""}${apr.toFixed(1)}%`;
  };

  if (secsLeft <= 0) {
    return {
      urgent: true,
      good: false,
      text: isLong
        ? `Term expired — Roll now to extend ${termLabel} & keep your 2× Long BTC active`
        : `Term expired — Roll now to extend ${termLabel} & keep your ${posCur} peg active`,
    };
  }
  const warnThreshold = Math.min(6 * 3600, Math.max(60, Math.round(termSecs * 0.25)));
  if (secsLeft < warnThreshold) {
    return {
      urgent: true,
      good: false,
      text: `Expiry approaching (${fmtTimeLeftShort(secsLeft)} left) — Roll to extend ${termLabel}`,
    };
  }
  if (Number.isFinite(refYield) && refYield > posYield + 0.1) {
    return {
      urgent: false,
      good: true,
      text: isLong
        ? `Expires in ${fmtTimeLeftShort(secsLeft)} · ↓ Lower funding available (${fmtSignedApr(refYield)} vs ${fmtSignedApr(posYield)} APR) — Roll to save`
        : `Expires in ${fmtTimeLeftShort(secsLeft)} · ↑ Higher yield available (${fmtSignedApr(refYield)} vs ${fmtSignedApr(posYield)} APR) — Roll to upgrade`,
    };
  }
  return {
    urgent: false,
    good: false,
    text: `Expires in ${fmtTimeLeftShort(secsLeft)} · Roll extends ${termLabel}`,
  };
}
