// Opens between two users with a locked term (contract v9): the long side cannot leave before the end
// of the term, the short side always can. The app of the user who posted the order (the maker) makes
// the contract and its papers with the same code as an LP (contract-papers.js); the app that takes the
// order checks them exactly as it checks an LP's. Neither trusts the other: the lock is in the script.
// Pure and DOM-free.
import { DefaultVtxo } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { computeRefundLockTime } from "./contract-check.js";
import { bountyTermsOf, buildDisputeManifest, buildDisputeSpec, buildRefundSuite, watchtowerKeyOf } from "./contract-papers.js";
import { DEFAULT_WIPEOUT_THRESHOLD_BPS, computeOpenCollateralSplit } from "./dispute-manifest.js";
import { lastDisputeDelaySecs, longExitDelaySecs, longPubHex } from "./long-lock.js";
import { P2P_EXIT_RESERVE_BPS, P2P_FEE_ASK_BPS, offerFeeBps, priceP2pQuote, sanitizeP2pSpreadBps } from "./p2p-close.js";
import { buildContractScript } from "./position-scan.js";
import { coinTermSecs, outlivesTerm } from "./vtxo-refresh.js";
import { WATCHTOWER_MIN_BOUNTY_SATS, backupWatchtowers, bountyForCollateral, firstExpiry } from "./watchtower-bounty.js";

const DAY = 86_400;
const count = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
export const monthsText = (n) => count(n, "month");
/**
 * The terms that lock the long side: 1 to 3 weeks, then 1 to 9 months, each a twelfth of a year.
 * Not much longer: with the refund's 60 days after it, the lock must stay under MAX_LONG_LOCK_SECS.
 */
const LOCKED_TERMS = new Map([
  ...[1, 2, 3].map((n) => [n * 7, count(n, "week")]),
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [Math.round((n * 365) / 12), monthsText(n)]),
]);
/** The same in days, shortest first. */
export const LOCKED_TERM_DAYS = [...LOCKED_TERMS.keys()];

/** Whether this build offers and shows orders with a locked term. Off unless the build says so. */
export const LOCKED_P2P_ORDERS = import.meta.env?.VITE_P2P_LOCKED_TERMS === "1";

export function isLockedTerm(termSecs) {
  return LOCKED_TERMS.has(Number(termSecs) / DAY);
}

/** "2 weeks" or "3 months" for a locked term, else "". */
export const lockedTermText = (termSecs) => LOCKED_TERMS.get(Number(termSecs) / DAY) || "";

/** `priceP2pQuote` for an order with a locked term: also with the exit reserve of both sides. */
export function priceLockedP2pQuote(order) {
  const priced = priceP2pQuote(order);
  const { userCollateralSats, lpCollateralSats, totalCollateralSats, exitReserveSats } = computeOpenCollateralSplit({
    notional: order.notional,
    effectiveSpot: priced.effectiveSpot,
    exitReserveBps: P2P_EXIT_RESERVE_BPS,
  });
  return { ...priced, userCollateralSats, lpCollateralSats, totalCollateralSats, exitReserveSats };
}

/** The fields of a quote that make it one for a v9 contract. */
export function lockedQuoteFields(priced) {
  return {
    longLock: true,
    manifestV7: true, // it has the fees and reserve that came with v7
    openingFeeBps: 0,
    openingFeeSats: 0,
    feePayerRole: "user",
    exitReserveBps: P2P_EXIT_RESERVE_BPS,
    exitReserveSats: priced.exitReserveSats,
    oracleFeeSats: 0,
    wipeoutThresholdBps: DEFAULT_WIPEOUT_THRESHOLD_BPS,
  };
}

/**
 * The backup watchtowers in the bounty of a contract between two users. The paid one is the taker's,
 * so the maker's own comes first among the backups: a watchtower only guards a coin whose bounty names
 * it, and the maker may not depend on the one the taker chose. Both apps compute this list.
 */
export function p2pBackupWatchtowers(primary, backups = [], makerWatchtower = null) {
  const own = watchtowerKeyOf(makerWatchtower);
  return backupWatchtowers(primary, own ? [own, ...(backups || [])] : backups || []);
}

/** Whether a contract of this size can pay a watchtower, which a locked term needs. */
export const paysWatchtower = (totalCollateralSats) => Number(bountyForCollateral(totalCollateralSats)) >= WATCHTOWER_MIN_BOUNTY_SATS;

/** Why this user cannot post an order with a locked term, or null. */
export function lockedOrderRefusal({ termSecs, totalCollateralSats, watchtowerPubHex }) {
  if (!isLockedTerm(termSecs)) return "A term that locks the long side is 1 to 3 whole weeks or 1 to 9 whole months";
  if (!watchtowerKeyOf(watchtowerPubHex)) return "A term that locks the long side needs a watchtower: set one in Settings first";
  if (!paysWatchtower(totalCollateralSats)) {
    return "This amount is too small for a term that locks the long side: it cannot pay a watchtower";
  }
  return null;
}

/**
 * Throws unless the coin of the taker is as they say and lives long enough. `coin`: as Arkade has it,
 * `input`: what the taker sent. A contract coin expires with the first of the coins it is made of.
 */
export function checkTakerCoin(coin, input, quote) {
  if (!coin) throw new Error("Arkade does not know your coin; try again in a minute");
  if (coin.isSpent || coin.isSwept || coin.isUnrolled) throw new Error("Your coin cannot be spent on Arkade any more");
  if (Number(coin.value) !== Number(input?.value)) throw new Error("Your coin has another amount on Arkade");
  if (!firstExpiry([coin])) throw new Error("Arkade does not say when your coin expires; try again in a minute");
  if (!outlivesTerm(coin, coinTermSecs(quote))) throw new Error("Your coin expires on Arkade too soon for this term; renew your coins first");
}

/** The v9 contract of a new position, opened at `openedAt`: its scripts and the lock in them. */
export function lockedContract({ quote, quorum, userPubXOnly, lpPubXOnly, serverXOnly, exitDelaySecs, openedAt }) {
  const endsAt = openedAt + Number(quote.termSecs);
  const longLock = {
    longPubHex: longPubHex({ side: quote.side, userPubHex: hex.encode(userPubXOnly), lpPubHex: hex.encode(lpPubXOnly) }),
    endsAt,
    delaySecs: longExitDelaySecs({ endsAt, madeAt: openedAt, exitDelaySecs: Number(exitDelaySecs) }),
  };
  const contract = buildContractScript({
    userPubXOnly,
    lpPubXOnly,
    quorum,
    serverXOnly,
    exitDelaySecs,
    offchainDisputeV5: true,
    blindOracleV6: true,
    manifestV7: true,
    longLock,
  });
  if (!contract.disputeClosure) throw new Error("A term that locks the long side needs oracles");
  return { ...contract, longLock };
}

/**
 * What the maker signs for the new coin `txid`: the dispute manifest, and the refund for after the term.
 * `coins`: the coins the contract is made of, as Arkade has them.
 */
export function lockedOpenPapers({
  positionId,
  txid,
  quote,
  quorum,
  contract,
  openedAt,
  userPubHex,
  lpKey,
  serverXOnly,
  exitDelaySecs,
  watchtowerPubHex,
  watchtowerBackupPubs = [],
  coins,
}) {
  const watchtower = watchtowerKeyOf(watchtowerPubHex);
  if (!watchtower) throw new Error("A term that locks the long side needs a watchtower: set one in Settings first");
  const { contractScript, exitClosure, disputeClosure, longLock } = contract;
  const { endsAt } = longLock;
  const userPubXOnly = hex.decode(userPubHex);
  const currency = String(quote.currency || "USD").toUpperCase();
  const arkScriptHex = (pubKey) =>
    hex.encode(
      new DefaultVtxo.Script({ pubKey, serverPubKey: serverXOnly, csvTimelock: { type: "seconds", value: BigInt(exitDelaySecs) } }).pkScript
    );
  const disputeManifest = buildDisputeManifest({
    contractId: positionId,
    txid,
    currency,
    side: quote.side,
    totalSats: quote.totalCollateralSats,
    notional: quote.notional,
    openedAt,
    fundingBps: quote.fundingRateBpsPerDay,
    userPubHex,
    lpKey,
    contractScript,
    disputeClosure,
    endsAt,
    userArkScriptHex: arkScriptHex(userPubXOnly),
    lpArkScriptHex: arkScriptHex(lpKey.pubXOnly),
    arkServerPubkeyHex: hex.encode(serverXOnly),
    openingFeeBps: quote.openingFeeBps,
    feePayerRole: quote.feePayerRole,
    exitReserveSats: quote.exitReserveSats,
    oracleFeeSats: quote.oracleFeeSats,
    wipeoutThresholdBps: quote.wipeoutThresholdBps,
    watchtowerBounty: bountyTermsOf(
      watchtower,
      quote.totalCollateralSats,
      { expiresAt: firstExpiry(coins), endsAt, openedAt },
      watchtowerBackupPubs
    ),
    longExitDelaySecs: longLock.delaySecs,
  });
  // the taker's app refuses it as well
  if (!(disputeManifest.watchtower_bounty_sats > 0)) throw new Error("This contract cannot pay a watchtower, which a locked term needs");
  const exitSuite = buildRefundSuite({
    vtxoTxid: txid,
    totalCollateralSats: quote.totalCollateralSats,
    notionalUsd: quote.notional,
    openSpotUsd: quote.spotPrice,
    side: quote.side,
    contractScript,
    exitClosure,
    exitDelaySecs,
    userPubXOnly,
    lpKey,
    oraclePubHex: quorum.oracles[0].pubkey,
    oracleEventId: `btc${currency.toLowerCase()}-${endsAt}`,
    watchtowerPubHex: watchtower,
    watchtowerBackupPubs,
    refundLockTime: computeRefundLockTime({ endsAt, watchtowerStartAt: disputeManifest.watchtower_start_at }),
    disputeDelaySecs: lastDisputeDelaySecs(disputeManifest, exitDelaySecs),
    fundingRateBpsPerDay: quote.fundingRateBpsPerDay,
    termSecs: Number(quote.termSecs),
    exitReserveSats: quote.exitReserveSats,
    disputeSpec: buildDisputeSpec(contractScript, disputeClosure, quorum),
  });
  return { disputeManifest, exitSuite };
}

/**
 * What the amount field must say to take `notional` of the order `offer`: a long is entered in sats.
 * Null for an LP's offer, or without a price to turn it into sats.
 */
export function orderAmountInput(offer, notional) {
  if (offer?.makerType !== "p2p" || !(notional > 0)) return null;
  if (offer.takerSide !== "long") return String(notional);
  const sats = Math.round((notional / Number(offer.spotPrice)) * 1e8);
  return sats > 0 && Number.isFinite(sats) ? String(sats) : null;
}

/** Whether this is an LP's offer for a term that locks the long side: priced as an order of a user. */
export const isLpLockedOffer = (offer) => offer?.longLock === true && offer.makerType !== "p2p";

/** Asked before a user who is `side` takes an offer with such a fee, or null. `offer`: as the order book has it. */
export function openFeeText(offer, notionalFiat, symbol = "$", side = offer?.takerSide) {
  const bps = offer?.makerType === "p2p" || isLpLockedOffer(offer) ? sanitizeP2pSpreadBps(offerFeeBps(offer, side)) : 0;
  if (!(bps > P2P_FEE_ASK_BPS)) return null;
  return `${offer.makerType === "p2p" ? "This order" : "This offer"} has an open fee of ${(bps / 100).toFixed(2)}% (about ${symbol}${((Number(notionalFiat) * bps) / 10_000).toFixed(2)}). You pay it to the other side at the start and do not get it back, also when either side closes early.\n\nGo on?`;
}

/** Asked before a long is locked for a term. `termSecs` from now. */
export function lockLongText(termSecs, nowMs = Date.now()) {
  return `You will be long and locked until about ${new Date(nowMs + Number(termSecs) * 1000).toLocaleString()}: you cannot close before that. In rare cases it takes up to a month longer. The other side can close at any time.\n\nGo on?`;
}
