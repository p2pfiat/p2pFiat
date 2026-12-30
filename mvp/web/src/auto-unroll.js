// When the app puts the contract coin of a position onchain by itself.
//
// A contract coin on Arkade expires, and is renewed before that, together with the other party.
// When the other party does not, the coin must be on Bitcoin before it expires; there the contract
// stays as it is. The user's watchtower does that also while the app is closed, paid by the
// contract. The app does it, at the user's own cost, when there is no watchtower that will, or when
// it had half of its time and did not finish. Pure, so it can be unit-tested in Node.
import { positionBountySats, watchtowerConfirmed, watchtowerStartAt, WATCHTOWER_MAX_STEPS, WATCHTOWER_MIN_BOUNTY_SATS } from "./watchtower-bounty.js";
import { STALE_FINISH_AFTER_MS } from "./stale-finish.js";

/** The app pays at most this part of the user's share of the contract; the LP keeps the same limit. */
export const AUTO_UNROLL_MAX_COST = 0.5;
/** Move this much more than the estimate from Spending to the Vault: the fee rate may rise. */
const FUND_FACTOR = 1.5;
/** For the change output of the last fee transaction. */
const FUND_EXTRA_SATS = 1_000;
const MIN_ONCHAIN_SATS = 330; // the least Arkade pays out onchain, and the least it leaves behind
const MOVE_FEE = 0.002; // Arkade asks this for a coin younger than about a day
/** Look this often again at a coin that Arkade says is spent or swept. */
const GONE_RETRY_MS = 60 * 60_000;
const MOVING_MS = 60 * 60_000;
/** Wait this long for sats on their way to the Vault, or after a failed move, before moving again. */
export const FUND_RETRY_MS = 10 * 60_000;

/** The app's own exit of the present coin of `pos`, or null: a renewal or roll makes a new coin. */
export function autoExitOf(pos) {
  return pos?.autoExit?.coin && pos.autoExit.coin === pos.vtxoTxid ? pos.autoExit : null;
}

/**
 * True when a roll or close of `pos` was not finished in the time a normal one takes, so that it
 * holds the coin on Arkade. Nothing else can use the coin there: it cannot be renewed any more.
 */
export function halfDone(pos, nowMs = Date.now()) {
  const fl = pos?.checkpointInFlight;
  return Boolean(fl?.arkTxid) && nowMs - Number(fl.startedAt || 0) * 1000 >= STALE_FINISH_AFTER_MS;
}

/** True once a transaction of the app's own exit is onchain: from then on it is finished. */
export function autoExitBegun(pos) {
  return Number(autoExitOf(pos)?.steps || 0) > 0;
}

/** True while an exit of the present coin is on its way to Bitcoin: the app's own, or the user's by hand. */
export function exitUnderway(pos) {
  return autoExitBegun(pos) || pos?.l1Exit?.stage === "unrolling";
}

/** True when the user's watchtower has the present coin and can pay for its exit (`steps`; 0: not known). */
export function watchtowerWillExit(pos, watchtowerPubHex, steps = 0) {
  return (
    Boolean(watchtowerPubHex) &&
    watchtowerConfirmed(pos, watchtowerPubHex) &&
    positionBountySats(pos) >= WATCHTOWER_MIN_BOUNTY_SATS &&
    Number(steps || 0) <= WATCHTOWER_MAX_STEPS
  );
}

/**
 * From when the app exits a coin that expires at `expiresAt` (unix seconds); 0 when it cannot say.
 * Without a watchtower that is when a watchtower would. With one, halfway between its start and the
 * expiry: earlier, the app would pay for what the contract already pays the watchtower for.
 */
export function autoUnrollStart(pos, expiresAt, { watched = false } = {}) {
  const m = pos?.disputeManifest || {};
  const openedAt = Math.max(...[pos?.openedAt, pos?.lastRolledAt, pos?.renewedAt].map((v) => Number(v || 0)));
  const endsAt = Number(m.ends_at) || Number(pos?.lastRolledAt || pos?.openedAt || 0) + Number(pos?.termSecs || 86_400);
  const start = watchtowerStartAt({ expiresAt, endsAt, openedAt });
  if (!watched || !start) return start;
  const theirs = Number(m.watchtower_start_at) || start;
  return theirs + Math.floor(Math.max(0, expiresAt - theirs) / 2);
}

/**
 * Whether the app puts the coin of `pos` onchain now: { due, start }. Renewing comes first, as it
 * costs nothing: until half of the time is gone, only after a renewal failed (`lastTryAt`, unix
 * seconds) that was tried since `start`. `noRenewal`: Arkade renews it no more (see server-key.js),
 * so there is nothing to wait for; the same goes for a coin that a half-done roll or close holds.
 * A coin being settled offchain is left to that, as long as that is not half done.
 */
export function autoUnrollDue(pos, { expiresAt, swept = false, watched = false, lastTryAt = 0, legacy = false, noRenewal = false, nowSecs = Date.now() / 1000 } = {}) {
  const no = { due: false, start: 0 };
  if (pos?.status !== "open" || pos.onchain || !pos.vtxoTxid || swept || legacy) return no;
  const last = autoExitOf(pos);
  if (last?.state === "lost") return no;
  if (last?.state === "gone" && nowSecs * 1000 - Number(last.at || 0) < GONE_RETRY_MS) return no;
  if (autoExitBegun(pos)) return { due: true, start: 0 };
  const stuck = halfDone(pos, nowSecs * 1000);
  if (pos.pendingDispute || pos.pendingBlindExit || (pos.pendingClose && !stuck)) return no;
  const expires = Math.floor(Number(expiresAt || 0));
  if (!(expires > nowSecs)) return no;
  const start = autoUnrollStart(pos, expires, { watched });
  if (!start || nowSecs < start) return { due: false, start };
  return { due: noRenewal || stuck || Number(lastTryAt) >= start || nowSecs >= start + (expires - start) / 2, start };
}

/**
 * Which of the `due` positions takes the next step: one that is on its way (a transaction landed in
 * the last hour), else each in its turn, so that one that is stuck holds up no other. One at a time,
 * because the steps share the coins that pay their fees.
 */
export function nextAutoUnroll(due, nowMs = Date.now()) {
  const moving = (p) => (nowMs - Number(autoExitOf(p)?.stepAt || 0) < MOVING_MS ? 1 : 0);
  const turn = (p) => Number(autoExitOf(p)?.at || 0);
  return [...due].sort((a, b) => moving(b) - moving(a) || turn(a) - turn(b))[0] || null;
}

/** When the coin of a cached exit chain expires, in unix seconds; 0 when the chain does not say. */
export function chainExpiresAt(chain) {
  const at = (chain || []).map((t) => Number(t?.expiresAt || 0)).filter((v) => v > 0);
  return at.length ? Math.floor(Math.min(...at.map((v) => (v > 1e11 ? v / 1000 : v)))) : 0;
}

/**
 * How to pay `costSats` of fees: "ready" from the key that already holds it confirmed, "wait" for
 * sats that are not confirmed yet, or `move` that many from Spending to the Vault. A fee transaction
 * can spend confirmed coins of one key only.
 * `spending` is what Spending holds. When it has less than the comfortable amount, or too little would
 * stay behind, `all` of it goes, as long as that covers the fees; else "short", with the sats to send.
 * `refused`: the wallet just could not pay from what is confirmed, whatever the estimate says. How much
 * it lacks is not known: it gets the fees once more on top, however much it holds.
 */
export function unrollFunding(costSats, { vault = {}, payouts = {}, spending = 0, refused = false } = {}) {
  const cost = Number(costSats || 0);
  const total = (k) => Number(k.confirmed || 0) + Number(k.unconfirmed || 0);
  if (refused) {
    if ([vault, payouts].some((k) => Number(k.unconfirmed || 0) > 0)) return { state: "wait" };
  } else {
    if ([vault, payouts].some((k) => Number(k.confirmed || 0) >= cost)) return { state: "ready" };
    if ([vault, payouts].some((k) => total(k) >= cost)) return { state: "wait" };
  }
  const held = refused ? 0 : total(vault);
  const sats = Math.max(MIN_ONCHAIN_SATS, Math.ceil(cost * FUND_FACTOR) + FUND_EXTRA_SATS - held);
  const spendable = Math.floor(Number(spending || 0) * (1 - MOVE_FEE));
  if (spendable >= sats + MIN_ONCHAIN_SATS) return { state: "move", sats };
  if (spendable >= Math.max(MIN_ONCHAIN_SATS, refused ? 0 : cost - held)) return { state: "move", sats: spendable, all: true };
  return { state: "short", sats };
}
