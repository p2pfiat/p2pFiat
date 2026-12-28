/**
 * Unit tests for LP `positions` RPC filtering (`filterPositionsQuery`) and
 * browser wallet recovery merge (`mergeRecoveredLpPositions`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { filterPositionsQuery, pagePositions, POSITIONS_PAGE_MAX_BYTES, rpcResultToSend, sumSpendableVtxos } from "../src/lp.mjs";
import { wrapGift } from "../src/nip17.mjs";
import { randomEvenKey } from "../src/crypto.mjs";
import {
  mergeRecoveredLpPositions,
  lpCoinPatch,
  buildPendingPosition,
  reconcilePendingPosition,
} from "../web/src/position-sync.js";

const USER_A = "aa".repeat(32);
const USER_B = "bb".repeat(32);
const LP_PUB = "cc".repeat(32);
const TX_1 = "11".repeat(32);
const TX_2 = "22".repeat(32);
const TX_3 = "33".repeat(32);

test("filterPositionsQuery filters by userPubHex, positionId, vtxoTxid, status, and limit", () => {
  const all = [
    { positionId: "pos-1", userPubHex: USER_A, status: "open", vtxoTxid: TX_1, openedAt: 100 },
    { positionId: "pos-2", userPubHex: USER_A, status: "closed", vtxoTxid: TX_2, openedAt: 200 },
    { positionId: "pos-3", userPubHex: USER_B, status: "open", vtxoTxid: TX_3, openedAt: 300 },
  ];

  assert.deepEqual(
    filterPositionsQuery(all, { userPubHex: USER_A.toUpperCase(), status: "open" }).map((p) => p.positionId),
    ["pos-1"]
  );
  assert.deepEqual(
    filterPositionsQuery(all, { userPubHex: USER_A }).map((p) => p.positionId),
    ["pos-2", "pos-1"]
  );
  assert.deepEqual(
    filterPositionsQuery(all, { positionId: "pos-3" }).map((p) => p.positionId),
    ["pos-3"]
  );
  assert.deepEqual(
    filterPositionsQuery(all, { vtxoTxid: TX_1.toUpperCase() }).map((p) => p.positionId),
    ["pos-1"]
  );
  assert.deepEqual(
    filterPositionsQuery(all, { limit: 1 }).map((p) => p.positionId),
    ["pos-3"]
  );
});

test("mergeRecoveredLpPositions enforces account isolation, preserves local state, and recovers missing open positions", () => {
  const local = {
    "pos-existing": {
      positionId: "pos-existing",
      status: "open",
      userPubHex: USER_A,
      vtxoTxid: TX_1,
      totalCollateralSats: 20_000,
      autoRoll: true,
      exitSuite: { localOnly: true },
    },
  };
  const remote = [
    // Already exists locally -> must NOT overwrite local autoRoll/exitSuite
    {
      positionId: "pos-existing",
      status: "open",
      userPubHex: USER_A,
      vtxoTxid: TX_1,
      totalCollateralSats: 20_000,
    },
    // Missing open position for USER_A -> MUST be recovered
    {
      positionId: "pos-missing",
      status: "open",
      userPubHex: USER_A,
      vtxoTxid: TX_2,
      totalCollateralSats: 13_460,
      notionalUsd: 4,
    },
    // Different user -> MUST be rejected (strict account isolation)
    {
      positionId: "pos-other-user",
      status: "open",
      userPubHex: USER_B,
      vtxoTxid: TX_3,
      totalCollateralSats: 50_000,
    },
    // Closed position -> ignored
    {
      positionId: "pos-closed",
      status: "closed",
      userPubHex: USER_A,
      vtxoTxid: TX_3,
      totalCollateralSats: 10_000,
    },
    // Malformed txid -> rejected
    {
      positionId: "pos-bad-tx",
      status: "open",
      userPubHex: USER_A,
      vtxoTxid: "not-hex",
      totalCollateralSats: 10_000,
    },
  ];

  const { merged, recoveredCount, recoveredIds } = mergeRecoveredLpPositions(local, remote, {
    userPubHex: USER_A,
    target: { url: "", pubkey: LP_PUB, lpName: "LP-Home", preferNip17: true },
  });

  assert.equal(recoveredCount, 1);
  assert.deepEqual(recoveredIds, ["pos-missing"]);
  assert.equal(merged["pos-existing"].autoRoll, true, "existing local autoRoll must be preserved");
  assert.deepEqual(merged["pos-existing"].exitSuite, { localOnly: true });
  assert.equal(merged["pos-missing"].lpPubkey, LP_PUB);
  assert.equal(merged["pos-missing"].lpName, "LP-Home");
  assert.equal(merged["pos-missing"].lpTransport, "nostr-nip17");
  assert.equal(merged["pos-other-user"], undefined, "other user's position must never be merged");
  assert.equal(merged["pos-closed"], undefined);
  assert.equal(merged["pos-bad-tx"], undefined);
});

test("buildPendingPosition & reconcilePendingPosition promote confirmed Arkade VTXOs without LP and drop stale ones", () => {
  const now = 1_800_000_000;
  const pending = buildPendingPosition({
    prop: {
      positionId: "pos-pending-1",
      openedAt: now,
      lpPubHex: LP_PUB,
      contractPkScriptHex: "5120" + "dd".repeat(32),
      settleScriptHex: "aa",
      exitScriptHex: "bb",
    },
    quote: {
      side: "short",
      currency: "USD",
      pair: "BTC-USD",
      notional: 4,
      spotPrice: 60_000,
      spreadBps: 1,
      termSecs: 3600,
      fundingRateBpsPerDay: 0.27,
      userCollateralSats: 6730,
      lpCollateralSats: 6730,
      totalCollateralSats: 13460,
    },
    arkTxId: TX_2,
    userPubHex: USER_A,
    target: { url: "", pubkey: LP_PUB, lpName: "LP-Home", preferNip17: true },
    nowSecs: now,
  });

  assert.equal(pending.status, "pending");
  assert.equal(pending.vtxoTxid, TX_2);
  assert.equal(pending.termSecs, 3600);

  // 1. Not yet on Arkade and within window -> keep-pending
  const wait = reconcilePendingPosition(pending, { vtxoExistsOnArkade: false, nowSecs: now + 60 });
  assert.equal(wait.action, "keep-pending");
  assert.equal(wait.position.status, "pending");

  // 2. Confirmed on Arkade indexer -> promote to open (LP-independent!)
  const promoted = reconcilePendingPosition(pending, { vtxoExistsOnArkade: true, nowSecs: now + 15 });
  assert.equal(promoted.action, "promote");
  assert.equal(promoted.position.status, "open");
  assert.equal("pendingSince" in promoted.position, false);
  assert.equal(promoted.position.vtxoTxid, TX_2);

  // 3. Not on Arkade after >10 min -> drop stale pending record
  const dropped = reconcilePendingPosition(pending, { vtxoExistsOnArkade: false, nowSecs: now + 601 });
  assert.equal(dropped.action, "drop");
  assert.equal(dropped.position, null);
});

test("sumSpendableVtxos counts settled and preconfirmed VTXOs while excluding spent/swept", () => {
  const bal = sumSpendableVtxos([
    { value: 25_000, virtualStatus: { state: "settled" } },
    { value: 16_942, virtualStatus: { state: "preconfirmed" } },
    { value: 50_000, isSpent: true, virtualStatus: { state: "settled" } },
    { value: 10_000, virtualStatus: { state: "swept" } },
    { value: 5_000, virtualStatus: { state: "spent" } },
  ]);
  assert.deepEqual(bal, { available: 41_942, settled: 25_000, preconfirmed: 16_942 });
});

test("positions replies are paged so each page fits one NIP-17 message", () => {
  // 19 open positions of ~5 KB each (taptree, manifest, scripts): ~98 KB in one reply, which
  // NIP-44 (max 65,535 bytes) cannot encrypt.
  const big = Array.from({ length: 19 }, (_, i) => ({
    positionId: `pos-big-${i}`,
    userPubHex: USER_A,
    status: "open",
    openedAt: 1_800_000_000 + i,
    contractTapTreeHex: "ab".repeat(2_400),
    disputeManifest: { dispute_leaf_hashes_hex: Array.from({ length: 10 }, () => "cd".repeat(32)) },
  }));
  const lp = randomEvenKey();
  const user = randomEvenKey();
  assert.throws(
    () => wrapGift(lp, user.pubHex, JSON.stringify({ ok: true, result: { positions: big } })),
    /invalid plaintext length/,
    "the unpaged reply is too large for NIP-44"
  );

  const list = filterPositionsQuery(big, { userPubHex: USER_A, status: "open" });
  const seen = [];
  let offset = 0;
  for (let n = 0; n < 50; n++) {
    const page = pagePositions(list, { offset });
    assert.ok(JSON.stringify(page.positions).length <= POSITIONS_PAGE_MAX_BYTES);
    assert.equal(page.total, 19);
    // each page, wrapped as a real NIP-17 reply, can be encrypted
    wrapGift(lp, user.pubHex, JSON.stringify({ type: "p2pfiat-rpc-res", reqId: "r", ok: true, result: page }));
    seen.push(...page.positions.map((p) => p.positionId));
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.deepEqual(seen, list.map((p) => p.positionId), "all pages together return every position once");
  assert.ok(seen.length === 19);

  // a single position larger than a page is still returned (alone), never an endless loop
  const huge = [{ positionId: "huge", blob: "x".repeat(POSITIONS_PAGE_MAX_BYTES + 10) }, { positionId: "next" }];
  const p1 = pagePositions(huge, { offset: 0 });
  assert.deepEqual(p1.positions.map((p) => p.positionId), ["huge"]);
  assert.equal(p1.nextOffset, 1);
  assert.deepEqual(pagePositions(huge, { offset: 1 }), { positions: [{ positionId: "next" }], total: 2, nextOffset: null });
  assert.deepEqual(pagePositions([], {}), { positions: [], total: 0, nextOffset: null });

  // the LP's own exit cache is not sent and does not count towards the page size
  const cached = ["a", "b"].map((positionId) => ({ positionId, unrollCache: { psbtsByTxid: { t: "x".repeat(POSITIONS_PAGE_MAX_BYTES) } } }));
  assert.deepEqual(pagePositions(cached, {}), { positions: [{ positionId: "a" }, { positionId: "b" }], total: 2, nextOffset: null });
  assert.ok(cached[0].unrollCache, "the LP's record itself is not changed");
  // nor in a reply that is a position, such as that of a roll or close
  assert.deepEqual(rpcResultToSend(cached[0]), { positionId: "a" });
  assert.deepEqual(rpcResultToSend({ ok: true }), { ok: true });
  assert.equal(rpcResultToSend(null), null);
});

test("LP applies a submitted tx's position change only after Arkade finalized it", async () => {
  const { queuePendingFinalize, applyPendingFinalize } = await import("../src/lp.mjs");
  // open: stored as "submitted" right after submitTx, with the signed checkpoints
  const d = { positions: { "pos-x": { positionId: "pos-x", status: "submitted", vtxoTxid: "aa" } } };
  queuePendingFinalize(d, "aa", { kind: "open", positionId: "pos-x", checkpoints: ["ck0", "ck1"], patch: { status: "open" } }, 100);
  assert.equal(d.positions["pos-x"].status, "submitted", "not open before finalize");
  assert.deepEqual(d.pendingFinalizes.aa.checkpoints, ["ck0", "ck1"], "checkpoints kept for retries");
  // survives a restart: the store is plain JSON
  const reloaded = JSON.parse(JSON.stringify(d));
  assert.equal(applyPendingFinalize(reloaded, "aa").status, "open");
  assert.equal(reloaded.pendingFinalizes.aa, undefined, "record dropped once final");
  assert.equal(applyPendingFinalize(reloaded, "aa"), null, "applying twice is a no-op");

  // close: the position stays open until the close tx is final
  const c = { positions: { "pos-y": { positionId: "pos-y", status: "open" } } };
  queuePendingFinalize(c, "bb", { kind: "close", positionId: "pos-y", checkpoints: ["ck"], patch: { status: "closed", closeTxid: "bb" } });
  assert.equal(c.positions["pos-y"].status, "open");
  applyPendingFinalize(c, "bb");
  assert.equal(c.positions["pos-y"].status, "closed");
  assert.equal(c.positions["pos-y"].closeTxid, "bb");
});

test("a pending lock is held by Arkade only when its own tx spent the coin", async () => {
  const { spentByTx } = await import("../web/src/position-sync.js");
  const tx = "7052eb0d9487c9565b742c272cc150a84bd92d4d952f3875e9a4e6c673f553ae";
  assert.equal(spentByTx({ isSpent: true, arkTxId: tx.toUpperCase() }, tx), true);
  // the coin went to another (concurrent) lock: this one was never submitted -> not held
  assert.equal(spentByTx({ isSpent: true, arkTxId: "ab".repeat(32) }, tx), false);
  assert.equal(spentByTx({ isSpent: true }, tx), false);
  assert.equal(spentByTx({ isSpent: true, arkTxId: tx }, ""), false);
});

test("lpCoinPatch: what makes the LP's coin one to take over", () => {
  const local = {
    positionId: "pos-1", status: "open", userPubHex: USER_A, lpPubHex: LP_PUB, vtxoTxid: TX_1, vtxoVout: 0,
    autoRoll: true, lpUrl: "http://lp", contractPkScriptHex: "51201111", totalCollateralSats: 10_000,
  };
  const manifest = {
    vtxo_outpoint: `${TX_2}:0`, user_pubkey_hex: USER_A, lp_pubkey_hex: LP_PUB, vtxo_pk_script_hex: "51202222",
    total_collateral_sats: 10_000, dispute_script_hex: "abcd", user_manifest_sig_hex: "us", lp_manifest_sig_hex: "ls",
    notional_fiat: 5.01, funding_rate_bps_per_day: 3, opened_at: 2_000, ends_at: 88_400,
  };
  const remote = {
    ...local, autoRoll: false, lpUrl: "http://elsewhere", vtxoTxid: TX_2, contractPkScriptHex: "51202222",
    disputeScriptHex: "abcd", disputeManifest: manifest, renewCount: 1,
  };
  const sigValid = (_m, sig, pub) => (sig === "us" && pub === USER_A) || (sig === "ls" && pub === LP_PUB);
  const check = (l, r) => lpCoinPatch(l, r, { userPubHex: USER_A, sigValid });

  // the terms beside the manifest do not count
  const { patch } = check(local, { ...remote, notional: 0.01, carriedInterestUsd: -99, fundingRateBpsPerDay: -50_000 });
  assert.equal(patch.notional, 5.01);
  assert.equal(patch.carriedInterestUsd, 0);
  assert.equal(patch.fundingRateBpsPerDay, 3);
  assert.equal(patch.termSecs, 86_400);
  assert.equal(patch.lastRolledAt, 2_000);
  // an amount this app knows stays: what the manifest has on top of it is carried interest
  const known = check({ ...local, notional: 5 }, { ...remote, notional: 0.01 }).patch;
  assert.equal(known.notional, 5);
  assert.equal(known.carriedInterestUsd, 0.01);
  assert.equal(patch.vtxoTxid, TX_2);
  assert.equal(patch.prevVtxoTxid, TX_1);
  assert.equal(patch.renewCount, 1);
  assert.equal(patch.contractPkScriptHex, "51202222");
  assert.equal("autoRoll" in patch || "lpUrl" in patch || "status" in patch, false, "local settings stay");

  const why = (l, r) => check(l, r).why;
  assert.match(why(local, { ...remote, vtxoTxid: TX_1, disputeManifest: { ...manifest, vtxo_outpoint: `${TX_1}:0` } }), /same coin/);
  assert.match(why(local, { ...remote, status: "closed" }), /not open at the LP/);
  assert.match(why({ ...local, status: "closed" }, remote), /not open here/);
  assert.match(why(local, { ...remote, userPubHex: USER_B }), /another user/);
  assert.match(why({ ...local, pendingRenew: { at: 1 } }, remote), /in flight/);
  assert.match(why({ ...local, pendingClose: { at: 1 } }, remote), /in flight/);
  assert.match(why({ ...local, onchain: true }, remote), /in flight/);
  assert.match(why(local, { ...remote, vtxoTxid: "33".repeat(32) }), /another coin/);
  assert.match(why({ ...local, lpPubHex: "dd".repeat(32) }, remote), /other parties/);
  assert.match(why(local, { ...remote, disputeManifest: { ...manifest, user_manifest_sig_hex: "x" } }), /this wallet's signature/);
  assert.match(why(local, { ...remote, disputeManifest: { ...manifest, lp_manifest_sig_hex: "x" } }), /LP's signature/);
  assert.match(why(local, { ...remote, contractPkScriptHex: "51203333" }), /contract script/);
  assert.match(why(local, { ...remote, totalCollateralSats: 10_001 }), /amount/);
  assert.match(why(local, { ...remote, disputeScriptHex: "ffff" }), /dispute leaf/);
  assert.match(why(local, { ...remote, disputeManifest: undefined }), /another coin/);

  const localFull = { ...local, side: "short", currency: "USD", openedAt: 1_800_000_000 };
  const manifestFull = { ...manifest, side: "short", currency: "USD", opened_at: 1_800_000_100 };
  const remoteFull = { ...remote, side: "short", currency: "USD", disputeManifest: manifestFull };
  assert.equal(check(localFull, remoteFull).patch.vtxoTxid, TX_2);
  assert.match(why(localFull, { ...remoteFull, disputeManifest: { ...manifestFull, side: "long" } }), /another side/);
  assert.match(why(localFull, { ...remoteFull, disputeManifest: { ...manifestFull, currency: "EUR" } }), /another currency/);
  assert.match(why(localFull, { ...remoteFull, disputeManifest: { ...manifestFull, opened_at: 1_799_999_999 } }), /older than the local coin/);
});
