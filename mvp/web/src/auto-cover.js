// Renewing the protection of a stable position without a tap, while the app is open: when, how
// often, and what the card says when it does not work (what a renewal does: renew-cover.js).
//
// It only happens when the long there is signs along. When it does not, nothing is closed: the app
// asks it again later, and the user decides whether to leave through the Nostracles. The app never
// starts that by itself.
//
// Pure and DOM-free, so it can be unit-tested in Node.
import { plainError } from "./close-recovery.js";
import { MIN_NOTIONAL } from "./fiat-send.js";
import { RENEW_COVER_FALL_PCT, coverRenewalDue } from "./renew-cover.js";

export const AUTO_COVER = {
  confirmMs: 3 * 60_000, // the fall must still be there this long after it was first seen
  gapMs: 15 * 60_000, // nothing seen for this long (a phone that slept): seen for the first time again
  retryMs: 5 * 60_000,
  refusedRetryMs: 15 * 60_000,
  lookMs: 5 * 60_000, // how often the price is asked, and
  nearLookMs: 60_000, // how often once BTC is down by `nearPct`
  nearPct: RENEW_COVER_FALL_PCT - 5,
  maxSmaller: 0.01, // a new position more than 1% smaller is the user's choice
};

const LS_AUTO_COVER_NEW = "p2pfiat_autocover_new";

/** Whether new stable positions renew their protection by themselves: yes, unless switched off. */
export function autoCoverNewPositions(storage = globalThis.localStorage) {
  try {
    return storage.getItem(LS_AUTO_COVER_NEW) !== "0";
  } catch {
    return true;
  }
}

export function setAutoCoverNewPositions(on, storage = globalThis.localStorage) {
  storage.setItem(LS_AUTO_COVER_NEW, on ? "1" : "0");
}

/** Whether this position's own switch is on. A 2x long has nothing to renew. */
export const autoCoverOn = (p) => p?.autoCover === true && p.side !== "long";

/**
 * The price that may start a renewal, from what fetchSpotReadings returned; 0 when it may not. Only
 * public sources, no LP, and at least two that agree: one wrong price must not close a position.
 */
export function autoCoverSpot(res) {
  const prices = (res?.keptPrices || []).map(Number).filter((x) => x > 0);
  if (prices.length < 2 || Math.max(...prices) > Math.min(...prices) * 1.02) return 0;
  return Number(res.price) > 0 ? Number(res.price) : 0;
}

/**
 * What the app remembers of the fall of one position after a look at the price: null without one,
 * else { firstAt, lastAt, triedAt, problem } (`problem`: see coverProblem).
 */
export function noteFall(prev, pos, spot, nowMs) {
  if (!coverRenewalDue(pos, spot)) return null;
  if (prev && nowMs - prev.lastAt <= AUTO_COVER.gapMs) return { ...prev, lastAt: nowMs };
  return { triedAt: -Infinity, problem: null, ...prev, firstAt: nowMs, lastAt: nowMs };
}

/** Whether the app may renew now: the fall lasts, and the last try is long enough ago. */
export function mayAutoCover(state, nowMs) {
  if (!state || nowMs - state.firstAt < AUTO_COVER.confirmMs) return false;
  return nowMs - state.triedAt >= (state.problem?.kind === "refused" ? AUTO_COVER.refusedRetryMs : AUTO_COVER.retryMs);
}

/** Whether what can be opened again is too little to do that without asking. */
export const needsAsking = (amount, notional) => amount < MIN_NOTIONAL || amount < notional * (1 - AUTO_COVER.maxSmaller);

const short = (text) => (text.length > 160 ? `${text.slice(0, 160).trim()}…` : text.replace(/[.\s]+$/, ""));

/** No answer, or "not now": that can pass by itself. */
const UNCLEAR = /timeout|timed out|did not answer|relay|failed to fetch|http 5\d\d|try again in|no reliable BTC|being renewed/i;
const ARKADE_DOWN = /Arkade server cannot be reached/i;

/**
 * Why a renewal did not happen, for the card. `kind`: "refused" (the long there is did not sign
 * along: the user decides), "smaller" or "dearer" (only on the user's own tap), or "wait" (no offer, no price:
 * tried again). An error of a step that needs the other side carries `otherSide`. When it only did
 * not answer (`unclear`), that is a refusal from the second time in a row; `prev` is the last problem.
 */
export function coverProblem(err, nowMs, prev = null) {
  const text = String(err?.message || err || "unknown error");
  const problem = { kind: "wait", text: short(plainError(text)), at: nowMs };
  if (err?.coverSmaller) return { ...problem, kind: "smaller" };
  if (err?.coverDearer) return { ...problem, kind: "dearer" };
  if (!err?.otherSide || err.noIndependentSpot || ARKADE_DOWN.test(text)) return problem;
  if (UNCLEAR.test(text) && !prev?.unclear && prev?.kind !== "refused") return { ...problem, unclear: true };
  return { ...problem, kind: "refused" };
}

/** What the card says under the fall itself, or "". `auto`: the switch is on. */
export function autoCoverText(state, { auto }) {
  const problem = state?.problem;
  if (problem?.kind === "refused") {
    return (
      `The other side did not sign along (${problem.text}), so nothing was closed. You decide. ` +
      `The Nostracles close the position without the other side: that pays you bitcoin, and nothing is opened again.` +
      (auto ? ` Until then the app asks the other side again every ${AUTO_COVER.refusedRetryMs / 60_000} minutes.` : "")
    );
  }
  if (!auto) return "";
  if (problem?.kind === "smaller") return `${problem.text}. The app does that only when you tap the button.`;
  if (problem?.kind === "dearer") return `${problem.text}. The app takes it only when you tap the button; it keeps looking for a better one.`;
  if (problem) return `Not renewed yet: ${problem.text}. The app tries again every ${AUTO_COVER.retryMs / 60_000} minutes; keep it open.`;
  return "The app renews it by itself in a few minutes, when the other side signs along. Keep it open.";
}

/** For the main screen, from the states of the positions that are due: "refused", "auto" or "tap". */
export function coverDueKind(due) {
  if (due.some(({ state }) => state?.problem?.kind === "refused")) return "refused";
  return due.length && due.every(({ pos, state }) => autoCoverOn(pos) && !["smaller", "dearer"].includes(state?.problem?.kind)) ? "auto" : "tap";
}
