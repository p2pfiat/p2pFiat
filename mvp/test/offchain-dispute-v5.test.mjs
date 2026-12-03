import test from "node:test";
import assert from "node:assert/strict";
import { CSVMultisigTapscript, Transaction, verifyTapscriptSignatures } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { keyFromHex, schnorrSign } from "../src/crypto.mjs";
import { buildDefaultArkScript, buildDlcContractScript, buildDisputeManifest } from "../src/contract.mjs";
import { checkManifest, payoutScriptHex } from "../web/src/contract-check.js";
import {
  computeDisputeManifestHash,
  disputeLeafHashHex,
  disputeLeavesFromTapTree,
} from "../web/src/dispute-manifest.js";
import { parseOffchainDisputeLeaf } from "../web/src/dispute-witness.js";
import {
  attachOffchainDisputeSigs,
  buildOffchainDisputeTx,
  collectOffchainDisputeSigs,
} from "../web/src/dispute-exit.js";
import { evaluatePositionExitPolicy } from "../web/src/l1-exit.js";

function setupV5Fixture() {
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
  const openedAt = 1_795_000_000;
  const endsAt = openedAt + 86_400;
  const userArk = buildDefaultArkScript(userKey.pubXOnly, serverKey.pubXOnly, exitDelaySecs);
  const lpArk = buildDefaultArkScript(lpKey.pubXOnly, serverKey.pubXOnly, exitDelaySecs);
  const checkpointTapscript = CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: BigInt(exitDelaySecs) },
    pubkeys: [serverKey.pubXOnly],
  });

  const { vtxoScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
    userKey.pubXOnly,
    lpKey.pubXOnly,
    serverKey.pubXOnly,
    exitDelaySecs,
    oracleQuorum,
    { offchainDisputeV5: true }
  );

  const txid = "cc".repeat(32);
  const manifest = buildDisputeManifest({
    contractId: "pos-v5-1",
    txid,
    currency: "USD",
    side: "short",
    totalSats: 200_000,
    notional: 100,
    openedAt,
    fundingBps: 3,
    userPubHex: userKey.pubHex,
    lpKey,
    contractScript: vtxoScript,
    disputeClosure,
    endsAt,
    userArkScriptHex: hex.encode(userArk.pkScript),
    lpArkScriptHex: hex.encode(lpArk.pkScript),
    arkServerPubkeyHex: serverKey.pubHex,
  });
  manifest.user_manifest_sig_hex = hex.encode(schnorrSign(userKey, computeDisputeManifestHash(manifest)));

  return {
    userKey,
    lpKey,
    serverKey,
    oraclesByPub: new Map([
      [o1.pubHex, o1],
      [o2.pubHex, o2],
      [o3.pubHex, o3],
    ]),
    oracleQuorum,
    exitDelaySecs,
    openedAt,
    endsAt,
    userArk,
    lpArk,
    checkpointTapscript,
    vtxoScript,
    settleClosure,
    exitClosure,
    disputeClosure,
    manifest,
    tapTreeHex: hex.encode(vtxoScript.encode()),
    pkScriptHex: hex.encode(vtxoScript.pkScript),
  };
}

test("manifest v5 hash matches Watchtower Rust cross-language vector & checkManifest rejects tampering", () => {
  const vectorManifest = {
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
    manifest_version: 5,
    dispute_leaf_hashes_hex: ["bb".repeat(32), "aa".repeat(32), "CC".repeat(32)],
    ends_at: 1_795_086_400,
    user_ark_script_hex: `5120${"66".repeat(32)}`,
    lp_ark_script_hex: `5120${"77".repeat(32)}`,
    ark_server_pubkey_hex: "88".repeat(32),
  };
  assert.equal(
    hex.encode(computeDisputeManifestHash(vectorManifest)),
    "dc4f75b389beb2c65faf244513a7a7d22573c5159625998c0fbfcbee31535341"
  );

  const fx = setupV5Fixture();
  assert.equal(fx.manifest.manifest_version, 5);
  checkManifest(fx.manifest, {
    contractId: "pos-v5-1",
    outpoint: `${"cc".repeat(32)}:0`,
    currency: "USD",
    side: "short",
    totalSats: 200_000,
    notional: 100,
    fundingBps: 3,
    userPubHex: fx.userKey.pubHex,
    lpPubHex: fx.lpKey.pubHex,
    pkScriptHex: fx.pkScriptHex,
    leafHashesHex: fx.disputeClosure.leafHashesHex,
    nowSecs: fx.openedAt + 10,
    endsAt: fx.endsAt,
    version: 5,
    userArkScriptHex: hex.encode(fx.userArk.pkScript),
    lpArkScriptHex: hex.encode(fx.lpArk.pkScript),
    arkServerPubkeyHex: fx.serverKey.pubHex,
  });

  // Spoofed Ark payout script or server key must be rejected.
  assert.throws(
    () =>
      checkManifest(fx.manifest, {
        contractId: "pos-v5-1",
        outpoint: `${"cc".repeat(32)}:0`,
        currency: "USD",
        side: "short",
        totalSats: 200_000,
        notional: 100,
        fundingBps: 3,
        userPubHex: fx.userKey.pubHex,
        lpPubHex: fx.lpKey.pubHex,
        pkScriptHex: fx.pkScriptHex,
        leafHashesHex: fx.disputeClosure.leafHashesHex,
        nowSecs: fx.openedAt + 10,
        endsAt: fx.endsAt,
        version: 5,
        userArkScriptHex: payoutScriptHex(fx.lpKey.pubHex),
        lpArkScriptHex: hex.encode(fx.lpArk.pkScript),
        arkServerPubkeyHex: fx.serverKey.pubHex,
      }),
    /user Ark script/i
  );
});

test("disputeLeavesFromTapTree separates v5 L1 CSV leaves & Ark offchain leaves without misclassifying settle", () => {
  const fx = setupV5Fixture();
  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: fx.tapTreeHex,
    pkScriptHex: fx.pkScriptHex,
    oracleQuorum: fx.oracleQuorum,
    serverPubHex: fx.serverKey.pubHex,
  });

  const l1 = leaves.filter((l) => l.mode === "l1");
  const ark = leaves.filter((l) => l.mode === "ark");
  assert.equal(l1.length, 6); // 2 parties * C(3,2)
  assert.equal(ark.length, 6); // 2 parties * C(3,2)
  assert.equal(leaves.some((l) => l.scriptHex === hex.encode(fx.settleClosure.script)), false);

  // parseOffchainDisputeLeaf rejects L1 CSV leaves and foreign server pubkeys.
  assert.throws(() => parseOffchainDisputeLeaf(l1[0].script, fx.serverKey.pubHex), /Unrecognised/);
  assert.throws(() => parseOffchainDisputeLeaf(ark[0].script, "99".repeat(32)), /server pubkey/i);
});

test("v5 offchain dispute collects Round-2 fallback sigs on (arkTx, ck), co-signs as Ark server & passes verifyTapscriptSignatures", async () => {
  const fx = setupV5Fixture();
  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: fx.tapTreeHex,
    pkScriptHex: fx.pkScriptHex,
    oracleQuorum: fx.oracleQuorum,
    serverPubHex: fx.serverKey.pubHex,
  });
  const o1Pub = fx.oracleQuorum.oracles[0].pubkey;

  // Simulate NIP-17 oracle RPC: oracle O1 is offline; O2 & O3 verify party sigs & sign both txs.
  const request = async (oraclePubHex, params) => {
    const pk = oraclePubHex.toLowerCase();
    if (pk === o1Pub) throw new Error("timeout");
    assert.equal(params.dispute_mode, "ark");
    assert.equal(params.miner_fee_sats, 0);
    assert.equal(params.manifest_version, 5);
    assert.ok(params.party_ark_sig_hex && params.party_ck_sig_hex);
    // Arkade's checkpoint leaf, which the Nostracle needs to rebuild the checkpoint output
    assert.equal(params.checkpoint_tapscript_hex, hex.encode(fx.checkpointTapscript.script));

    const oKey = fx.oraclesByPub.get(pk);
    return {
      ark_signature_hex: hex.encode(schnorrSign(oKey, hex.decode(params.ark_sighash_hex))),
      ck_signature_hex: hex.encode(schnorrSign(oKey, hex.decode(params.ck_sighash_hex))),
    };
  };

  const collected = await collectOffchainDisputeSigs({
    manifest: fx.manifest,
    disputeTimestamp: fx.openedAt + 1_800,
    spot: 100_000,
    tapTreeHex: fx.tapTreeHex,
    checkpointTapscript: fx.checkpointTapscript,
    leaves,
    oracles: fx.oracleQuorum.oracles,
    request,
    partyPubHex: fx.userKey.pubHex,
    signParty: (sighash) => schnorrSign(fx.userKey, sighash),
  });

  assert.equal(collected.usedFallbackLeaf, true);
  assert.equal(collected.leaf.mode, "ark");
  assert.equal(collected.leaf.partyPubHex, fx.userKey.pubHex);
  assert.equal(collected.oracleSigsByPub.size, 2);
  assert.equal(collected.built.userSats + collected.built.lpSats, 200_000n);
  assert.equal(hex.encode(collected.built.arkTx.getOutput(0).script), hex.encode(fx.userArk.pkScript));
  assert.equal(hex.encode(collected.built.arkTx.getOutput(1).script), hex.encode(fx.lpArk.pkScript));

  const { signedArkTx, signedCk } = attachOffchainDisputeSigs({
    built: collected.built,
    leaf: collected.leaf,
    partyPubHex: fx.userKey.pubHex,
    partyArkSig: collected.partyArkSig,
    partyCkSig: collected.partyCkSig,
    oracleSigsByPub: collected.oracleSigsByPub,
  });

  // Simulate Arkade server checking & adding its own signatures for ALL 4 keys in the Ark dispute leaf!
  const leafHash = hex.decode(disputeLeafHashHex(collected.leaf.script));
  const srvCkSig = schnorrSign(fx.serverKey, collected.built.ckSighash);
  const srvArkSig = schnorrSign(fx.serverKey, collected.built.arkSighash);
  const attachSrv = (psbtTx, sig) => {
    const existing = [...psbtTx.getInput(0).tapScriptSig];
    existing.push([{ pubKey: fx.serverKey.pubXOnly, leafHash }, sig]);
    psbtTx.updateInput(0, { tapScriptSig: existing });
  };
  attachSrv(signedCk, srvCkSig);
  attachSrv(signedArkTx, srvArkSig);

  const requiredKeysHex = [
    fx.userKey.pubHex,
    ...collected.leaf.pubkeysHex,
    fx.serverKey.pubHex,
  ];
  verifyTapscriptSignatures(signedCk, 0, requiredKeysHex);
  verifyTapscriptSignatures(signedArkTx, 0, requiredKeysHex);
});

test("negative checks: forged oracle ck_signature, v4 manifest rejected offchain & policy v5 vs v4", async () => {
  const fx = setupV5Fixture();
  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: fx.tapTreeHex,
    pkScriptHex: fx.pkScriptHex,
    oracleQuorum: fx.oracleQuorum,
    serverPubHex: fx.serverKey.pubHex,
  });

  // Forged checkpoint signature must fail verification inside collectOffchainDisputeSigs.
  const evil = keyFromHex("99".repeat(32));
  const collectedBad = await collectOffchainDisputeSigs({
    manifest: fx.manifest,
    disputeTimestamp: fx.openedAt + 100,
    spot: 100_000,
    tapTreeHex: fx.tapTreeHex,
    checkpointTapscript: fx.checkpointTapscript,
    leaves,
    oracles: fx.oracleQuorum.oracles,
    request: async (pub, params) => {
      const oKey = fx.oraclesByPub.get(pub.toLowerCase());
      return {
        ark_signature_hex: hex.encode(schnorrSign(oKey, hex.decode(params.ark_sighash_hex))),
        ck_signature_hex: hex.encode(schnorrSign(evil, hex.decode(params.ck_sighash_hex))),
      };
    },
    partyPubHex: fx.userKey.pubHex,
    signParty: (sighash) => schnorrSign(fx.userKey, sighash),
  });
  assert.equal(collectedBad.signedAny, false);
  assert.ok(collectedBad.errors.some((e) => /invalid BIP-340 ck_signature_hex/i.test(e)));

  // v4 manifest refused for offchain Ark dispute.
  assert.throws(
    () =>
      buildOffchainDisputeTx(
        { ...fx.manifest, manifest_version: 4 },
        {
          disputeTimestamp: fx.openedAt + 100,
          spot: 100_000,
          leaf: leaves.find((l) => l.mode === "ark"),
          tapTreeHex: fx.tapTreeHex,
          checkpointTapscript: fx.checkpointTapscript,
        }
      ),
    /requires a v5 manifest/i
  );

  // Policy engine checks for v5 vs v4.
  const v5Pos = { positionId: "p5", onchain: false, disputeScriptHex: "aa", disputeManifest: { manifest_version: 5 } };
  const v4Pos = { positionId: "p4", onchain: false, disputeScriptHex: "aa", disputeManifest: { manifest_version: 4 } };
  const pV5ArkOnline = evaluatePositionExitPolicy({ pos: v5Pos, arkOnline: true, lpState: "offline" });
  assert.equal(pV5ArkOnline.canForceExitDlcOnArk, true);
  assert.equal(pV5ArkOnline.requiresArkExitFirst, false);

  const pV5ArkOffline = evaluatePositionExitPolicy({ pos: v5Pos, arkOnline: false, lpState: "offline" });
  assert.equal(pV5ArkOffline.canForceExitDlcOnArk, false);
  assert.equal(pV5ArkOffline.requiresArkExitFirst, true);

  const pV4 = evaluatePositionExitPolicy({ pos: v4Pos, arkOnline: true, lpState: "offline" });
  assert.equal(pV4.canForceExitDlcOnArk, false);
  assert.equal(pV4.requiresArkExitFirst, true);
});
