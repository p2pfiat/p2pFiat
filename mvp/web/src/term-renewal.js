// Renewing a stable position before its term ends. After the term the yield stops and the long side may
// leave, which turns the amount into bitcoin. A new term needs a new contract, as the lock of the long is
// in the contract itself: the position is closed and opened again, with a new opening fee (the steps are
// those of renew-cover.js).
//
// When that happens is the user's choice: early keeps the lock on the other side running, late pays
// fewer opening fees. What is left of the yield depends on the offers of that moment.
//
// Pure and DOM-free, so it can be unit-tested in Node.
import { accrualEnd } from "./dispute-manifest.js";
import { canFundSend } from "./fiat-send.js";
import { coverCostBps } from "./renew-cover.js";

const DAY = 86_400;
/** How much of the term can be left when the app renews, in %: the steps of the slider. */
export const RENEW_LEFT_STEPS = [50, 40, 30, 25, 20, 15, 10, 7, 5, 3, 2, 1];
export const DEFAULT_RENEW_LEFT = 10;
export const TERM_RETRY = { waitMs: 15 * 60_000, refusedMs: 60 * 60_000 };

const LS_NEW = "p2pfiat_renew_left_new";
const LS_LAST = "p2pfiat_renew_left_last";

/** `pct` when it is a step of the slider, else 0: the app does not renew by itself. */
const asStep = (pct) => (RENEW_LEFT_STEPS.includes(Number(pct)) ? Number(pct) : 0);
const read = (storage, key) => {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
};

/** When new stable positions are renewed: at this much of the term left, in %; 0 is never. */
export function renewLeftNewPositions(storage = globalThis.localStorage) {
  const saved = read(storage, LS_NEW);
  return saved === null ? DEFAULT_RENEW_LEFT : asStep(saved);
}
/** What the slider shows when it is switched on again. */
export const lastRenewLeft = (storage = globalThis.localStorage) => asStep(read(storage, LS_LAST)) || DEFAULT_RENEW_LEFT;

export function setRenewLeftNewPositions(pct, storage = globalThis.localStorage) {
  storage.setItem(LS_NEW, String(asStep(pct)));
  if (asStep(pct)) storage.setItem(LS_LAST, String(asStep(pct)));
}

/** The same for one position; 0 for one that was never asked to, and for a long. */
export const renewLeftOf = (p) => (p && p.side !== "long" ? asStep(p.renewLeftPct) : 0);

/** Unix seconds at which the term of `p` ends; 0 when its contract does not say. */
export function termEndOf(p) {
  const end = accrualEnd(p?.disputeManifest);
  return Number.isFinite(end) && end > 0 ? end : 0;
}

/** Unix seconds from which the app renews `p` by itself; 0 for never. */
export function termRenewAt(p) {
  const [end, pct] = [termEndOf(p), renewLeftOf(p)];
  return end && pct ? Math.round(end - (Number(p.termSecs || DAY) * pct) / 100) : 0;
}

/** Whether it is time: also after the term, as long as the other side is still there. */
export function termRenewalDue(p, nowSecs = Math.floor(Date.now() / 1000)) {
  const at = termRenewAt(p);
  return at > 0 && nowSecs >= at && canFundSend(p);
}

/** Whether the term is over and the position still there. */
export const termOver = (p, nowSecs = Math.floor(Date.now() / 1000)) => canFundSend(p) && termEndOf(p) > 0 && nowSecs >= termEndOf(p);

/** Whether the app may try (again); `state`: { triedAt, problem } of the last try, if any. */
export function mayRenewTerm(state, nowMs) {
  return !state || nowMs - state.triedAt >= (state.problem?.kind === "refused" ? TERM_RETRY.refusedMs : TERM_RETRY.waitMs);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** "3 days", or hours below two days. */
export function spanText(secs) {
  const days = secs / DAY;
  return days >= 2 ? plural(Math.round(days), "day") : plural(Math.max(1, Math.round(secs / 3600)), "hour");
}

/** "about 3 days before the end" for a term of `termSecs`. */
export const renewMomentText = (pct, termSecs) => `about ${spanText((Number(termSecs) * pct) / 100)} before the end`;

/**
 * What a year of renewing at `pct` left brings in % after opening fees, were every offer like `offer`.
 * Each term then earns yield until it is renewed, and costs one opening fee.
 */
export function yieldAfterFees(offer, pct) {
  const days = (Number(offer?.termSecs) / DAY) * (1 - pct / 100);
  const bps = Number(offer?.fundingRateBpsPerDay) * days - coverCostBps(offer);
  const year = ((bps / days) * 365) / 100;
  return days > 0 && Number.isFinite(year) ? year : null;
}

/** What the choice of `pct` comes to with the best `offer` of now; "" without one. */
export function yieldAfterFeesText(offer, pct) {
  const year = offer ? yieldAfterFees(offer, pct) : null;
  if (year === null) return "";
  const shown = Number(Math.abs(year).toFixed(1));
  const result = year < 0 && shown ? `the opening fees cost about ${shown}% a year more than the yield` : `you keep about ${shown}% a year after opening fees`;
  return `With the best offer now (${Math.round(offer.termSecs / DAY)} days, opening fee ${Number((coverCostBps(offer) / 100).toFixed(2))}%) ${result}. That changes with the market.`;
}

/** What happens when the app does not renew. */
export const NO_RENEWAL_TEXT = "After the term the yield stops and the other side can close: your amount is then paid out in bitcoin.";

/** What the card says once it is time or the term is over, or "" when there is nothing to say. */
export function termRenewalText(p, state, nowSecs = Math.floor(Date.now() / 1000)) {
  const [auto, over, problem] = [renewLeftOf(p) > 0, termOver(p, nowSecs), state?.problem];
  if (!over && !problem && !termRenewalDue(p, nowSecs)) return "";
  const start = over ? "The term has ended: no more yield, and the other side can close at any time. " : "";
  const again = (ms) => (auto ? ` The app tries again every ${ms / 60_000} minutes; keep it open.` : "");
  if (problem?.kind === "refused") return `${start}The other side did not sign along (${problem.text}), so nothing was closed.${again(TERM_RETRY.refusedMs)}`;
  if (problem?.kind === "smaller") return `${start}${problem.text}. The app does that only when you tap the button.`;
  if (problem?.kind === "dearer") return `${start}${problem.text}. The app takes it only when you tap the button${auto ? "; it keeps looking for a better one" : ""}.`;
  if (problem) return `${start}Not renewed yet: ${problem.text}.${again(TERM_RETRY.waitMs)}`;
  if (auto) return `${start}The app renews this position in a few minutes, when there is a good offer and the other side signs along. Keep it open.`;
  return `${start}Renew it to lock the other side for a new term.`;
}

/** Whether the user has to decide something about the renewal of this position. */
export const termNeedsUser = (state) => ["refused", "smaller", "dearer"].includes(state?.problem?.kind);
