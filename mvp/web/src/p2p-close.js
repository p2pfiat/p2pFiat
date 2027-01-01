// Pure helpers for P2P Open Fee (spreadBps) pricing and trustless NIP-17 cooperative early close.
// DOM-free so all pricing, authorization, split math, and replay guards are unit-tested in Node.

import { accruedFiat, userEquitySats } from "./settle-check.js";

export const MAX_P2P_SPREAD_BPS = 500;
export const P2P_CLOSE_TTL_MS = 90_000;
const DUST_SATS = 350n;

/**
 * The open fee of a P2P order as whole bps, at most `MAX_P2P_SPREAD_BPS` either way. The taker pays it
 * to the maker; below zero the maker pays it to the taker.
 */
export function sanitizeP2pSpreadBps(spreadBps) {
  const n = Number(spreadBps);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-MAX_P2P_SPREAD_BPS, Math.min(MAX_P2P_SPREAD_BPS, Math.round(n))) + 0; // + 0: no "-0"
}

/** Kept by each side of a locked P2P contract for the costs of a forced exit; paid back at a normal close. */
export const P2P_EXIT_RESERVE_BPS = 200;
/**
 * Whether `bps` is an open fee that an order between users can have. A maker only pays the taker for
 * being locked: a long who takes the fee and can close at once would be paid for nothing.
 */
export function isP2pFeeBps(bps, { takerSide, longLock = false } = {}) {
  if (!Number.isInteger(bps) || Math.abs(bps) > MAX_P2P_SPREAD_BPS) return false;
  return bps >= 0 || (longLock === true && takerSide === "long");
}
/** An order, of a user or an LP, has one side and its own amounts; any other offer of an LP is for both sides. */
export const isOrder = (offer) => offer?.makerType === "p2p" || Boolean(offer?.orderId);
/**
 * The open fee that a taker who is `side` pays for this offer; below zero the taker gets it. An LP
 * takes both sides, so for a term that locks the long side its offer says what the short gives the
 * long (`lockFeeBps`).
 */
export function offerFeeBps(offer, side) {
  const fee = Number(offer?.spreadBps || 0);
  if (offer?.makerType === "p2p") return fee;
  const lockFee = Number(offer?.lockFeeBps || 0);
  return fee + (side === "long" ? -lockFee : lockFee) + 0;
}
/**
 * What a taker who is `side` gets per day from an offer that states `bps`; below zero they pay it. An LP
 * states what the short side gets, another user what they get themselves.
 */
export const offerRateBps = (bps, { p2p, side }) => (p2p || side === "long" ? 0 - Number(bps) : Number(bps));
/** An order with a higher open fee than this (0.5%) is only taken after the user agreed to the fee. */
export const P2P_FEE_ASK_BPS = 50;

/**
 * Computes P2P quote collateral & effective entry price given taker `side`, `notional`,
 * `spotPrice`, and optional Open Fee (`spreadBps`, see `sanitizeP2pSpreadBps`). The fee is in the entry
 * price: a long who gets one enters below the spot price, a long who pays one above it.
 */
export function priceP2pQuote({ side = "short", notional, spotPrice, spreadBps = 0 }) {
  const takerSide = side === "long" ? "long" : "short";
  const cleanSpread = sanitizeP2pSpreadBps(spreadBps);
  const spot = Number(spotPrice || 0);
  const amt = Number(notional || 0);
  if (!(spot > 0)) throw new Error("Spot price must be positive");
  if (!(amt > 0)) throw new Error("Notional must be positive");

  const effectiveSpot =
    takerSide === "long"
      ? Math.round(spot * (1 + cleanSpread / 10_000))
      : Math.round(spot * (1 - cleanSpread / 10_000));
  const collatSats = Math.max(1_000, Math.round((amt / effectiveSpot) * 1e8));
  const liquidationPrice = takerSide === "long" ? Math.round(effectiveSpot * 0.5) : 0;

  return {
    spreadBps: cleanSpread,
    effectiveSpot,
    userCollateralSats: collatSats,
    lpCollateralSats: collatSats,
    totalCollateralSats: collatSats * 2,
    liquidationPrice,
  };
}

/** Returns true if a local position record belongs to a peer-to-peer match. */
export function isP2pPosition(pos) {
  if (!pos || typeof pos !== "object") return false;
  if (typeof pos.p2p === "boolean") return pos.p2p;
  return /\(P2P\)$|^P2P (Peer|Match)$/.test(String(pos.lpName || "").trim());
}

/**
 * True when this wallet (`myArkPubHex`) posted the order that `pos` came from. The maker has the LP's
 * place in the contract: the taker's app starts a renewal, the maker's app answers it.
 */
export function isP2pMaker(pos, myArkPubHex) {
  const me = String(myArkPubHex || "").trim().toLowerCase();
  const is = (k) => String(k || "").trim().toLowerCase() === me;
  return Boolean(me) && isP2pPosition(pos) && is(pos.lpPubHex) && !is(pos.userPubHex);
}

/** The other party's contract key, whichever side this wallet is on. */
export function counterpartyPubHex(pos, myArkPubHex) {
  return String((isP2pMaker(pos, myArkPubHex) ? pos.userPubHex : pos.lpPubHex || pos.lpPubkey) || "").trim().toLowerCase();
}

/**
 * Validates that an incoming `close/propose` NIP-17 request targets an open, cooperative P2P
 * position and comes from the recorded counterparty Nostr pubkey. `onBitcoin`: the request is about
 * a contract coin that is on Bitcoin, or on its way there.
 */
export function authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex, onBitcoin = false }) {
  if (!pos) throw new Error("Unknown positionId");
  if (pos.status !== "open") throw new Error(`Position is ${pos.status}`);
  if (!isP2pPosition(pos)) throw new Error("Position is not a P2P contract");
  if (pos.pendingDispute || pos.disputeBroadcastTxid || (pos.onchain && !onBitcoin)) {
    throw new Error(`Position is in a forced exit and cannot be closed ${onBitcoin ? "together" : "offchain"}`);
  }
  const cleanSender = String(senderPubkey || "").trim().toLowerCase();
  const expectedPeerNostr = String(pos.lpPubkey || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanSender) || cleanSender !== expectedPeerNostr) {
    throw new Error("Unauthorized P2P close sender");
  }
  const cleanMyArk = String(myArkPubHex || "").trim().toLowerCase();
  const userArk = String(pos.userPubHex || "").trim().toLowerCase();
  const lpArk = String(pos.lpPubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanMyArk) || (cleanMyArk !== userArk && cleanMyArk !== lpArk)) {
    throw new Error("This wallet is not a party to that P2P contract");
  }
  const peerArkPubHex = cleanMyArk === userArk ? lpArk : userArk;
  if (!/^[0-9a-f]{64}$/.test(peerArkPubHex)) {
    throw new Error("Missing counterparty Arkade pubkey on P2P contract");
  }
  return { peerArkPubHex, myArkPubHex: cleanMyArk };
}

/**
 * Computes exact offchain close split (Output 0 -> Requester, Output 1 -> Responder) from the
 * Responder's own verified position record at `closeSpot`.
 */
export function computeP2pCloseSplit({
  pos,
  closeSpot,
  nowSecs = Math.floor(Date.now() / 1000),
}) {
  const spot = Number(closeSpot);
  if (!(spot > 0)) throw new Error("Invalid close spot price");
  const total = BigInt(pos?.totalCollateralSats || 0);
  if (total <= DUST_SATS * 2n) throw new Error("Contract total collateral too small to split");

  const responderPayout = BigInt(userEquitySats(pos, spot, nowSecs));
  const requesterPayout = total - responderPayout;
  if (requesterPayout < DUST_SATS || responderPayout < DUST_SATS) {
    throw new Error("Close split falls below Arkade dust floor");
  }
  const accruedInterestUsd = accruedFiat(pos, nowSecs);
  return { requesterPayout, responderPayout, accruedInterestUsd };
}

/**
 * Verifies a `close/finalize` request against the stored pending close proposal to prevent
 * expiry, sender spoofing, tx substitution, or stale VTXO replay.
 */
export function verifyP2pCloseFinalize({
  pend,
  pos,
  senderPubkey,
  signedTxid,
  nowMs = Date.now(),
  ttlMs = P2P_CLOSE_TTL_MS,
}) {
  if (!pend) throw new Error("Unknown or already finalized P2P close proposal");
  if (nowMs - Number(pend.createdAtMs || 0) > ttlMs) {
    throw new Error("P2P close proposal expired");
  }
  const cleanSender = String(senderPubkey || "").trim().toLowerCase();
  if (cleanSender !== String(pend.senderPubkey || "").toLowerCase()) {
    throw new Error("Unauthorized P2P close finalize sender");
  }
  if (!signedTxid || signedTxid !== pend.arkTxid) {
    throw new Error("Signed close transaction does not match proposed transaction");
  }
  if (!pos || pos.status !== "open") {
    throw new Error("Position is no longer open");
  }
  if (pos.vtxoTxid !== pend.vtxoTxid) {
    throw new Error("Position VTXO changed since close proposal");
  }
  return true;
}
