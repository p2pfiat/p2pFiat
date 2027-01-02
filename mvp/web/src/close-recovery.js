/**
 * Making Close at Spot survive a slow LP or lost replies:
 * - an LP without a fresh price is asked again a few times before the close fails;
 * - the signed close is saved before it is sent, so a lost reply can be checked on Arkade;
 * - a position the LP or Arkade already sees as closed is marked closed from that proof.
 */

/** How often, and how far apart, `close/propose` is asked again when the LP has no fresh price. */
export const CLOSE_PRICE_TRIES = 3;
export const CLOSE_PRICE_RETRY_MS = 8_000;

/** After a lost `close/finalize` reply: how often, and how far apart, Arkade is checked. */
export const CLOSE_CONFIRM_TRIES = 6;
export const CLOSE_CONFIRM_INTERVAL_MS = 5_000;

/** The LP could not price the close right now (its feeds stalled): asking again may work. */
export function isLpNoPriceError(err) {
  return /no reliable BTC\/[A-Z]{3} price/i.test(String(err?.message || err || ""));
}

/** A request timed out: the reply may be lost while the request was done. */
export function isTimeoutError(err) {
  return /timeout|timed out/i.test(String(err?.message || err || ""));
}

/** An error text as the user reads it. The error itself keeps its text: the code and the logs use that. */
export function plainError(text) {
  return String(text ?? "").replace(/NIP-17 RPC timeout(?: for [\w./-]*\w)?(?: \(another copy of the other app: [^)]*\))?/g, "no answer in time");
}

/**
 * The LP, Arkade or the Nostracles say the position's coin is gone: the position was closed,
 * renewed or exited elsewhere (another device, a lost reply), not that this request failed.
 */
export function isPositionGoneError(err) {
  return /position is closed|coin is already spent|contract coin is already spent/i.test(
    String(err?.message || err || "")
  );
}

/**
 * The amount a close coin pays this wallet, or null when it is not a coin to this wallet.
 * `coin`: the indexer's coin at `<closeTxid>:0`; `userScriptHex`: this wallet's Arkade script.
 */
export function closePayoutFromCoin(coin, userScriptHex) {
  if (!coin || !userScriptHex) return null;
  if (String(coin.script || "").toLowerCase() !== String(userScriptHex).toLowerCase()) return null;
  const value = Number(coin.value);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** The record saved before `close/finalize` is sent: what was checked and signed. */
export function pendingCloseRecord({ closeTxid, userPayoutSats, closeSpotUsd, accruedInterestUsd, nowSecs }) {
  return {
    closeTxid: String(closeTxid),
    userPayoutSats: Number(userPayoutSats),
    closeSpotUsd: Number(closeSpotUsd),
    accruedInterestUsd: Number(accruedInterestUsd || 0),
    at: nowSecs,
  };
}

/** The position as closed, from a close this wallet signed or one proven on Arkade. */
export function closedPositionFrom(pos, { closeTxid, userPayoutSats, closeSpotUsd, accruedInterestUsd, closedAt }) {
  const { pendingClose: _drop, checkpointInFlight: _flight, peerClose: _peer, ...rest } = pos;
  const total = Number(pos.totalCollateralSats || 0);
  const user = Number(userPayoutSats);
  return {
    ...rest,
    status: "closed",
    closedAt,
    closeSpotUsd: Number(closeSpotUsd) || 0,
    accruedInterestUsd: Number(accruedInterestUsd || 0),
    closeTxid: String(closeTxid),
    userPayoutSats: user,
    lpPayoutSats: total > 0 ? Math.max(0, total - user) : Number(pos.lpPayoutSats || 0),
  };
}

/**
 * Status texts shown while a close runs, at least every `everyMs` with the time elapsed, so the
 * user sees something happens. `show(text)` puts it on the page; returns `{ set, stop }`.
 */
export function closeProgress(show, { everyMs = 10_000, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  const start = now();
  let msg = "";
  const render = () => {
    if (!msg) return;
    const secs = Math.round((now() - start) / 1000);
    show(secs >= 5 ? `${msg} (${secs} s)` : msg);
  };
  const timer = setIntervalFn(render, everyMs);
  return {
    set(text) {
      msg = plainError(text || "");
      render();
    },
    stop() {
      clearIntervalFn(timer);
    },
  };
}

/**
 * A two-step roll or close stays half done when step 1 reached Arkade but step 2 (this wallet's
 * checkpoint signature) never reached the LP: the contract coin is then locked in a pending tx.
 * Saved on the position before step 1 is sent, this record lets the wallet finish it later.
 * `signedArkTxB64`: the ark tx with this wallet's signature; `ckB64`: the unsigned checkpoint;
 * `agreedSpot`: the price the close or roll was priced at (checked before a late finish);
 * `rolled`: for a roll, the position record to keep once it is final.
 */
export function checkpointInFlightRecord({ kind, method, target, arkTxid, signedArkTxB64, ckB64, lpCkB64 = null, linkSecretHex = null, partyKeys, agreedSpot, step1Extras = {}, rolled = null, nowSecs }) {
  if (kind !== "roll" && kind !== "close") throw new Error(`unknown two-step kind ${kind}`);
  const rec = {
    kind,
    method: String(method),
    target: { url: target?.url || "", pubkey: target?.pubkey || null, preferNip17: Boolean(target?.preferNip17), relays: target?.relays || [] },
    arkTxid: String(arkTxid).toLowerCase(),
    signedArkTxB64: String(signedArkTxB64),
    ckB64: String(ckB64),
    ...(lpCkB64 ? { lpCkB64: String(lpCkB64), linkSecretHex } : {}), // of the coin the LP adds (a top-up)
    partyKeys: (partyKeys || []).map((k) => String(k).toLowerCase()),
    agreedSpot: Number(agreedSpot) || 0,
    step1Extras,
    startedAt: Number(nowSecs),
  };
  if (rolled) {
    const { checkpointInFlight: _flight, ...rest } = rolled;
    rec.rolled = rest;
  }
  return rec;
}

/** Give a commit in progress this long before the wallet treats its record as left behind. */
export const CHECKPOINT_RESUME_AFTER_SECS = 120;

/** Open positions with a half-done roll or close that is old enough to finish now. */
export function positionsToResume(positions, nowSecs) {
  return Object.values(positions || {}).filter(
    (p) =>
      p?.status === "open" &&
      // leaving through Bitcoin: nothing more is signed, and the chain says how it ends
      !p.onchain &&
      !p.l1Exit?.stage &&
      p.checkpointInFlight?.arkTxid &&
      nowSecs - Number(p.checkpointInFlight.startedAt || 0) >= CHECKPOINT_RESUME_AFTER_SECS
  );
}
