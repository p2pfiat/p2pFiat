import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_P2P_SPREAD_BPS,
  isP2pFeeBps,
  P2P_CLOSE_TTL_MS,
  sanitizeP2pSpreadBps,
  priceP2pQuote,
  isP2pPosition,
  authorizeP2pCloseRequest,
  computeP2pCloseSplit,
  counterpartyPubHex,
  isP2pMaker,
  verifyP2pCloseFinalize,
} from "../web/src/p2p-close.js";
import { checkClosePayout } from "../web/src/settle-check.js";

const HEX_A = "aa".repeat(32); // e.g. Taker Ark & Nostr pubkey
const HEX_B = "bb".repeat(32); // e.g. Maker Ark & Nostr pubkey
const HEX_BAD = "cc".repeat(32); // stranger

function makeP2pPair({ spreadBps = 20, notional = 100, spot = 100_000, takerSide = "short", nowSecs = 1_700_000_000 } = {}) {
  const priced = priceP2pQuote({ side: takerSide, notional, spotPrice: spot, spreadBps });
  const makerSide = takerSide === "long" ? "short" : "long";
  const base = {
    positionId: "p2p-test123",
    status: "open",
    currency: "USD",
    notional,
    notionalUsd: notional,
    openedAt: nowSecs,
    vtxoTxid: "11".repeat(32),
    vtxoVout: 0,
    totalCollateralSats: priced.totalCollateralSats,
    userCollateralSats: priced.userCollateralSats,
    lpCollateralSats: priced.lpCollateralSats,
    spreadBps: priced.spreadBps,
    userPubHex: HEX_A,
    lpPubHex: HEX_B,
    disputeManifest: {
      expires_at_secs: nowSecs + 86_400,
    },
    p2p: true,
  };
  const takerPos = {
    ...base,
    side: takerSide,
    fundingRateBpsPerDay: takerSide === "long" ? -3 : 3,
    lpPubkey: HEX_B, // Taker calls Maker's Nostr pubkey
    lpName: "Maker (P2P)",
  };
  const makerPos = {
    ...base,
    side: makerSide,
    fundingRateBpsPerDay: makerSide === "long" ? -3 : 3,
    lpPubkey: HEX_A, // Maker calls Taker's Nostr pubkey
    lpName: "P2P Match",
  };
  return { takerPos, makerPos, priced };
}

test("sanitizeP2pSpreadBps clamps to MAX_P2P_SPREAD_BPS either way and rejects junk", () => {
  assert.equal(sanitizeP2pSpreadBps(0), 0);
  assert.equal(sanitizeP2pSpreadBps(-10), -10);
  assert.equal(sanitizeP2pSpreadBps(-9999), -MAX_P2P_SPREAD_BPS);
  assert.ok(Object.is(sanitizeP2pSpreadBps(-0.2), 0), "no -0");
  assert.equal(sanitizeP2pSpreadBps("abc"), 0);
  assert.equal(sanitizeP2pSpreadBps(15.4), 15);
  assert.equal(sanitizeP2pSpreadBps(9999), MAX_P2P_SPREAD_BPS);
});

test("priceP2pQuote applies optional open fee symmetrically for Taker Short and Taker Long", () => {
  const zero = priceP2pQuote({ side: "short", notional: 100, spotPrice: 100_000, spreadBps: 0 });
  assert.equal(zero.spreadBps, 0);
  assert.equal(zero.effectiveSpot, 100_000);
  assert.equal(zero.userCollateralSats, 100_000);
  assert.equal(zero.totalCollateralSats, 200_000);
  assert.equal(zero.liquidationPrice, 0);

  const shortFee = priceP2pQuote({ side: "short", notional: 100, spotPrice: 100_000, spreadBps: 20 });
  assert.equal(shortFee.effectiveSpot, 99_800);
  assert.equal(shortFee.userCollateralSats, 100_200);
  assert.equal(shortFee.totalCollateralSats, 200_400);

  const longFee = priceP2pQuote({ side: "long", notional: 100, spotPrice: 100_000, spreadBps: 20 });
  assert.equal(longFee.effectiveSpot, 100_200);
  assert.equal(longFee.userCollateralSats, 99_800);
  assert.equal(longFee.liquidationPrice, 50_100);
});

test("the short pays the long the same way, whoever placed the order", () => {
  // a maker who is short pays the taker, a taker who is short pays the maker: one entry price
  const [byMaker, byTaker] = [{ side: "long", spreadBps: -88 }, { side: "short", spreadBps: 88 }].map((o) => priceP2pQuote({ notional: 100, spotPrice: 100_000, ...o }));
  assert.equal(byMaker.effectiveSpot, 99_120);
  for (const k of ["effectiveSpot", "userCollateralSats", "lpCollateralSats", "totalCollateralSats"]) assert.equal(byMaker[k], byTaker[k], k);
});

test("a maker only pays a long who is locked", () => {
  const locked = { takerSide: "long", longLock: true };
  for (const bps of [-500, -1, 0, 1, 500]) assert.equal(isP2pFeeBps(bps, locked), true, String(bps));
  for (const bps of [-501, 501, 0.5, NaN, undefined, "10"]) assert.equal(isP2pFeeBps(bps, locked), false, String(bps));
  for (const o of [undefined, {}, { takerSide: "long" }, { takerSide: "long", longLock: "yes" }, { takerSide: "short", longLock: true }]) {
    assert.equal(isP2pFeeBps(-1, o), false, JSON.stringify(o));
    assert.equal(isP2pFeeBps(500, o), true);
  }
});

test("authorizeP2pCloseRequest accepts both directions and blocks unauthorized/non-P2P/exiting requests", () => {
  const { takerPos, makerPos } = makeP2pPair();

  // Taker asks Maker to close
  const asMaker = authorizeP2pCloseRequest({ pos: makerPos, senderPubkey: HEX_A, myArkPubHex: HEX_B });
  assert.equal(asMaker.peerArkPubHex, HEX_A);

  // Maker asks Taker to close
  const asTaker = authorizeP2pCloseRequest({ pos: takerPos, senderPubkey: HEX_B, myArkPubHex: HEX_A });
  assert.equal(asTaker.peerArkPubHex, HEX_B);

  // Unauthorized sender
  assert.throws(() => authorizeP2pCloseRequest({ pos: makerPos, senderPubkey: HEX_BAD, myArkPubHex: HEX_B }), /Unauthorized/);
  // Closed position
  assert.throws(() => authorizeP2pCloseRequest({ pos: { ...makerPos, status: "closed" }, senderPubkey: HEX_A, myArkPubHex: HEX_B }), /closed/);
  // Forced exit / onchain
  assert.throws(() => authorizeP2pCloseRequest({ pos: { ...makerPos, onchain: true }, senderPubkey: HEX_A, myArkPubHex: HEX_B }), /forced exit/);
  // Non-P2P position
  assert.throws(() => authorizeP2pCloseRequest({ pos: { ...makerPos, p2p: false, lpName: "LP-Home" }, senderPubkey: HEX_A, myArkPubHex: HEX_B }), /not a P2P/);
  assert.equal(isP2pPosition(makerPos), true);
  assert.equal(isP2pPosition({ lpName: "LP-Home" }), false);
});

test("each app knows which side of a P2P contract it is, and who the other is", () => {
  const { takerPos, makerPos } = makeP2pPair();
  assert.equal(isP2pMaker(makerPos, HEX_B), true);
  assert.equal(isP2pMaker(takerPos, HEX_A), false);
  assert.equal(isP2pMaker({ ...makerPos, p2p: false, lpName: "LP-Home" }, HEX_B), false);
  assert.equal(isP2pMaker(makerPos, ""), false);
  assert.equal(counterpartyPubHex(makerPos, HEX_B), HEX_A);
  assert.equal(counterpartyPubHex(takerPos, HEX_A), HEX_B);
});

test("on Bitcoin only a close on Bitcoin is answered, and none during a forced exit", () => {
  const { makerPos } = makeP2pPair();
  const ask = (patch, onBitcoin) => authorizeP2pCloseRequest({ pos: { ...makerPos, ...patch }, senderPubkey: HEX_A, myArkPubHex: HEX_B, onBitcoin });
  assert.equal(ask({ onchain: true }, true).peerArkPubHex, HEX_A);
  assert.throws(() => ask({ onchain: true }, false), /forced exit/);
  for (const patch of [{ pendingDispute: {} }, { disputeBroadcastTxid: "ab".repeat(32) }]) assert.throws(() => ask({ onchain: true, ...patch }, true), /forced exit/);
});

test("computeP2pCloseSplit conserves total collateral and passes Requester checkClosePayout", () => {
  const nowSecs = 1_700_000_000;
  for (const takerSide of ["short", "long"]) {
    const { takerPos, makerPos, priced } = makeP2pPair({ spreadBps: 25, notional: 100, spot: 100_000, takerSide, nowSecs });
    const later = nowSecs + 43_200; // 12h later
    const closeSpot = 105_000;

    // 1. Instant close compensation check (at t=0, same spot): Maker captures the 25 bps open fee
    const instant = computeP2pCloseSplit({ pos: makerPos, closeSpot: 100_000, nowSecs });
    assert.equal(instant.requesterPayout + instant.responderPayout, BigInt(priced.totalCollateralSats));
    assert.ok(instant.responderPayout > instant.requesterPayout);

    // 2. Taker asks Maker -> Responder = Maker, Requester = Taker
    const split = computeP2pCloseSplit({ pos: makerPos, closeSpot, nowSecs: later });
    assert.equal(split.requesterPayout + split.responderPayout, BigInt(priced.totalCollateralSats));
    // Must pass Taker's strict checkClosePayout!
    checkClosePayout(takerPos, { spot: closeSpot, payoutSats: Number(split.requesterPayout), nowSecs: later });

    // 3. Maker asks Taker -> Responder = Taker, Requester = Maker
    const revSplit = computeP2pCloseSplit({ pos: takerPos, closeSpot, nowSecs: later });
    assert.equal(revSplit.requesterPayout + revSplit.responderPayout, BigInt(priced.totalCollateralSats));
    checkClosePayout(makerPos, { spot: closeSpot, payoutSats: Number(revSplit.requesterPayout), nowSecs: later });
  }
});

test("verifyP2pCloseFinalize blocks expiry, wrong sender, tx substitution, and stale VTXO replay", () => {
  const { makerPos } = makeP2pPair();
  const baseMs = 1_700_000_000_000;
  const pend = {
    positionId: makerPos.positionId,
    senderPubkey: HEX_A,
    vtxoTxid: makerPos.vtxoTxid,
    arkTxid: "99".repeat(32),
    createdAtMs: baseMs,
  };

  assert.equal(
    verifyP2pCloseFinalize({ pend, pos: makerPos, senderPubkey: HEX_A, signedTxid: pend.arkTxid, nowMs: baseMs + 5_000 }),
    true
  );
  assert.throws(
    () => verifyP2pCloseFinalize({ pend, pos: makerPos, senderPubkey: HEX_A, signedTxid: pend.arkTxid, nowMs: baseMs + P2P_CLOSE_TTL_MS + 1 }),
    /expired/i
  );
  assert.throws(
    () => verifyP2pCloseFinalize({ pend, pos: makerPos, senderPubkey: HEX_BAD, signedTxid: pend.arkTxid, nowMs: baseMs + 1000 }),
    /Unauthorized/
  );
  assert.throws(
    () => verifyP2pCloseFinalize({ pend, pos: makerPos, senderPubkey: HEX_A, signedTxid: "77".repeat(32), nowMs: baseMs + 1000 }),
    /does not match/
  );
  assert.throws(
    () => verifyP2pCloseFinalize({ pend, pos: { ...makerPos, vtxoTxid: "88".repeat(32) }, senderPubkey: HEX_A, signedTxid: pend.arkTxid, nowMs: baseMs + 1000 }),
    /VTXO changed/
  );
});
