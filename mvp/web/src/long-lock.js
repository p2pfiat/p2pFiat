// Contract v9: the long side cannot leave before the end of the term, the short side always can.
//
// The guarantee is in the contract's script, not in the code of either party:
//  - offchain, the long's dispute leaves open at `ends_at` (an absolute lock time, checked by the
//    Arkade server and by Bitcoin);
//  - onchain, they open a fixed time after the coin confirmed (a relative delay). Arkade refuses a
//    leaf that has both locks, so the delay is the rest of the term, counted from the moment the coin
//    was made. A coin confirms after it was made, so the leaf does not open before `ends_at`;
//  - the Nostracles refuse an exit of the long for a price slot before `ends_at`.
// Both parties together can still settle at any time, as before.
//
// Because the delay counts from the coin's making, each new coin gets a new, shorter one: a renewal
// changes the contract script. After an exit to Bitcoin the long waits at most one coin lifetime
// longer than the term. The refund at the last price waits longer still (see lastDisputeDelaySecs).
// Shared by the wallet, the LP and the tests; no browser-only imports.

/** Relative delays count in steps of 512 s (BIP68). */
const CSV_STEP_SECS = 512;
const MAX_CSV_STEPS = 0xffff;
/** The longest lock a relative delay can hold: about 388 days. */
export const MAX_LONG_LOCK_SECS = CSV_STEP_SECS * MAX_CSV_STEPS;
/** Both parties compute the delay of a renewed coin from their own clock. */
const CLOCK_TOLERANCE_SECS = 600;

const low = (v) => String(v ?? "").trim().toLowerCase();

/** The key of the long side: the user's on a "long" position, else the LP's. */
export function longPubHex({ side, userPubHex, lpPubHex }) {
  return low(side) === "long" ? low(userPubHex) : low(lpPubHex);
}

/**
 * How long the long's onchain leaves of a coin made at `madeAt` wait: the rest of the term, rounded
 * up to whole steps, and never less than the contract's exit delay.
 */
export function longExitDelaySecs({ endsAt, madeAt, exitDelaySecs }) {
  const [ends, made, exitDelay] = [endsAt, madeAt, exitDelaySecs].map(Number);
  if (!(ends > 0) || !(made > 0) || !(exitDelay > 0)) throw new Error("the long lock needs the end of the term and the exit delay");
  const wait = Math.max(exitDelay, Math.ceil((ends - made) / CSV_STEP_SECS) * CSV_STEP_SECS);
  if (wait > MAX_LONG_LOCK_SECS) throw new Error("the term is longer than a contract can lock");
  return wait;
}

/** A relative delay in seconds as an input sequence (BIP68). */
export function csvSequenceOf(delaySecs) {
  return (1 << 22) | Number(BigInt(delaySecs) / BigInt(CSV_STEP_SECS));
}

/** The lock of a v9 manifest as `buildDisputeLeaves` takes it; null for an older one. */
export function longLockOf(manifest) {
  if (!(Number(manifest?.manifest_version) >= 9)) return null;
  return {
    longPubHex: longPubHex({ side: manifest.side, userPubHex: manifest.user_pubkey_hex, lpPubHex: manifest.lp_pubkey_hex }),
    endsAt: Number(manifest.ends_at),
    delaySecs: Number(manifest.long_exit_delay_secs),
  };
}

/** How long the onchain dispute leaves of `partyPubHex` wait: longer for the long side of a v9 contract. */
export function partyExitDelaySecs(manifest, partyPubHex, exitDelaySecs) {
  const lock = longLockOf(manifest);
  return lock && low(partyPubHex) === lock.longPubHex ? lock.delaySecs : Number(exitDelaySecs);
}

/**
 * How long the last of the two sides' dispute leaves waits onchain. The refund counts its extra wait
 * from here: it pays an old price, so both sides must be able to settle at a fresh one first.
 */
export function lastDisputeDelaySecs(manifest, exitDelaySecs) {
  return longLockOf(manifest)?.delaySecs ?? Number(exitDelaySecs);
}

/**
 * Until when `partyPubHex` cannot leave by itself (unix seconds), or 0 when it can: only the long
 * side of a v9 contract, before the end of its term.
 */
export function lockedUntil(manifest, partyPubHex, nowSecs = Math.floor(Date.now() / 1000)) {
  const lock = longLockOf(manifest);
  if (!lock || low(partyPubHex) !== lock.longPubHex) return 0;
  return nowSecs < lock.endsAt ? lock.endsAt : 0;
}

/**
 * The same two for a position record of the app. Which side the app's user is on follows from `side`:
 * the record is always their own, also when they posted the order and have the LP's place in the
 * contract (then the manifest names the other user's side, and `userPubHex` is the other user).
 */
export function ownLockedUntil(pos, nowSecs = Math.floor(Date.now() / 1000)) {
  const lock = pos?.side === "long" ? longLockOf(pos.disputeManifest) : null;
  return lock && nowSecs < lock.endsAt ? lock.endsAt : 0;
}

export function ownExitDelaySecs(pos, exitDelaySecs = pos?.exitDelaySecs) {
  const lock = pos?.side === "long" ? longLockOf(pos.disputeManifest) : null;
  return lock ? lock.delaySecs : Number(exitDelaySecs);
}

/**
 * Every long is locked, whoever it is: this app makes no contract whose long side can leave before the
 * end of the term, whether its user is the short or the long.
 */
export const NO_LOCK_TEXT = "this contract does not lock the long side until the end of its term, so the long could leave early: refusing";
/** A position from before that stays as it is. Rolling it would make another such contract. */
export const UNLOCKED_NO_ROLL_TEXT = "this position is from before every long was locked: it is not rolled. Close it and open again, then the long side is locked";

/** The term of a lock that the app chooses by itself for the stable side; the nearest one on offer is used. */
export const AUTO_LOCK_SECS = 30 * 86_400;

/** Why a position with a locked long is not rolled, by the app and by an LP. */
export const LOCKED_NO_ROLL_TEXT = "a position with a locked term is not rolled: a new lock is a new contract with a new opening fee. Close it and open again";

/**
 * Throws unless `delaySecs`, proposed by the counterparty for a renewed coin, is the rest of the term
 * as this side's clock sees it. Too short would free the long early, too long would hold it for
 * longer than agreed, so both are refused whichever side this is.
 */
export function checkRenewedDelay(delaySecs, { endsAt, exitDelaySecs, nowSecs }) {
  const got = Number(delaySecs);
  const want = longExitDelaySecs({ endsAt, madeAt: nowSecs, exitDelaySecs });
  const whole = Number.isInteger(got) && (got % CSV_STEP_SECS === 0 || got === Number(exitDelaySecs));
  if (!whole || got < Number(exitDelaySecs) || got > MAX_LONG_LOCK_SECS || Math.abs(got - want) > CLOCK_TOLERANCE_SECS + CSV_STEP_SECS) {
    throw new Error(`the renewed coin locks the long side for ${delaySecs} s, expected about ${want} s — refusing to sign`);
  }
  return got;
}
