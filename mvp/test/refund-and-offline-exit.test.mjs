import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { Transaction, Unroll } from "@arkade-os/sdk";
import { keyFromHex, randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import {
  buildDlcContractScript,
  buildDisputeManifest,
  buildDisputeSpec,
  buildLpExitSuite,
} from "../src/contract.mjs";
import { computeDisputeManifestHash } from "../web/src/dispute-manifest.js";
import {
  DEFAULT_REFUND_MINER_FEE_SATS,
  MAX_CLOCK_SKEW_SECS,
  MAX_REFUND_MINER_FEE_SATS,
  REFUND_GRACE_SECS,
  checkQuote,
  checkRefundTx,
  computeRefundLockTime,
  computeRefundMinerFeeSats,
  computeRefundSplit,
  payoutScriptHex,
  refundDelaySecs,
  refundSequence,
  refundSigValid,
} from "../web/src/contract-check.js";
import {
  DISPUTE_MINER_FEE_SATS,
  MAX_DISPUTE_MINER_FEE_SATS,
  buildDisputeTx,
  computeDisputeMinerFeeSats,
} from "../web/src/dispute-exit.js";
import { csvMaturityStatus, evaluatePositionExitPolicy } from "../web/src/l1-exit.js";
import { finalizeRefundTx } from "../web/src/l1-close.js";
import { SETTLE_MAX_DRIFT_PCT, checkSpotDrift } from "../web/src/settle-check.js";
import {
  DEFAULT_PRICE_TOLERANCE_PCT,
  MAX_PRICE_TOLERANCE_PCT,
  effectiveSpotDriftPct,
} from "../web/src/price-negotiation.js";
import {
  createCachedUnrollRepo,
  createForcedExits,
  fetchUnrollCacheEntry,
  ORACLE_GIVE_UP_SECS,
} from "../src/lp-exit.mjs";

const HOUR = 3_600;
const DAY = 24 * HOUR;
const NOW = 1_796_000_000;

const user = randomEvenKey();
const lpKey = randomEvenKey();
const server = randomEvenKey();
const wtKey = randomEvenKey();
const thief = randomEvenKey();
const oracleKeys = [1, 2, 3].map((i) => keyFromHex(String(i).repeat(64)));
const quorum = {
  threshold: 2,
  oracles: oracleKeys.map((k, i) => ({ name: `O${i + 1}`, pubkey: k.pubHex })),
};
const EXIT_DELAY = 2048n;
const { vtxoScript, exitClosure, disputeClosure } = buildDlcContractScript(
  user.pubXOnly,
  lpKey.pubXOnly,
  server.pubXOnly,
  EXIT_DELAY,
  quorum,
  { partyLeaves: true, offchainDisputeV5: true, blindOracleV6: true }
);
const TXID = "ab".repeat(32);

function makeStore(initialPositions = {}) {
  const data = { positions: structuredClone(initialPositions), quotes: {}, pendingFinalizes: {} };
  return {
    read: () => data,
    update: (fn) => fn(data),
  };
}

test("0.5% default price tolerance blocks shading while keeping 2% explicit override ceiling", () => {
  assert.equal(SETTLE_MAX_DRIFT_PCT, 0.5);
  assert.equal(DEFAULT_PRICE_TOLERANCE_PCT, 0.5);
  assert.equal(MAX_PRICE_TOLERANCE_PCT, 2.0);
  assert.equal(effectiveSpotDriftPct(), 0.5);
  assert.equal(effectiveSpotDriftPct({ enabled: true, maxDiffPct: 1.75 }, MAX_PRICE_TOLERANCE_PCT), 1.75);

  assert.doesNotThrow(() => checkSpotDrift("open", 60_250, 60_000)); // 0.42% <= 0.50%
  assert.throws(() => checkSpotDrift("open", 60_400, 60_000), /deviates 0\.67%.*limit 0\.50%/);
  assert.doesNotThrow(() => checkSpotDrift("open", 60_900, 60_000, MAX_PRICE_TOLERANCE_PCT));

  const q = {
    notional: 100,
    side: "short",
    currency: "USD",
    spotPrice: 60_000,
    userCollateralSats: 166_667,
    lpCollateralSats: 166_667,
    totalCollateralSats: 333_334,
    termSecs: DAY,
  };
  checkQuote(q, { notional: 100, side: "short", currency: "USD", termSecs: DAY });
  // Hidden 0.6% extra collateral in quote is refused even when spotPrice matches live spot
  assert.throws(
    () =>
      checkQuote(
        { ...q, userCollateralSats: 167_700, lpCollateralSats: 167_700, totalCollateralSats: 335_400 },
        { notional: 100, side: "short", currency: "USD", termSecs: DAY }
      ),
    /wrong collateral/
  );
});

test("last-price post-term refund replaces 50/50 and enforces endsAt + 24h locktime", () => {
  const endsAt = NOW + DAY;
  const refundLockTime = computeRefundLockTime({ endsAt });
  assert.equal(refundLockTime, NOW + 2 * DAY, "locks until endsAt + 24h (well inside 7d batch)");

  // Asymmetric collateral after a price move: $100 short opened/rolled at $80,000 inside a 333,334-sat pool
  // Instead of 50/50 (~166k each), user must receive ~$100 + 1d yield at $80k (~125k sats), LP gets rest
  const totalSats = 333_334;
  const suite = buildLpExitSuite({
    vtxoTxid: TXID,
    vtxoVout: 0,
    totalCollateralSats: totalSats,
    notionalUsd: 100,
    openSpotUsd: 80_000,
    side: "short",
    contractScript: vtxoScript,
    exitClosure,
    exitDelaySecs: EXIT_DELAY,
    userPubXOnly: user.pubXOnly,
    lpKey,
    oraclePubHex: quorum.oracles[0].pubkey,
    oracleEventId: `btcusd-${endsAt}`,
    watchtowerPubHex: wtKey.pubHex,
    refundLockTime,
    carriedInterestUsd: 0.05,
    fundingRateBpsPerDay: 3,
    termSecs: DAY,
    includeAdaptorPayouts: false,
    disputeSpec: buildDisputeSpec(vtxoScript, disputeClosure, quorum),
  });

  assert.equal(suite.refund.miner_fee_sats, Number(DEFAULT_REFUND_MINER_FEE_SATS));
  const { userSats, lpSats } = computeRefundSplit({
    totalSats,
    bountySats: BigInt(suite.bounty.amount_sats),
    minerFeeSats: BigInt(suite.refund.miner_fee_sats),
    notional: 100,
    spotPrice: 80_000,
    side: "short",
    carriedInterest: 0.05,
    fundingBps: 3,
    termSecs: DAY,
  });
  assert.equal(suite.refund.user_amt_sats, Number(userSats));
  assert.equal(suite.refund.lp_amt_sats, Number(lpSats));
  assert.ok(userSats < 130_000n && lpSats > 195_000n, "does NOT revert to 50/50");
  assert.equal(
    userSats + lpSats + BigInt(suite.bounty.amount_sats) + BigInt(suite.refund.miner_fee_sats),
    BigInt(totalSats)
  );

  // Long side with negative funding rate (-3 bps/day pays LP +3 bps/day)
  const longSplit = computeRefundSplit({
    totalSats,
    bountySats: 1_000n,
    notional: 100,
    spotPrice: 80_000,
    side: "long",
    carriedInterest: -0.02,
    fundingBps: -3,
    termSecs: DAY,
  });
  assert.ok(longSplit.userSats > 195_000n && longSplit.lpSats < 135_000n);
  assert.equal(longSplit.userSats + longSplit.lpSats + 1_000n, BigInt(totalSats));

  const pkHex = hex.encode(vtxoScript.pkScript);
  const exitHex = hex.encode(exitClosure.script);
  const expected = {
    outpoint: `${TXID}:0`,
    totalSats,
    maxBountySats: suite.bounty.amount_sats,
    userPubHex: user.pubHex,
    lpPubHex: lpKey.pubHex,
    minLockTime: refundLockTime - MAX_CLOCK_SKEW_SECS,
    maxLockTime: refundLockTime + MAX_CLOCK_SKEW_SECS,
    notional: 100,
    spotPrice: 80_000,
    side: "short",
    carriedInterest: 0.05,
    fundingBps: 3,
    termSecs: DAY,
    lpSigHex: suite.refund.lp_sig,
    contractPkScriptHex: pkHex,
    exitScriptHex: exitHex,
  };
  checkRefundTx(suite.refund.tx_hex, expected);

  // Adversarial rejections
  assert.throws(
    () => checkRefundTx(suite.refund.tx_hex, { ...expected, spotPrice: 60_000 }),
    /pays the user too little/
  );
  assert.throws(
    () => checkRefundTx(suite.refund.tx_hex, { ...expected, lpSigHex: "00".repeat(64) }),
    /LP signature is invalid/
  );
  assert.throws(
    () => checkRefundTx(suite.refund.tx_hex, { ...expected, maxLockTime: refundLockTime - 1 }),
    /locked too far in the future/
  );

  // User co-signs and finalizes the Leaf 1 witness
  const rawTx = btc.Transaction.fromRaw(hex.decode(suite.refund.tx_hex), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  const sighash = rawTx.preimageWitnessV1(0, [vtxoScript.pkScript], 0, [BigInt(totalSats)], -1, exitClosure.script, 0xc0);
  const userSigHex = hex.encode(schnorrSign(user, sighash));
  assert.ok(refundSigValid({ txHex: suite.refund.tx_hex, contractPkScriptHex: pkHex, totalSats, exitScriptHex: exitHex, pubHex: user.pubHex, sigHex: userSigHex }));
  assert.ok(!refundSigValid({ txHex: suite.refund.tx_hex, contractPkScriptHex: pkHex, totalSats, exitScriptHex: exitHex, pubHex: thief.pubHex, sigHex: userSigHex }));

  const finalized = finalizeRefundTx({
    refund: { ...suite.refund, user_sig: userSigHex },
    totalCollateralSats: totalSats,
    contractPkScriptHex: pkHex,
    contractTapTreeHex: hex.encode(vtxoScript.encode()),
    exitScriptHex: exitHex,
    userPubHex: user.pubHex,
    lpPubHex: lpKey.pubHex,
  });
  const signedTx = btc.Transaction.fromRaw(hex.decode(finalized.rawSignedTxHex), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  const witness = signedTx.getInput(0).finalScriptWitness;
  assert.equal(witness.length, 4, "Leaf 1 witness [lpSig, userSig, exitScript, exitControlBlock]");
  assert.ok(schnorr.verify(witness[0], sighash, lpKey.pubXOnly));
  assert.ok(schnorr.verify(witness[1], sighash, user.pubXOnly));

  assert.throws(
    () =>
      finalizeRefundTx({
        refund: { ...suite.refund, user_sig: suite.refund.lp_sig },
        totalCollateralSats: totalSats,
        contractPkScriptHex: pkHex,
        contractTapTreeHex: hex.encode(vtxoScript.encode()),
        exitScriptHex: exitHex,
        userPubHex: user.pubHex,
        lpPubHex: lpKey.pubHex,
      }),
    /Invalid user BIP-340 signature/
  );
});

test("LP forced exit unrolls via local unrollCache when Arkade indexer is offline and falls back to co-signed refund", async () => {
  const openedAt = NOW - 2 * DAY;
  const endsAt = NOW - DAY;
  const refundLockTime = computeRefundLockTime({ endsAt });
  const totalSats = 100_000;
  const openSpot = 60_000;
  const suite = buildLpExitSuite({
    vtxoTxid: TXID,
    vtxoVout: 0,
    totalCollateralSats: totalSats,
    notionalUsd: 30,
    openSpotUsd: openSpot,
    side: "short",
    contractScript: vtxoScript,
    exitClosure,
    exitDelaySecs: EXIT_DELAY,
    userPubXOnly: user.pubXOnly,
    lpKey,
    oraclePubHex: quorum.oracles[0].pubkey,
    oracleEventId: `btcusd-${endsAt}`,
    watchtowerPubHex: lpKey.pubHex,
    refundLockTime,
    fundingRateBpsPerDay: 3,
    termSecs: DAY,
    includeAdaptorPayouts: false,
    disputeSpec: buildDisputeSpec(vtxoScript, disputeClosure, quorum),
  });
  const refRaw = btc.Transaction.fromRaw(hex.decode(suite.refund.tx_hex), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  const refSighash = refRaw.preimageWitnessV1(
    0,
    [vtxoScript.pkScript],
    0,
    [BigInt(totalSats)],
    -1,
    exitClosure.script,
    0xc0
  );
  suite.refund.user_sig = hex.encode(schnorrSign(user, refSighash));

  const manifestUnsigned = buildDisputeManifest({
    contractId: "pos-off",
    txid: TXID,
    currency: "USD",
    side: "short",
    totalSats,
    notional: 30,
    openedAt,
    fundingBps: 3,
    userPubHex: user.pubHex,
    lpKey,
    contractScript: vtxoScript,
    disputeClosure,
    endsAt,
    userArkScriptHex: payoutScriptHex(user.pubXOnly),
    lpArkScriptHex: payoutScriptHex(lpKey.pubXOnly),
    arkServerPubkeyHex: server.pubHex,
  });
  const manifest = {
    ...manifestUnsigned,
    user_manifest_sig_hex: hex.encode(schnorrSign(user, computeDisputeManifestHash(manifestUnsigned))),
  };

  // Build a dummy PSBT in the cache repo to verify fetchUnrollCacheEntry & createCachedUnrollRepo
  const dummyPsbtTx = new Transaction({ version: 2 });
  dummyPsbtTx.addInput({ txid: "11".repeat(32), index: 0 });
  dummyPsbtTx.addOutput({ script: vtxoScript.pkScript, amount: BigInt(totalSats) });
  const psbtB64 = base64.encode(dummyPsbtTx.toPSBT());
  const cachedEntry = await fetchUnrollCacheEntry(
    {
      getVtxoChain: async () => ({
        chain: [
          { txid: dummyPsbtTx.id, type: "INDEXER_CHAINED_TX_TYPE_TREE" },
          { txid: "cc".repeat(32), type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT" },
        ],
      }),
      getVirtualTxs: async () => ({ txs: [psbtB64] }),
    },
    TXID,
    0
  );
  assert.ok(cachedEntry);
  assert.equal(cachedEntry.psbtsByTxid[dummyPsbtTx.id], psbtB64);
  const repo = createCachedUnrollRepo(cachedEntry);
  assert.equal((await repo.getVirtualTx(dummyPsbtTx.id)).psbt, psbtB64);

  const pos = {
    positionId: "pos-off",
    status: "open",
    side: "short",
    currency: "USD",
    notional: 30,
    openedAt,
    termSecs: DAY,
    fundingRateBpsPerDay: 3,
    carriedInterestUsd: 0,
    totalCollateralSats: totalSats,
    vtxoTxid: TXID,
    vtxoVout: 0,
    oracleQuorum: quorum,
    userPubHex: user.pubHex,
    lpPubHex: lpKey.pubHex,
    disputeManifest: manifest,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript),
    contractTapTreeHex: hex.encode(vtxoScript.encode()),
    exitScriptHex: hex.encode(exitClosure.script),
    disputeCsvSequence: disputeClosure.csvSequence,
    exitDelaySecs: Number(EXIT_DELAY),
    exitSuite: suite,
    unrollCache: {
      txid: TXID,
      vout: 0,
      chain: [{ txid: TXID, type: "INDEXER_CHAINED_TX_TYPE_ARKTX" }],
      psbtsByTxid: { [TXID]: psbtB64 },
    },
  };

  const store = makeStore({ "pos-off": pos });
  let chainMediantime = endsAt + 100; // Before refundLockTime (endsAt + DAY)
  let onchainConfirmed = false;
  let broadcastRaw = null;
  let broadcastTxid = null;

  let exitAsks = 0;
  const forced = createForcedExits({
    store,
    // Arkade indexer completely offline!
    indexerProvider: {
      getVtxos: async () => {
        throw new Error("indexer offline");
      },
      getVtxoChain: async () => {
        throw new Error("indexer offline");
      },
    },
    onchainProvider: { getFeeRate: async () => 1 },
    bumper: { address: "tb1test", getBalance: async () => 10_000 },
    esplora: async (path, body) => {
      if (path === "/tx" && body) {
        broadcastRaw = body;
        const parsed = btc.Transaction.fromRaw(hex.decode(body), {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
        });
        broadcastTxid = parsed.id;
        return broadcastTxid;
      }
      if (path === `/tx/${TXID}/status`) {
        return onchainConfirmed ? { confirmed: true, block_time: openedAt - 60 * DAY } : { confirmed: false };
      }
      if (path === `/tx/${TXID}/outspend/0`) {
        return broadcastTxid
          ? { spent: true, txid: broadcastTxid, status: { confirmed: true, block_time: chainMediantime } }
          : { spent: false };
      }
      if (path === "/blocks/tip/hash") return "ff".repeat(32);
      if (path.startsWith("/block/")) return { mediantime: chainMediantime };
      if (path === `/tx/${broadcastTxid}` && broadcastTxid) {
        const parsed = btc.Transaction.fromRaw(hex.decode(broadcastRaw), {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
        });
        return {
          vout: [0, 1, 2].map((idx) => {
            const o = parsed.getOutput(idx);
            return { scriptpubkey: hex.encode(o.script), value: Number(o.amount) };
          }),
        };
      }
      throw new Error(`unexpected esplora ${path}`);
    },
    getSpot: async () => 65_000,
    requestSig: async () => {
      throw new Error("all oracles offline");
    },
    requestExit: async () => {
      exitAsks++;
      throw new Error("all oracles offline");
    },
    lpPubHex: lpKey.pubHex,
    signAsLp: (h) => schnorrSign(lpKey, h),
    nowSecs: () => chainMediantime,
    log: { log: () => {} },
    openUnroll: (_outpoint, posArg) => {
      assert.equal(posArg?.unrollCache?.txid, TXID, "passes pos with unrollCache to openUnroll");
      return {
        next: async () => ({
          type: Unroll.StepType.DONE,
          do: async () => {
            onchainConfirmed = true;
          },
        }),
      };
    },
  });

  // 1. Planning & requesting exit works even with Arkade indexer dead (using unrollCache)
  const planned = await forced.commands.plan({ id: "pos-off" });
  assert.equal(planned.possible, true);
  assert.equal(planned.steps, 1);

  await forced.commands.exit({ id: "pos-off" });
  await new Promise((r) => setTimeout(r, 20)); // allow scheduled initial tick
  await forced.tick(); // unroll DONE -> stage: "waiting"
  assert.equal(store.read().positions["pos-off"].forcedExit.stage, "waiting");

  // 2. Oracles offline, BEFORE refundLockTime: must NOT broadcast refund yet
  await forced.tick();
  assert.equal(broadcastRaw, null, "waits before refundLockTime");
  const asked = exitAsks;
  assert.ok(asked > 0);
  await forced.tick();
  assert.equal(exitAsks, asked, "oracles that did not answer are not asked again within LOCK_RETRY_SECS");
  assert.equal(broadcastRaw, null);

  const failingSince = store.read().positions["pos-off"].forcedExit.oraclesFailingSince;
  assert.equal(failingSince, endsAt + 100, "remembers when the oracles started failing");

  // 3. Past refundLockTime, but the oracles have failed for less than a day: no refund yet,
  //    because the refund pays at the open price and one bad attempt must not settle at it
  chainMediantime = refundLockTime + 10;
  await forced.tick();
  assert.equal(broadcastRaw, null, "waits until the oracles failed for ORACLE_GIVE_UP_SECS");
  assert.equal(store.read().positions["pos-off"].forcedExit.oraclesFailingSince, failingSince);

  // 4. The oracles kept failing for a full day: broadcasts co-signed last-price refund
  chainMediantime = failingSince + ORACLE_GIVE_UP_SECS;
  await forced.tick();
  assert.ok(broadcastRaw, "broadcasts co-signed last-price refund after locktime");
  assert.equal(store.read().positions["pos-off"].forcedExit.stage, "signed");
  assert.equal(store.read().positions["pos-off"].forcedExit.isRefund, true);

  // 5. Next tick sees outspend confirmed and closes the position
  await forced.tick();
  const closed = store.read().positions["pos-off"];
  assert.equal(closed.status, "closed");
  assert.equal(closed.userPayoutSats, suite.refund.user_amt_sats);
  assert.equal(closed.lpPayoutSats, suite.refund.lp_amt_sats);
  assert.equal(closed.unrollCache, undefined);
});

test("refund miner fee caps, legacy 0-sat acceptance, T8 dynamic dispute fees & L1 refund UI policy", () => {
  const totalSats = 333_334;
  assert.equal(computeRefundMinerFeeSats({ totalSats, bountySats: 3_333n, feeRateSatVb: 2 }), DEFAULT_REFUND_MINER_FEE_SATS);
  assert.equal(computeRefundMinerFeeSats({ totalSats, bountySats: 3_333n, feeRateSatVb: 30 }), MAX_REFUND_MINER_FEE_SATS);
  // Small collateral caps fee at 5% (never below default floor when room allows)
  assert.equal(computeRefundMinerFeeSats({ totalSats: 15_000, bountySats: 1_000n, feeRateSatVb: 10 }), 750n);

  // Legacy 0-sat refund still passes checkRefundTx when minMinerFeeSats defaults to 0, while excessive fee burn is rejected
  const endsAt = NOW + DAY;
  const refundLockTime = computeRefundLockTime({ endsAt });
  const legacySuite = buildLpExitSuite({
    vtxoTxid: TXID,
    vtxoVout: 0,
    totalCollateralSats: totalSats,
    notionalUsd: 100,
    openSpotUsd: 60_000,
    side: "short",
    contractScript: vtxoScript,
    exitClosure,
    exitDelaySecs: EXIT_DELAY,
    userPubXOnly: user.pubXOnly,
    lpKey,
    oraclePubHex: quorum.oracles[0].pubkey,
    oracleEventId: `btcusd-${endsAt}`,
    watchtowerPubHex: wtKey.pubHex,
    refundLockTime,
    fundingRateBpsPerDay: 3,
    termSecs: DAY,
    includeAdaptorPayouts: false,
    refundMinerFeeSats: 0n,
  });
  checkRefundTx(legacySuite.refund.tx_hex, {
    outpoint: `${TXID}:0`,
    totalSats,
    maxBountySats: legacySuite.bounty.amount_sats,
    userPubHex: user.pubHex,
    lpPubHex: lpKey.pubHex,
    minLockTime: refundLockTime - MAX_CLOCK_SKEW_SECS,
    notional: 100,
    spotPrice: 60_000,
    side: "short",
    fundingBps: 3,
    termSecs: DAY,
  });

  const burnedSuite = buildLpExitSuite({
    vtxoTxid: TXID,
    vtxoVout: 0,
    totalCollateralSats: totalSats,
    notionalUsd: 100,
    openSpotUsd: 60_000,
    side: "short",
    contractScript: vtxoScript,
    exitClosure,
    exitDelaySecs: EXIT_DELAY,
    userPubXOnly: user.pubXOnly,
    lpKey,
    oraclePubHex: quorum.oracles[0].pubkey,
    oracleEventId: `btcusd-${endsAt}`,
    watchtowerPubHex: wtKey.pubHex,
    refundLockTime,
    fundingRateBpsPerDay: 3,
    termSecs: DAY,
    includeAdaptorPayouts: false,
    refundMinerFeeSats: 10_000n,
  });
  assert.throws(
    () =>
      checkRefundTx(burnedSuite.refund.tx_hex, {
        outpoint: `${TXID}:0`,
        totalSats,
        maxBountySats: burnedSuite.bounty.amount_sats,
        userPubHex: user.pubHex,
        lpPubHex: lpKey.pubHex,
        minLockTime: refundLockTime - MAX_CLOCK_SKEW_SECS,
      }),
    /too large a miner fee/
  );

  // T8 dynamic L1 dispute payout miner fee: scales with fee rate, capped at nostracle MAX_MINER_FEE_SATS (5,000)
  assert.equal(computeDisputeMinerFeeSats(1, totalSats), DISPUTE_MINER_FEE_SATS);
  assert.equal(computeDisputeMinerFeeSats(10, totalSats), 2_500n);
  assert.equal(computeDisputeMinerFeeSats(50, totalSats), MAX_DISPUTE_MINER_FEE_SATS);
  assert.equal(computeDisputeMinerFeeSats(50, 20_000), 1_000n); // 5% cap on small pool

  const manifest = buildDisputeManifest({
    contractId: "pos-t8",
    txid: TXID,
    currency: "USD",
    side: "short",
    totalSats,
    notional: 100,
    openedAt: NOW,
    fundingBps: 3,
    userPubHex: user.pubHex,
    lpKey,
    contractScript: vtxoScript,
    disputeClosure,
    endsAt,
    userArkScriptHex: payoutScriptHex(user.pubXOnly),
    lpArkScriptHex: payoutScriptHex(lpKey.pubXOnly),
    arkServerPubkeyHex: server.pubHex,
  });
  const built = buildDisputeTx(manifest, {
    disputeTimestamp: NOW + 100,
    spot: 60_000,
    csvSequence: disputeClosure.csvSequence,
    feeRateSatVb: 12,
  });
  assert.equal(built.minerFeeSats, 3_000n);
  assert.equal(built.userSats + built.lpSats + built.minerFeeSats, BigInt(totalSats));

  // L1 refund UI policy checks CSV + refund_height against chain tip median time
  const pos = {
    onchain: true,
    exitDelaySecs: Number(EXIT_DELAY),
    disputeScriptHex: disputeClosure.scriptHex,
    exitScriptHex: hex.encode(exitClosure.script),
    contractPkScriptHex: hex.encode(vtxoScript.pkScript),
    exitSuite: {
      refund: {
        tx_hex: legacySuite.refund.tx_hex,
        refund_height: refundLockTime,
        user_sig: "aa".repeat(64),
        lp_sig: legacySuite.refund.lp_sig,
      },
    },
  };
  const csvWaiting = csvMaturityStatus({
    confirmed: true,
    blockTime: NOW,
    tipMedianTime: NOW + 100,
    exitDelaySecs: Number(EXIT_DELAY),
  });
  assert.equal(
    evaluatePositionExitPolicy({ pos, csvReady: csvWaiting.ready, tipMedianTime: csvWaiting.tipMedianTime }).canBroadcastL1Refund,
    false
  );
  const csvDoneBeforeRefund = csvMaturityStatus({
    confirmed: true,
    blockTime: NOW,
    tipMedianTime: refundLockTime - 10,
    exitDelaySecs: Number(EXIT_DELAY),
  });
  assert.equal(
    evaluatePositionExitPolicy({ pos, csvReady: csvDoneBeforeRefund.ready, tipMedianTime: csvDoneBeforeRefund.tipMedianTime }).canBroadcastL1Refund,
    false
  );
  const csvDoneAfterRefund = csvMaturityStatus({
    confirmed: true,
    blockTime: NOW,
    tipMedianTime: NOW + 61 * DAY, // past the lock time and the refund's own 60 days
    exitDelaySecs: Number(EXIT_DELAY),
  });
  assert.equal(
    evaluatePositionExitPolicy({ pos, csvReady: csvDoneAfterRefund.ready, csvUnlockAt: csvDoneAfterRefund.unlockAt, tipMedianTime: csvDoneAfterRefund.tipMedianTime }).canBroadcastL1Refund,
    true
  );
  // The coin went onchain only now: the other exits open first, the refund 60 days later
  const at = refundLockTime + 5 * DAY;
  const policyAfter = (secs) => {
    const c = csvMaturityStatus({ confirmed: true, blockTime: at, tipMedianTime: at + secs, exitDelaySecs: Number(EXIT_DELAY) });
    return evaluatePositionExitPolicy({ pos, csvReady: c.ready, csvUnlockAt: c.unlockAt, tipMedianTime: c.tipMedianTime });
  };
  const early = policyAfter(Number(EXIT_DELAY) + 700);
  assert.equal(early.requiresCsvWait, false, "force exit is open");
  assert.equal(early.canBroadcastL1Refund, false);
  assert.match(early.refundBlockReason, /60 days longer/);
  assert.equal(policyAfter(Number(EXIT_DELAY) + 59 * DAY).canBroadcastL1Refund, false);
  assert.equal(policyAfter(Number(EXIT_DELAY) + 60 * DAY + 1_200).canBroadcastL1Refund, true);
});

test("the wallet signs only a refund that waits 60 days longer than the other exits", () => {
  assert.equal(refundSequence(2048), (1 << 22) | (4 + 10125));
  const build = (sequence, version = 2) => {
    const tx = new btc.Transaction({ version, lockTime: NOW });
    tx.addInput({ txid: TXID, index: 0, sequence });
    tx.addOutput({ script: hex.decode(payoutScriptHex(user.pubXOnly)), amount: 49_500n });
    tx.addOutput({ script: hex.decode(payoutScriptHex(lpKey.pubXOnly)), amount: 49_500n });
    tx.addOutput({ script: hex.decode(payoutScriptHex(thief.pubXOnly)), amount: 1_000n });
    return hex.encode(tx.toBytes(true, false));
  };
  const check = (txHex) =>
    checkRefundTx(txHex, {
      outpoint: `${TXID}:0`, totalSats: 100_000, maxBountySats: 1_000n, userPubHex: user.pubHex, lpPubHex: lpKey.pubHex,
      minLockTime: NOW, exitDelaySecs: 2048n,
    });
  check(build(refundSequence(2048)));
  assert.equal(refundDelaySecs(build(refundSequence(2048))), 10129 * 512);
  for (const none of [0xfffffffe, 173, refundSequence(2048) + 2 ** 31]) assert.equal(refundDelaySecs(build(none)), 0, "no time lock");
  for (const bad of [(1 << 22) | 4, (1 << 22) | 173, (1 << 22) | 10128, (1 << 22) | 60_000, 173, refundSequence(2048) + 2 ** 31]) {
    assert.throws(() => check(build(bad)), /agreed time onchain/, String(bad));
  }
  assert.throws(() => check(build(refundSequence(2048), 1)), /agreed time onchain/, "version 1 has no relative locks");
});
