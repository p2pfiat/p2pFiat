import test from "node:test";
import assert from "node:assert/strict";
import { timelockToSequence } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { buildDlcContractScript } from "../src/contract.mjs";
import { keyFromHex, schnorrSign } from "../src/crypto.mjs";
import { payoutScriptHex } from "../web/src/contract-check.js";
import { createProposals } from "../src/proposals.mjs";
import {
  buildCooperativeL1CloseTx,
  computeL1CloseFeeSats,
  finalizeCooperativeL1CloseTx,
  verifyCooperativeL1CloseProposal,
} from "../web/src/l1-close.js";

function setupContractFixture() {
  const userKey = keyFromHex("11".repeat(32));
  const lpKey = keyFromHex("22".repeat(32));
  const serverKey = keyFromHex("33".repeat(32));
  const exitDelaySecs = 512;
  const { vtxoScript, exitClosure } = buildDlcContractScript(
    userKey.pubXOnly,
    lpKey.pubXOnly,
    serverKey.pubXOnly,
    exitDelaySecs
  );
  const vtxoTxid = "aa".repeat(32);
  const totalCollateralSats = 100_000;
  const openedAt = 1_700_000_000;
  const pos = {
    positionId: "pos-l1-close-1",
    status: "open",
    onchain: true,
    side: "short",
    currency: "USD",
    notional: 20,
    fundingRateBpsPerDay: 0,
    openedAt,
    lastRolledAt: openedAt,
    openSpotUsd: 100_000,
    totalCollateralSats,
    vtxoTxid,
    vtxoVout: 0,
    exitDelaySecs,
    userPubHex: userKey.pubHex,
    lpPubHex: lpKey.pubHex,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript),
    contractTapTreeHex: hex.encode(vtxoScript.encode()),
    exitScriptHex: hex.encode(exitClosure.script),
  };
  return { userKey, lpKey, vtxoScript, exitClosure, pos };
}

test("build, verify & finalize cooperative L1 close tx with verifiable Leaf 1 witness stack", () => {
  const { userKey, lpKey, vtxoScript, pos } = setupContractFixture();
  const feeSats = computeL1CloseFeeSats(2); // max(350, ceil(185*2)) = 370
  assert.equal(feeSats, 370);

  // At spot $100,000 and 0 bps yield, $20 notional = 20,000 sats user payout.
  const userPayoutSats = 20_000;
  const lpPayoutSats = pos.totalCollateralSats - feeSats - userPayoutSats;

  const built = buildCooperativeL1CloseTx({
    vtxoTxid: pos.vtxoTxid,
    vtxoVout: pos.vtxoVout,
    totalCollateralSats: pos.totalCollateralSats,
    contractTapTreeHex: pos.contractTapTreeHex,
    exitScriptHex: pos.exitScriptHex,
    exitDelaySecs: pos.exitDelaySecs,
    userPubHex: userKey.pubHex,
    lpPubHex: lpKey.pubHex,
    userPayoutSats,
    lpPayoutSats,
    minerFeeSats: feeSats,
  });

  const lpSig = schnorrSign(lpKey, built.sighash);
  const verified = verifyCooperativeL1CloseProposal({
    pos,
    prop: { closeSpotUsd: 100_000, rawUnsignedTxHex: built.rawUnsignedTxHex },
    liveSpot: 100_000,
    nowSecs: pos.openedAt + 1_000,
    userPubXOnly: userKey.pubXOnly,
    lpPubXOnly: lpKey.pubXOnly,
  });
  assert.equal(verified.txid, built.txid);
  assert.equal(verified.sighashHex, built.sighashHex);
  assert.equal(verified.minerFeeSats, feeSats);

  const userSig = schnorrSign(userKey, verified.sighash);
  const finalized = finalizeCooperativeL1CloseTx({
    rawUnsignedTxHex: built.rawUnsignedTxHex,
    lpSig,
    userSig,
    exitScript: built.exitScript,
    exitControlBlock: built.exitControlBlock,
    userPubXOnly: userKey.pubXOnly,
    lpPubXOnly: lpKey.pubXOnly,
    sighash: built.sighash,
  });
  assert.equal(finalized.txid, built.txid);

  // Parse serialized Bitcoin tx and verify CSV sequence, payout scripts, witness order & both sigs.
  const parsed = btc.Transaction.fromRaw(hex.decode(finalized.rawSignedTxHex));
  assert.equal(parsed.inputsLength, 1);
  assert.equal(parsed.outputsLength, 2);
  assert.equal(parsed.getInput(0).sequence, timelockToSequence({ type: "seconds", value: 512n }));
  assert.equal(hex.encode(parsed.getOutput(0).script), payoutScriptHex(userKey.pubXOnly));
  assert.equal(hex.encode(parsed.getOutput(1).script), payoutScriptHex(lpKey.pubXOnly));
  assert.equal(Number(parsed.getOutput(0).amount), userPayoutSats);
  assert.equal(Number(parsed.getOutput(1).amount), lpPayoutSats);

  const wit = parsed.getInput(0).finalScriptWitness;
  assert.equal(wit.length, 4); // [lpSig, userSig, exitScript, controlBlock]
  assert.equal(hex.encode(wit[2]), pos.exitScriptHex);
  assert.equal(hex.encode(wit[3]), built.exitControlBlockHex);

  const recomputedHash = parsed.preimageWitnessV1(
    0,
    [vtxoScript.pkScript],
    btc.SigHash.DEFAULT,
    [BigInt(pos.totalCollateralSats)],
    undefined,
    hex.decode(pos.exitScriptHex),
    0xc0
  );
  assert.equal(schnorr.verify(wit[0], recomputedHash, lpKey.pubXOnly), true);
  assert.equal(schnorr.verify(wit[1], recomputedHash, userKey.pubXOnly), true);
});

test("adversarial L1 close proposals & forged signatures are rejected", () => {
  const { userKey, lpKey, pos } = setupContractFixture();
  const attackerKey = keyFromHex("99".repeat(32));
  const feeSats = computeL1CloseFeeSats(2);
  const built = buildCooperativeL1CloseTx({
    vtxoTxid: pos.vtxoTxid,
    vtxoVout: 0,
    totalCollateralSats: pos.totalCollateralSats,
    contractTapTreeHex: pos.contractTapTreeHex,
    exitScriptHex: pos.exitScriptHex,
    exitDelaySecs: pos.exitDelaySecs,
    userPubHex: userKey.pubHex,
    lpPubHex: lpKey.pubHex,
    userPayoutSats: 20_000,
    lpPayoutSats: pos.totalCollateralSats - feeSats - 20_000,
    minerFeeSats: feeSats,
  });

  // 1. Underpaid user output
  const underpaid = buildCooperativeL1CloseTx({
    vtxoTxid: pos.vtxoTxid,
    vtxoVout: 0,
    totalCollateralSats: pos.totalCollateralSats,
    contractTapTreeHex: pos.contractTapTreeHex,
    exitScriptHex: pos.exitScriptHex,
    exitDelaySecs: pos.exitDelaySecs,
    userPubHex: userKey.pubHex,
    lpPubHex: lpKey.pubHex,
    userPayoutSats: 15_000,
    lpPayoutSats: pos.totalCollateralSats - feeSats - 15_000,
    minerFeeSats: feeSats,
  });
  assert.throws(
    () =>
      verifyCooperativeL1CloseProposal({
        pos,
        prop: { closeSpotUsd: 100_000, rawUnsignedTxHex: underpaid.rawUnsignedTxHex },
        liveSpot: 100_000,
        nowSecs: pos.openedAt + 1_000,
        userPubXOnly: userKey.pubXOnly,
        lpPubXOnly: lpKey.pubXOnly,
      }),
    /worth/i
  );

  // 2. Spoofed user payout address
  const spoofed = buildCooperativeL1CloseTx({
    vtxoTxid: pos.vtxoTxid,
    vtxoVout: 0,
    totalCollateralSats: pos.totalCollateralSats,
    contractTapTreeHex: pos.contractTapTreeHex,
    exitScriptHex: pos.exitScriptHex,
    exitDelaySecs: pos.exitDelaySecs,
    userPubHex: attackerKey.pubHex,
    lpPubHex: lpKey.pubHex,
    userPayoutSats: 20_000,
    lpPayoutSats: pos.totalCollateralSats - feeSats - 20_000,
    minerFeeSats: feeSats,
  });
  assert.throws(
    () =>
      verifyCooperativeL1CloseProposal({
        pos,
        prop: { closeSpotUsd: 100_000, rawUnsignedTxHex: spoofed.rawUnsignedTxHex },
        liveSpot: 100_000,
        nowSecs: pos.openedAt + 1_000,
        userPubXOnly: userKey.pubXOnly,
        lpPubXOnly: lpKey.pubXOnly,
      }),
    /Bitcoin Vault/i
  );

  // 3. Excessive miner fee burn
  const highFee = buildCooperativeL1CloseTx({
    vtxoTxid: pos.vtxoTxid,
    vtxoVout: 0,
    totalCollateralSats: pos.totalCollateralSats,
    contractTapTreeHex: pos.contractTapTreeHex,
    exitScriptHex: pos.exitScriptHex,
    exitDelaySecs: pos.exitDelaySecs,
    userPubHex: userKey.pubHex,
    lpPubHex: lpKey.pubHex,
    userPayoutSats: 20_000,
    lpPayoutSats: 20_000,
    minerFeeSats: 60_000,
  });
  assert.throws(
    () =>
      verifyCooperativeL1CloseProposal({
        pos,
        prop: { closeSpotUsd: 100_000, rawUnsignedTxHex: highFee.rawUnsignedTxHex },
        liveSpot: 100_000,
        nowSecs: pos.openedAt + 1_000,
        userPubXOnly: userKey.pubXOnly,
        lpPubXOnly: lpKey.pubXOnly,
      }),
    /bounds/i
  );

  // 4. Spot price drift > 2%
  assert.throws(
    () =>
      verifyCooperativeL1CloseProposal({
        pos,
        prop: { closeSpotUsd: 95_000, rawUnsignedTxHex: built.rawUnsignedTxHex },
        liveSpot: 100_000,
        nowSecs: pos.openedAt + 1_000,
        userPubXOnly: userKey.pubXOnly,
        lpPubXOnly: lpKey.pubXOnly,
      }),
    /deviates/i
  );

  // 5. Forged user signature in finalize
  const validLpSig = schnorrSign(lpKey, built.sighash);
  const forgedUserSig = schnorrSign(attackerKey, built.sighash);
  assert.throws(
    () =>
      finalizeCooperativeL1CloseTx({
        rawUnsignedTxHex: built.rawUnsignedTxHex,
        lpSig: validLpSig,
        userSig: forgedUserSig,
        exitScript: built.exitScript,
        exitControlBlock: built.exitControlBlock,
        userPubXOnly: userKey.pubXOnly,
        lpPubXOnly: lpKey.pubXOnly,
        sighash: built.sighash,
      }),
    /Invalid user BIP-340/i
  );

  // 6. Proposal replay prevention
  const proposals = createProposals({ what: "L1 close", ttlMs: 1_000 });
  proposals.set(pos.positionId, { pos, arkTxid: built.txid }, 10_000);
  assert.ok(proposals.take(pos.positionId, { position: pos, txid: built.txid, now: 10_500 }));
  assert.throws(
    () => proposals.take(pos.positionId, { position: pos, txid: built.txid, now: 10_600 }),
    /unknown pending L1 close/i
  );
});
