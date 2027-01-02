/**
 * Making "open a position" survive a slow LP and a Spending balance split over small coins:
 * - `open/propose` is asked again, with a new quote, when the LP did not answer in time or could
 *   not answer right now (no fresh price, renewing its coins, the quote ran out meanwhile);
 * - when no single coin is big enough but together they are, they are combined first;
 * - when the big coin is only in use by another transaction in progress, the open waits for it.
 */

/** How often `open/propose` is tried, and how long to wait before the next try. */
export const OPEN_TRIES = 3;
export const OPEN_RETRY_MS = 5_000;

/** How long to wait for a coin in use by another transaction in progress, and how often to look. */
export const OPEN_COIN_WAIT_MS = 60_000;
export const OPEN_COIN_POLL_MS = 5_000;

/**
 * An order of a user is filled one part at a time (15 to 25 s each), and its coin can be away for a moment:
 * the change of the last part is on its way, or the maker's app renews its coins. The taker's app waits.
 */
const MAKER_BUSY = /being filled right now|maker lacks sufficient spendable/i;
const TURN_TRIES = 8;
export const openTries = (err) => (MAKER_BUSY.test(String(err?.message || err || "")) ? TURN_TRIES : OPEN_TRIES);

/** Combining coins sends a little more than needed, so a new quote a moment later still fits. */
export const COMBINE_MARGIN = 1.003;

/**
 * True when asking the LP again (with a new quote) may work: it did not answer in time, or it
 * could not answer right now. A price disagreement or a refusal is not retried.
 */
export function isRetryableOpenError(err) {
  if (err?.spotMismatch || err?.noIndependentSpot) return false;
  const text = String(err?.message || err || "");
  return MAKER_BUSY.test(text) || /timeout|timed out|no reliable BTC\/[A-Z]{3} price|renewing its coins|quote expired|unknown quoteId/i.test(text);
}

/** True when the LP refuses because it no longer has the proposal: it submitted nothing then. */
export function isProposalGone(err) {
  return /(open|close) proposal expired|unknown pending (positionId|close)/i.test(String(err?.message || err || ""));
}

/** While the LP's reply to `open/finalize` is out, how often to look for the contract on Arkade. */
export const FINALIZE_POLL_MS = 3_000;
/** After this long without the LP's reply, the app says once that it is still waiting. */
export const FINALIZE_NOTICE_MS = 5_000;
/** How long to keep looking after the LP did not answer, or said that Arkade is not done yet. */
export const FINALIZE_GRACE_MS = 20_000;

/** True when an error of `open/finalize` does not tell whether the contract was opened. */
export function isOpenOutcomeUnknown(err) {
  return (
    Boolean(err?.code) ||
    /timeout|timed out|finalize pending|\b50[234]\b|relay|failed to fetch|load failed|network|request failed/i.test(String(err?.message || err || ""))
  );
}

/**
 * Send the signed open and find out how it ended. The LP's reply can get lost while the contract is
 * open, so Arkade is asked too: `{ reply }` when the LP answered first, `{ found: true }` when the
 * contract coin was seen first. `exists()` says whether that coin is live; it may throw (offline).
 * `onWait()` is called once, after `noticeMs` without a reply: a reply over Nostr usually takes longer
 * than the first look on Arkade, so an earlier notice would show on almost every open.
 * A refusal is thrown after one last look. When the outcome stays unknown, the thrown error has
 * `openOutcomeUnknown` and says that the contract may still open.
 */
export async function finalizeOrFound({
  send,
  exists,
  onWait = () => {},
  pollMs = FINALIZE_POLL_MS,
  graceMs = FINALIZE_GRACE_MS,
  noticeMs = FINALIZE_NOTICE_MS,
}) {
  const started = Date.now();
  let noticed = false;
  const look = async () => Boolean(await Promise.resolve().then(exists).catch(() => false));
  let answer = null;
  const replied = Promise.resolve()
    .then(send)
    .then(
      (reply) => (answer = { reply }),
      (error) => (answer = { error })
    );
  const pause = () => new Promise((r) => setTimeout(r, pollMs));
  while (!answer) {
    await Promise.race([replied, pause()]);
    if (answer) break;
    if (!noticed && Date.now() - started >= noticeMs) {
      noticed = true;
      onWait();
    }
    if (await look()) return { found: true };
  }
  if (!answer.error) return { reply: answer.reply };
  if (await look()) return { found: true };
  if (!isOpenOutcomeUnknown(answer.error)) throw answer.error;
  for (const until = Date.now() + graceMs; Date.now() < until; ) {
    await pause();
    if (await look()) return { found: true };
  }
  const err = new Error(
    `The LP has not confirmed the contract yet; it may still open. The app keeps checking: wait a few minutes before you lock again (${answer.error?.message || answer.error})`
  );
  if (answer.error?.code) err.code = answer.error.code;
  err.openOutcomeUnknown = true;
  throw err;
}

/**
 * What to do to get one coin of at least `need` sats for an open.
 * `coins`: the wallet's live coins; `isReserved(coin)`: in use by another transaction in progress.
 * Returns `{ action, need, freeSum, freeCount, allSum, largestFree }` with action:
 * - "use": a free coin is big enough;
 * - "combine": no free coin is, but the free coins together are;
 * - "wait": only together with coins in use is there enough: wait for those;
 * - "short": not enough in Spending at all.
 */
export function planOpenCoin(coins, need, isReserved = () => false) {
  const n = Number(need);
  const live = (coins || []).filter((c) => Number(c?.value) > 0);
  const free = live.filter((c) => !isReserved(c));
  const freeSum = free.reduce((s, c) => s + Number(c.value), 0);
  const allSum = live.reduce((s, c) => s + Number(c.value), 0);
  const largestFree = free.reduce((m, c) => Math.max(m, Number(c.value)), 0);
  const base = { need: n, freeSum, freeCount: free.length, allSum, largestFree };
  if (largestFree >= n) return { action: "use", ...base };
  if (freeSum >= n) return { action: "combine", ...base };
  if (allSum >= n) return { action: "wait", ...base };
  return { action: "short", ...base };
}

/** How much to send to oneself when combining coins: a little margin, never more than there is. */
export function combineAmount(need, freeSum) {
  return Math.min(Number(freeSum), Math.ceil(Number(need) * COMBINE_MARGIN));
}

/**
 * At most this many coins are combined before the click. The exit to L1 of the new coin takes one
 * transaction per coin more, plus one, on top of those of the coins themselves. Those are often
 * dozens already (measured for payouts of closed positions on Mutinynet: 35 to 46), so a limit on
 * their depth would block nearly every combination.
 */
export const COMBINE_AHEAD_MAX_COINS = 4;

/**
 * The coins to combine before the click, or null when one coin is enough, or not even the few
 * largest are: those first, so as few as possible, with a little margin where there is.
 */
export function coinsToCombine(coins, need) {
  const n = Number(need);
  const list = (coins || []).filter((c) => Number(c?.value) > 0).sort((a, b) => Number(b.value) - Number(a.value));
  if (!(n > 0) || list.length < 2 || Number(list[0].value) >= n) return null;
  const picked = [];
  let sum = 0;
  for (const c of list) {
    if (sum >= n * COMBINE_MARGIN || picked.length === COMBINE_AHEAD_MAX_COINS) break;
    picked.push(c);
    sum += Number(c.value);
  }
  return sum >= n ? picked : null;
}

/** The message when Spending does not hold enough for the open at all. */
export function notEnoughText(plan) {
  return `Not enough bitcoin in Spending for this position: it needs ${plan.need.toLocaleString("en-US")} sats, you have ${plan.allSum.toLocaleString("en-US")} sats. Add bitcoin to Spending or lock a smaller amount.`;
}
