import test from "node:test";
import assert from "node:assert/strict";
import { CSVMultisigTapscript, Transaction, verifyTapscriptSignatures } from "@arkade-os/sdk";
import { hex, base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { keyFromHex, schnorrSign, taggedHash } from "../src/crypto.mjs";
import { buildDefaultArkScript, buildDlcContractScript, buildDisputeManifest } from "../src/contract.mjs";
import { checkManifest, payoutScriptHex } from "../web/src/contract-check.js";
import {
  computeBlindSlotPrice,
  computeDisputeManifestHash,
  computeExitRequestHash,
  DEFAULT_BLIND_SLOT_SECS,
  disputeLeavesFromTapTree,
  nextBlindSlotEpoch,
} from "../web/src/dispute-manifest.js";
import {
  attachOffchainDisputeSigs,
  collectDisputeSigs,
  collectOffchainDisputeSigs,
  finalizeDisputeTx,
  buildDisputeTx,
  oraclesSigned,
  requestBlindExit,
} from "../web/src/dispute-exit.js";
import { verifySlotAttestationProof } from "../web/src/nostracle-client.js";
import { parseBlindExitRequests } from "../src/dispute-record.mjs";
import { createBlindExitWatcher } from "../src/lp-blind-watch.mjs";
import { exitDecision } from "../src/lp-exit.mjs";

const enc = new TextEncoder();

function makeMockSlotProof({ oracleKey, eventId, slotEpoch, unit, priceInt }) {
  // Build deterministic minimal Nostr kind:88 + kind:89 pair matching kormir binary format
  const privBytes = hex.decode(oracleKey.privHex);
  const pubBytes = hex.decode(oracleKey.pubHex);
  const bits = priceInt.toString(2).padStart(20, "0").split("");
  const nonces = bits.map((_, i) => keyFromHex(((i + 10) * 7).toString(16).padStart(64, "1").slice(0, 64)));

  // OracleEvent TLV descriptor: DigitDecomposition (55306)
  const unitBytes = enc.encode(unit.toUpperCase());
  // u16 base, bool is_signed, string unit (BigSize length), i32 precision, u16 nb_digits
  const descPayload = new Uint8Array(2 + 1 + 1 + unitBytes.length + 4 + 2);
  const dvDesc = new DataView(descPayload.buffer);
  dvDesc.setUint16(0, 2, false);
  dvDesc.setUint8(2, 0);
  dvDesc.setUint8(3, unitBytes.length);
  descPayload.set(unitBytes, 4);
  dvDesc.setInt32(4 + unitBytes.length, 0, false);
  dvDesc.setUint16(8 + unitBytes.length, bits.length, false);

  const eventIdBytes = enc.encode(eventId);
  // BigSize(55306) = [0xfd, 0xd8, 0x0a], BigSize(descPayload.length) = [descPayload.length]
  const innerLen = 2 + bits.length * 32 + 4 + 3 + 1 + descPayload.length + 1 + eventIdBytes.length;
  // The oracle event is a TLV: BigSize(55330) = [0xfd, 0xd8, 0x22], BigSize(innerLen) = [0xfd, u16]
  const eventBytesLen = 6 + innerLen;
  const eventBytes = new Uint8Array(eventBytesLen);
  const dvEv = new DataView(eventBytes.buffer);
  eventBytes.set([0xfd, 0xd8, 0x22, 0xfd, innerLen >> 8, innerLen & 0xff], 0);
  let off = 6;
  dvEv.setUint16(off, bits.length, false);
  off += 2;
  for (const n of nonces) {
    eventBytes.set(n.pubXOnly, off);
    off += 32;
  }
  dvEv.setUint32(off, slotEpoch, false);
  off += 4;
  eventBytes.set([0xfd, 0xd8, 0x0a, descPayload.length], off);
  off += 4;
  eventBytes.set(descPayload, off);
  off += descPayload.length;
  dvEv.setUint8(off, eventIdBytes.length);
  off += 1;
  eventBytes.set(eventIdBytes, off);

  const annSig = schnorrSign(oracleKey, taggedHash("DLC/oracle/announcement/v0", eventBytes));
  const annBytes = new Uint8Array(64 + 32 + eventBytes.length);
  annBytes.set(annSig, 0);
  annBytes.set(pubBytes, 64);
  annBytes.set(eventBytes, 96);

  const signNostr = (kind, tags, content) => {
    const created_at = slotEpoch;
    const raw = JSON.stringify([0, oracleKey.pubHex, created_at, kind, tags, content]);
    const id = hex.encode(sha256Utf8(raw));
    const sig = hex.encode(schnorr.sign(hex.decode(id), privBytes));
    return { id, pubkey: oracleKey.pubHex, created_at, kind, tags, content, sig };
  };

  const annEvent = signNostr(88, [["n", "BTC"], ["n", unit.toUpperCase()]], base64.encode(annBytes));

  // Attestation bytes: BigSize eventIdLen + eventId + 32B pub + u16 numSigs + 64*numSigs + u16 numOutcomes
  // + outcomes (each a BigSize length + bytes)
  const attParts = [];
  const pushU16 = (v) => {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, false);
    attParts.push(b);
  };
  attParts.push(Uint8Array.from([eventIdBytes.length]));
  attParts.push(eventIdBytes);
  attParts.push(pubBytes);
  pushU16(bits.length);
  for (let i = 0; i < bits.length; i++) {
    const msgHash = taggedHash("DLC/oracle/attestation/v0", enc.encode(bits[i]));
    // Use standard schnorr.sign when nonce is nonces[i]: we verify nonces[i] prefix by building exact kormir sig
    const kBytes = hex.decode(nonces[i].privHex);
    attParts.push(schnorrSigWithNonce(privBytes, kBytes, pubBytes, msgHash));
  }
  pushU16(bits.length);
  for (const b of bits) {
    const bb = enc.encode(b);
    attParts.push(Uint8Array.from([bb.length]));
    attParts.push(bb);
  }
  const attTotal = attParts.reduce((s, p) => s + p.length, 0);
  const attBytes = new Uint8Array(attTotal);
  let ao = 0;
  for (const p of attParts) {
    attBytes.set(p, ao);
    ao += p.length;
  }
  const attEvent = signNostr(
    89,
    [
      ["e", annEvent.id],
      ["n", "BTC"],
      ["n", unit.toUpperCase()],
    ],
    base64.encode(attBytes)
  );
  return { annEvent, attEvent };
}

import { sha256 } from "@noble/hashes/sha2.js";
function sha256Utf8(s) {
  return sha256(enc.encode(s));
}

function schnorrSigWithNonce(privBytes, kBytes, pubXOnly, msgHash) {
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
  const b2i = (b) => BigInt("0x" + hex.encode(b));
  const i2b = (v) => hex.decode(v.toString(16).padStart(64, "0"));
  let d = b2i(privBytes);
  const pubPt = schnorr.Point.fromBytes(Uint8Array.from([0x02, ...pubXOnly]));
  if (schnorr.Point.BASE.multiply(d).y !== pubPt.y) d = N - d;
  let k = b2i(kBytes) % N;
  const R = schnorr.Point.BASE.multiply(k);
  if (R.y % 2n !== 0n) k = N - k;
  const rBytes = i2b(R.x);
  const e = b2i(taggedHash("BIP0340/challenge", rBytes, pubXOnly, msgHash)) % N;
  const s = (k + e * d) % N;
  return Uint8Array.from([...rBytes, ...i2b(s)]);
}

function setupV6Fixture({ side = "short", currency = "USD" } = {}) {
  const userKey = keyFromHex("11".repeat(32));
  const lpKey = keyFromHex("22".repeat(32));
  const serverKey = keyFromHex("33".repeat(32));
  const o1 = keyFromHex("a1".repeat(32));
  const o2 = keyFromHex("a2".repeat(32));
  const o3 = keyFromHex("a3".repeat(32));
  const oracleQuorum = {
    threshold: 2,
    oracles: [
      { name: "O1", pubkey: o1.pubHex },
      { name: "O2", pubkey: o2.pubHex },
      { name: "O3", pubkey: o3.pubHex },
    ],
  };
  const exitDelaySecs = 512;
  const openedAt = 1_795_000_200; // 600s aligned
  const endsAt = openedAt + 86_400;
  const userArk = buildDefaultArkScript(userKey.pubXOnly, serverKey.pubXOnly, exitDelaySecs);
  const lpArk = buildDefaultArkScript(lpKey.pubXOnly, serverKey.pubXOnly, exitDelaySecs);
  const checkpointTapscript = CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: BigInt(exitDelaySecs) },
    pubkeys: [serverKey.pubXOnly],
  });

  const { vtxoScript, disputeClosure } = buildDlcContractScript(
    userKey.pubXOnly,
    lpKey.pubXOnly,
    serverKey.pubXOnly,
    exitDelaySecs,
    oracleQuorum,
    { blindOracleV6: true }
  );

  const txid = "dd".repeat(32);
  const manifest = buildDisputeManifest({
    contractId: "pos-v6-1",
    txid,
    currency,
    side,
    totalSats: 200_000,
    notional: 100,
    openedAt,
    fundingBps: side === "long" ? -3 : 3,
    userPubHex: userKey.pubHex,
    lpKey,
    contractScript: vtxoScript,
    disputeClosure,
    endsAt,
    userArkScriptHex: hex.encode(userArk.pkScript),
    lpArkScriptHex: hex.encode(lpArk.pkScript),
    arkServerPubkeyHex: serverKey.pubHex,
    slotIntervalSecs: DEFAULT_BLIND_SLOT_SECS,
    oracleQuorumThreshold: 2,
    oraclePubkeysHex: oracleQuorum.oracles.map((o) => o.pubkey),
  });
  manifest.user_manifest_sig_hex = hex.encode(schnorrSign(userKey, computeDisputeManifestHash(manifest)));

  return {
    userKey,
    lpKey,
    serverKey,
    oracles: [o1, o2, o3],
    oracleQuorum,
    exitDelaySecs,
    openedAt,
    endsAt,
    checkpointTapscript,
    vtxoScript,
    disputeClosure,
    txid,
    manifest,
  };
}

test("v6 manifest hash matches cross-language vector in nostracle and watchtower", () => {
  const m = {
    contract_id: "pos-vector-1",
    vtxo_outpoint: `${"aa".repeat(32)}:0`,
    currency: "USD",
    side: "short",
    total_collateral_sats: 333_334,
    notional_fiat: 100.0,
    opened_at: 1_795_000_000,
    funding_rate_bps_per_day: 3.0,
    user_pubkey_hex: "11".repeat(32),
    lp_pubkey_hex: "22".repeat(32),
    vtxo_pk_script_hex: `5120${"33".repeat(32)}`,
    dispute_script_hex: "51",
    user_payout_script_hex: `5120${"44".repeat(32)}`,
    lp_payout_script_hex: `5120${"55".repeat(32)}`,
    manifest_version: 6,
    dispute_leaf_hashes_hex: ["bb".repeat(32), "aa".repeat(32), "CC".repeat(32)],
    ends_at: 1_795_086_400,
    user_ark_script_hex: `5120${"66".repeat(32)}`,
    lp_ark_script_hex: `5120${"77".repeat(32)}`,
    ark_server_pubkey_hex: "88".repeat(32),
    slot_interval_secs: 600,
    oracle_quorum_threshold: 2,
    oracle_pubkeys_hex: ["cc".repeat(32), "aa".repeat(32), "BB".repeat(32)],
    early_exit_fee_bps: 0,
  };
  assert.equal(
    hex.encode(computeDisputeManifestHash(m)),
    "0b7fbd001c22d348872c741cd5084a5f5d2438fd7a5cc377e7a30500a81a4e59"
  );
});

test("nextBlindSlotEpoch and computeBlindSlotPrice enforce quorum, 1% 2-oracle spread, and median", () => {
  assert.equal(nextBlindSlotEpoch(1_795_000_200, 600, 30), 1_795_000_800);
  assert.equal(nextBlindSlotEpoch(1_795_000_780, 600, 30), 1_795_001_400);

  // 1 oracle rejected
  assert.throws(() => computeBlindSlotPrice([100_000]), />= 2/);
  // 2 oracles within 1% -> float mean
  assert.equal(computeBlindSlotPrice([100_000, 100_500]), 100_250);
  // 2 oracles > 1% -> rejected
  assert.throws(() => computeBlindSlotPrice([100_000, 102_000]), /> 1%/);
  // 3 oracles -> median drops manipulated outlier
  assert.equal(computeBlindSlotPrice([99_900, 100_100, 150_000]), 100_100);
  // 4 oracles -> average of middle two
  assert.equal(computeBlindSlotPrice([99_900, 100_000, 100_200, 140_000]), 100_100);
});

test("checkManifest validates v6 fields and rejects tampering", () => {
  const f = setupV6Fixture({ side: "short", currency: "EUR" });
  assert.equal(f.manifest.manifest_version, 6);

  const expected = {
    contractId: "pos-v6-1",
    outpoint: `${f.txid}:0`,
    currency: "EUR",
    side: "short",
    totalSats: 200_000,
    notional: 100,
    fundingBps: 3,
    userPubHex: f.userKey.pubHex,
    lpPubHex: f.lpKey.pubHex,
    pkScriptHex: hex.encode(f.vtxoScript.pkScript),
    leafHashesHex: f.disputeClosure.leafHashesHex,
    nowSecs: f.openedAt,
    endsAt: f.endsAt,
    version: 6,
    userArkScriptHex: f.manifest.user_ark_script_hex,
    lpArkScriptHex: f.manifest.lp_ark_script_hex,
    arkServerPubkeyHex: f.serverKey.pubHex,
    slotIntervalSecs: 600,
    oracleQuorumThreshold: 2,
    oraclePubkeysHex: f.oracles.map((o) => o.pubHex),
  };
  checkManifest(f.manifest, expected);

  assert.throws(
    () => checkManifest({ ...f.manifest, slot_interval_secs: 60 }, expected),
    /slot interval/
  );
  assert.throws(
    () => checkManifest({ ...f.manifest, oracle_quorum_threshold: 1 }, expected),
    /oracle quorum threshold/
  );
  assert.throws(
    () => checkManifest({ ...f.manifest, oracle_pubkeys_hex: [f.oracles[0].pubHex, f.oracles[1].pubHex] }, expected),
    /oracle pubkeys/
  );
  assert.throws(
    () => checkManifest({ ...f.manifest, early_exit_fee_bps: 101 }, expected),
    /early exit fee bps/
  );
  const m25 = { ...f.manifest, early_exit_fee_bps: 25 };
  m25.lp_manifest_sig_hex = hex.encode(schnorrSign(f.lpKey, computeDisputeManifestHash(m25)));
  checkManifest(m25, { ...expected, earlyExitFeeBps: 25 });
});

test("Blind Oracles Phase 1 + Phase 2 settle on Ark offchain & L1 with Round-2 fallback and exact EUR yield", async () => {
  const f = setupV6Fixture({ side: "short", currency: "EUR" });
  const targetSlot = f.openedAt + 43_200; // exact 12h into 24h term

  // Phase 1: requestBlindExit signs EXIT_REQUEST_TAG_V6 and locks all 3 oracles
  const exitReqLocks = new Map();
  const phase1 = await requestBlindExit({
    manifest: f.manifest,
    requesterPubHex: f.userKey.pubHex,
    signExitRequest: (h) => schnorrSign(f.userKey, h),
    targetSlotEpoch: targetSlot,
    disputeMode: "ark",
    oracles: f.oracleQuorum.oracles,
    request: async (pub, params) => {
      const digest = computeExitRequestHash(
        hex.encode(computeDisputeManifestHash(f.manifest)),
        params.requester_pubkey_hex,
        params.target_slot_epoch
      );
      assert.ok(
        schnorr.verify(
          hex.decode(params.exit_request_sig_hex),
          digest,
          hex.decode(params.requester_pubkey_hex)
        )
      );
      const lock = { target_slot_epoch: params.target_slot_epoch, locked: true };
      exitReqLocks.set(pub, lock);
      return lock;
    },
  });
  assert.equal(phase1.locks.length, 3);
  assert.equal(phase1.targetSlotEpoch, targetSlot);

  // Verify Kormir kind:88 + kind:89 slot attestation proofs in JS
  const eventId = `btceur-${targetSlot}`;
  const prices = [60_000, 60_200, 59_800]; // median = 60_000 EUR
  const proofs = [];
  const verifiedPrices = [];
  for (let i = 0; i < 3; i++) {
    const { annEvent, attEvent } = makeMockSlotProof({
      oracleKey: f.oracles[i],
      eventId,
      slotEpoch: targetSlot,
      unit: "EUR",
      priceInt: prices[i],
    });
    const decoded = verifySlotAttestationProof({
      announcementEvent: annEvent,
      attestationEvent: attEvent,
      expectedEventId: eventId,
      expectedSlotEpoch: targetSlot,
      allowedOracles: new Set(f.oracles.map((o) => o.pubHex)),
    });
    assert.equal(decoded.price, prices[i]);
    proofs.push(decoded.proof);
    verifiedPrices.push(decoded.price);
  }
  const spotPrice = computeBlindSlotPrice(verifiedPrices);
  assert.equal(spotPrice, 60_000);

  // Phase 2 (Ark offchain): O1 is offline -> Round-2 automatically picks [user, O2, O3, server] leaf!
  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: hex.encode(f.vtxoScript.encode()),
    pkScriptHex: hex.encode(f.vtxoScript.pkScript),
    oracleQuorum: f.oracleQuorum,
    serverPubHex: f.serverKey.pubHex,
  });
  const byPub = new Map(f.oracles.map((k) => [k.pubHex, k]));
  const res = await collectOffchainDisputeSigs({
    manifest: f.manifest,
    disputeTimestamp: targetSlot,
    spot: spotPrice,
    tapTreeHex: hex.encode(f.vtxoScript.encode()),
    checkpointTapscript: f.checkpointTapscript,
    leaves,
    oracles: f.oracleQuorum.oracles,
    partyPubHex: f.userKey.pubHex,
    signParty: (h) => schnorrSign(f.userKey, h),
    targetSlotEpoch: targetSlot,
    slotAttestations: proofs,
    request: async (pub, params) => {
      assert.equal(params.manifest_version, 6);
      assert.equal(params.target_slot_epoch, targetSlot);
      assert.equal(params.slot_attestations.length, 3);
      if (pub === f.oracles[0].pubHex) throw new Error("oracle 1 offline");
      const ok = byPub.get(pub);
      return {
        ark_signature_hex: hex.encode(schnorrSign(ok, hex.decode(params.ark_sighash_hex))),
        ck_signature_hex: hex.encode(schnorrSign(ok, hex.decode(params.ck_sighash_hex))),
      };
    },
  });

  assert.equal(res.oracleSigsByPub.size, 2);
  assert.equal(res.usedFallbackLeaf, true);
  // Short gets 100 EUR + 12h * 3 bps/day (= 100.015 EUR) at 60,000 EUR/BTC = 166,692 sats!
  assert.equal(Number(res.built.userSats), 166_692);
  assert.equal(Number(res.built.lpSats), 200_000 - 166_692);

  // Add server sig and verify real BIP-342 tapscript verification on both Ark tx and checkpoint tx
  const { signedArkTx, signedCk } = attachOffchainDisputeSigs({
    built: res.built,
    leaf: res.leaf,
    partyPubHex: f.userKey.pubHex,
    partyArkSig: res.partyArkSig,
    partyCkSig: res.partyCkSig,
    oracleSigsByPub: res.oracleSigsByPub,
  });
  const leafHash = f.vtxoScript.findLeaf(res.leaf.scriptHex)[0];
  signedArkTx.updateInput(0, {
    tapScriptSig: [
      ...(signedArkTx.getInput(0).tapScriptSig || []),
      [
        { pubKey: f.serverKey.pubXOnly, leafHash: hex.decode(res.leaf.leafHashHex) },
        schnorrSign(f.serverKey, res.built.arkSighash),
      ],
    ],
  });
  signedCk.updateInput(0, {
    tapScriptSig: [
      ...(signedCk.getInput(0).tapScriptSig || []),
      [
        { pubKey: f.serverKey.pubXOnly, leafHash: hex.decode(res.leaf.leafHashHex) },
        schnorrSign(f.serverKey, res.built.ckSighash),
      ],
    ],
  });
  const requiredKeysHex = [
    f.userKey.pubHex,
    ...res.leaf.pubkeysHex,
    f.serverKey.pubHex,
  ];
  verifyTapscriptSignatures(signedCk, 0, requiredKeysHex);
  verifyTapscriptSignatures(signedArkTx, 0, requiredKeysHex);

  // Strict 1-of-3 rejection on L1 path
  const l1Leaves = leaves.filter((l) => l.mode === "l1" && l.partyPubHex === f.userKey.pubHex);
  const builtL1 = buildDisputeTx(f.manifest, {
    disputeTimestamp: targetSlot,
    spot: spotPrice,
    csvSequence: (1 << 22) | 1,
    targetSlotEpoch: targetSlot,
    slotAttestations: proofs,
  });
  const onlyOneRes = await collectDisputeSigs({
    manifest: f.manifest,
    built: builtL1,
    leaves: l1Leaves,
    controlBlockHex: l1Leaves[0].controlBlockHex,
    oracles: f.oracleQuorum.oracles,
    partyPubHex: f.userKey.pubHex,
    signParty: (h) => schnorrSign(f.userKey, h),
    request: async (pub, params) => {
      if (pub !== f.oracles[0].pubHex) throw new Error("offline");
      return { signature_hex: hex.encode(schnorrSign(byPub.get(pub), hex.decode(params.sighash_hex))) };
    },
  });
  assert.equal(oraclesSigned(onlyOneRes), 1);
  assert.throws(
    () => finalizeDisputeTx(builtL1, onlyOneRes.leaf, onlyOneRes.sigsByOracle),
    /needs all 3 of its oracles to sign|Missing 64-byte/
  );

  // LP side exit policy: blocked mid-term when user is short (LP is long), allowed when coin < 24h left or after term
  const basePos = {
    status: "open",
    side: "short",
    totalCollateralSats: 200_000,
    notionalUsd: 100,
    openedAt: f.openedAt,
    termSecs: 86_400,
    vtxoTxid: f.txid,
    vtxoVout: 0,
    disputeManifest: f.manifest,
  };
  const midCoinHealthy = {
    isSpent: false,
    isUnrolled: false,
    isSwept: false,
    expiresAt: (targetSlot + 48 * 3600) * 1000,
  };
  assert.equal(
    exitDecision(basePos, { coin: midCoinHealthy, spot: 60_000, cost: 1_000, asked: true, maxCost: 5_000, nowSecs: targetSlot }).exit,
    false
  );
  const midCoinExpiring = {
    isSpent: false,
    isUnrolled: false,
    isSwept: false,
    expiresAt: (targetSlot + 12 * 3600) * 1000,
  };
  assert.equal(
    exitDecision(basePos, { coin: midCoinExpiring, spot: 60_000, cost: 1_000, asked: true, maxCost: 5_000, nowSecs: targetSlot }).exit,
    true
  );
});

test("anti-abuse hardening: early_exit_fee_bps, kind:8882 parsing, 1-oracle grief escalation & LP auto-settle", async () => {
  const f = setupV6Fixture({ side: "short", currency: "USD" });
  const targetSlot = f.openedAt + 43_200; // 12h before ends_at

  // 1. early_exit_fee_bps deducts before ends_at, zero at/after ends_at
  const feeManifest = { ...f.manifest, early_exit_fee_bps: 25 };
  const builtEarlyFee = buildDisputeTx(feeManifest, {
    disputeTimestamp: targetSlot,
    spot: 100_000,
    csvSequence: (1 << 22) | 1,
  });
  const builtNoFee = buildDisputeTx(f.manifest, {
    disputeTimestamp: targetSlot,
    spot: 100_000,
    csvSequence: (1 << 22) | 1,
  });
  assert.ok(builtEarlyFee.userSats < builtNoFee.userSats, "25 bps early exit fee reduces short payout mid-term");
  const builtAtMaturity = buildDisputeTx(feeManifest, {
    disputeTimestamp: f.endsAt,
    spot: 100_000,
    csvSequence: (1 << 22) | 1,
  });
  const builtAtMaturityNoFee = buildDisputeTx(f.manifest, {
    disputeTimestamp: f.endsAt,
    spot: 100_000,
    csvSequence: (1 << 22) | 1,
  });
  assert.equal(builtAtMaturity.userSats, builtAtMaturityNoFee.userSats, "early exit fee is zero at maturity");

  // 2. parseBlindExitRequests verifies valid kind:8882 event and rejects forged signatures
  const mHashHex = hex.encode(computeDisputeManifestHash(f.manifest));
  const exitSigHex = hex.encode(
    schnorrSign(f.userKey, computeExitRequestHash(mHashHex, f.userKey.pubHex, targetSlot))
  );
  const makeKind8882 = (oracleKey, overrideContent = {}) => {
    const contentObj = {
      type: "p2pfiat-exit-request",
      vtxo_outpoint: f.manifest.vtxo_outpoint,
      contract_id: f.manifest.contract_id,
      manifest_hash_hex: mHashHex,
      oracle_pubkey_hex: oracleKey.pubHex,
      requester_pubkey_hex: f.userKey.pubHex,
      target_slot_epoch: targetSlot,
      exit_request_sig_hex: exitSigHex,
      locked_at: targetSlot - 300,
      dispute_mode: "ark",
      ...overrideContent,
    };
    const content = JSON.stringify(contentObj);
    const created_at = targetSlot - 300;
    const tags = [["x", f.manifest.vtxo_outpoint]];
    const raw = JSON.stringify([0, oracleKey.pubHex, created_at, 8882, tags, content]);
    const id = hex.encode(sha256Utf8(raw));
    const sig = hex.encode(schnorr.sign(hex.decode(id), hex.decode(oracleKey.privHex)));
    return { id, pubkey: oracleKey.pubHex, created_at, kind: 8882, tags, content, sig };
  };
  const valid8882 = makeKind8882(f.oracles[0]);
  const forged8882 = makeKind8882(f.oracles[1], { exit_request_sig_hex: "00".repeat(64) });
  const parsedLocks = parseBlindExitRequests([valid8882, forged8882], f.manifest.vtxo_outpoint, f.oracleQuorum.oracles, f.manifest);
  assert.equal(parsedLocks.length, 1);
  assert.equal(parsedLocks[0].oracle_pubkey_hex, f.oracles[0].pubHex);

  // 3. createBlindExitWatcher: escalates 1-oracle griefing lock to O2/O3, then auto-settles Phase 2 as LP
  let simNow = targetSlot - 120;
  let submittedCkTx = null;
  let finalized = false;
  let memPos = {
    positionId: "pos-v6-1",
    status: "open",
    side: "short",
    vtxoTxid: f.txid,
    vtxoVout: 0,
    contractTapTreeHex: hex.encode(f.vtxoScript.encode()),
    contractPkScriptHex: hex.encode(f.vtxoScript.pkScript),
    oracleQuorum: f.oracleQuorum,
    disputeManifest: f.manifest,
  };
  const mockStore = {
    read: () => ({ positions: { [memPos.positionId]: memPos } }),
    update: (fn) => fn({ positions: { [memPos.positionId]: memPos } }),
  };
  const escalatedTo = [];
  const relaysEvents = [valid8882];
  const watcher = createBlindExitWatcher({
    store: mockStore,
    arkProvider: {
      submitTx: async (arkB64, cks) => {
        submittedCkTx = { arkB64, cks };
        const ck = Transaction.fromPSBT(base64.decode(cks[0]));
        const leaves = disputeLeavesFromTapTree({
          tapTreeHex: memPos.contractTapTreeHex,
          pkScriptHex: memPos.contractPkScriptHex,
          oracleQuorum: f.oracleQuorum,
          serverPubHex: f.serverKey.pubHex,
        });
        const lpLeaf = leaves.find((l) => l.mode === "ark" && l.partyPubHex === f.lpKey.pubHex);
        // server signs the checkpoint for the chosen leaf
        const sighash = ck.preimageWitnessV1(
          0,
          [f.vtxoScript.pkScript],
          0,
          [200_000n],
          -1,
          lpLeaf.script,
          0xc0
        );
        ck.updateInput(0, {
          tapScriptSig: [
            ...(ck.getInput(0).tapScriptSig || []),
            [{ pubKey: f.serverKey.pubXOnly, leafHash: hex.decode(lpLeaf.leafHashHex) }, schnorrSign(f.serverKey, sighash)],
          ],
        });
        const parsedArk = Transaction.fromPSBT(base64.decode(arkB64));
        const arkWitness = parsedArk.getInput(0).witnessUtxo;
        const arkSighash = parsedArk.preimageWitnessV1(
          0,
          [arkWitness.script],
          0,
          [arkWitness.amount],
          -1,
          lpLeaf.script,
          0xc0
        );
        parsedArk.updateInput(0, {
          tapScriptSig: [
            ...(parsedArk.getInput(0).tapScriptSig || []),
            [{ pubKey: f.serverKey.pubXOnly, leafHash: hex.decode(lpLeaf.leafHashHex) }, schnorrSign(f.serverKey, arkSighash)],
          ],
        });
        return {
          arkTxid: parsedArk.id,
          finalArkTx: base64.encode(parsedArk.toPSBT()),
          signedCheckpointTxs: [base64.encode(ck.toPSBT())],
        };
      },
      finalizeTx: async () => {
        finalized = true;
      },
    },
    lpKey: f.lpKey,
    serverXOnly: f.serverKey.pubXOnly,
    checkpointTapscript: f.checkpointTapscript,
    fetchExitRequests: async () => relaysEvents,
    requestExit: async (pub, params) => {
      escalatedTo.push(pub);
      assert.equal(params.exit_request_sig_hex, exitSigHex);
      return { target_slot_epoch: targetSlot };
    },
    fetchSlotProofs: async () => ({
      proofs: [],
      pricesByOracle: new Map([
        [f.oracles[0].pubHex, 100_000],
        [f.oracles[1].pubHex, 100_000],
        [f.oracles[2].pubHex, 100_000],
      ]),
    }),
    requestDisputeSig: async (pub, params) => {
      const ok = f.oracles.find((o) => o.pubHex === pub);
      return {
        ark_signature_hex: hex.encode(schnorrSign(ok, hex.decode(params.ark_sighash_hex))),
        ck_signature_hex: hex.encode(schnorrSign(ok, hex.decode(params.ck_sighash_hex))),
      };
    },
    nowSecs: () => simNow,
    log: { log: () => {}, warn: () => {} },
  });

  // Step A: guard refuses cooperative close when even 1 oracle locked kind:8882
  assert.equal(await watcher.hasActiveBlindExit(memPos), true);

  // Step B: partial 1-oracle lock triggers escalation to O2 + O3
  const step1 = await watcher.checkPosition(memPos);
  assert.equal(step1.status, "locked");
  assert.deepEqual(escalatedTo.sort(), [f.oracles[1].pubHex, f.oracles[2].pubHex].sort());
  assert.equal(memPos.blindExitLock.lockedOracles.length, 3);

  // Step C: once slot matures, LP watcher automatically settles offchain and closes the contract
  simNow = targetSlot + 5;
  const step2 = await watcher.checkPosition(memPos);
  assert.equal(step2.status, "settled");
  assert.equal(finalized, true);
  assert.ok(submittedCkTx?.arkB64);
  assert.equal(memPos.status, "closed");
  assert.equal(memPos.settledBlindExit, true);
});

test("requestBlindExit retries only transiently-failed oracles (e.g. Arkade /v1/info timeout) and never retries permanent refusals", async () => {
  const f = setupV6Fixture({ side: "short", currency: "USD" });
  const targetSlot = f.openedAt + 600;
  const callsByPub = new Map();

  const phase1 = await requestBlindExit({
    manifest: f.manifest,
    requesterPubHex: f.userKey.pubHex,
    signExitRequest: (h) => schnorrSign(f.userKey, h),
    targetSlotEpoch: targetSlot,
    disputeMode: "ark",
    oracles: f.oracleQuorum.oracles,
    retryDelayMs: 10,
    nowSecsFn: () => targetSlot - 120,
    request: async (pub, params) => {
      const n = (callsByPub.get(pub) || 0) + 1;
      callsByPub.set(pub, n);
      assert.equal(params.target_slot_epoch, targetSlot);
      if (pub === f.oracles[0].pubHex) {
        return { target_slot_epoch: targetSlot, locked: true };
      }
      if (n === 1) {
        throw new Error(
          "cannot check the coin on Arkade: error sending request for url (https://mutinynet.arkade.sh/v1/info): operation timed out"
        );
      }
      return { target_slot_epoch: targetSlot, locked: true };
    },
  });

  assert.equal(phase1.locks.length, 3);
  assert.deepEqual(phase1.errors, []);
  assert.equal(callsByPub.get(f.oracles[0].pubHex), 1, "already-locked oracle must not be retried");
  assert.equal(callsByPub.get(f.oracles[1].pubHex), 2);
  assert.equal(callsByPub.get(f.oracles[2].pubHex), 2);

  // Permanent error (e.g. coin already spent) is not retried
  const permCalls = new Map();
  const phase1Perm = await requestBlindExit({
    manifest: f.manifest,
    requesterPubHex: f.userKey.pubHex,
    signExitRequest: (h) => schnorrSign(f.userKey, h),
    targetSlotEpoch: targetSlot,
    disputeMode: "ark",
    oracles: f.oracleQuorum.oracles,
    retryDelayMs: 10,
    nowSecsFn: () => targetSlot - 120,
    request: async (pub) => {
      permCalls.set(pub, (permCalls.get(pub) || 0) + 1);
      if (pub === f.oracles[0].pubHex) return { target_slot_epoch: targetSlot, locked: true };
      throw new Error("the coin is already spent on Arkade");
    },
  });
  assert.equal(phase1Perm.locks.length, 1);
  assert.equal(phase1Perm.errors.length, 2);
  assert.equal(permCalls.get(f.oracles[1].pubHex), 1);
  assert.equal(permCalls.get(f.oracles[2].pubHex), 1);
});
