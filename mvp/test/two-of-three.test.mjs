// Unlocking a contract takes two of three parties: the user, the LP, a majority of the oracles.
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import { buildDisputeManifest, buildDisputeSpec, buildDlcContractScript } from "../src/contract.mjs";
import { computeDisputeManifestHash, disputeLeavesFromTapTree } from "../web/src/dispute-manifest.js";
import { buildDisputeTx, collectDisputeSigs, finalizeDisputeTx, oraclesSigned } from "../web/src/dispute-exit.js";

const NOW = 1_796_000_000;
const [user, lp, server, thief] = Array.from({ length: 4 }, () => randomEvenKey());

function contract(n, k) {
  const oracles = Array.from({ length: n }, () => randomEvenKey());
  const quorum = { threshold: k, oracles: oracles.map((o) => ({ pubkey: o.pubHex })) };
  const built = buildDlcContractScript(user.pubXOnly, lp.pubXOnly, server.pubXOnly, 2048n, quorum);
  const tree = { tapTreeHex: hex.encode(built.vtxoScript.encode()), pkScriptHex: hex.encode(built.vtxoScript.pkScript), oracleQuorum: quorum };
  return { ...built, oracles, quorum, tree, leaves: disputeLeavesFromTapTree(tree) };
}

/** Runs a `<csv> CSV DROP <pk> CHECKSIGVERIFY ... <pk> CHECKSIG` leaf like Bitcoin does. */
function runLeaf(scriptBytes, stackIn, sighash) {
  const stack = [...stackIn];
  for (const op of btc.Script.decode(scriptBytes)) {
    if (op instanceof Uint8Array || typeof op === "number") stack.push(op);
    else if (op === "DROP") stack.pop();
    else if (op === "CHECKSEQUENCEVERIFY") continue;
    else {
      const pk = stack.pop();
      const sig = stack.pop();
      const ok = sig?.length === 64 && schnorr.verify(sig, sighash, pk);
      if (op === "CHECKSIGVERIFY" && !ok) return false;
      if (op === "CHECKSIG") stack.push(ok);
    }
  }
  return stack.length === 1 && stack[0] === true;
}

test("every path of the contract needs two of three parties", () => {
  for (const [n, k, count] of [[3, 2, 6], [5, 3, 20], [7, 4, 70]]) {
    const c = contract(n, k);
    const oracleSet = new Set(c.oracles.map((o) => o.pubHex));
    let disputes = 0;
    for (const script of c.vtxoScript.scripts) {
      const keys = btc.Script.decode(script).filter((x) => x instanceof Uint8Array && x.length === 32).map((x) => hex.encode(x));
      const parties = [keys.includes(user.pubHex), keys.includes(lp.pubHex), keys.filter((x) => oracleSet.has(x)).length >= k];
      assert.ok(parties.filter(Boolean).length >= 2, `${n}/${k}: a path with one party only`);
      if (parties[2]) disputes++;
    }
    assert.equal(disputes, count);
    assert.equal(c.leaves.length, count);
    assert.equal(c.disputeClosure.allLeaves.length, count);
    // every group of oracles has a path with the user and one with the LP
    for (const party of [user, lp]) {
      const groups = c.leaves.filter((l) => l.partyPubHex === party.pubHex).map((l) => l.pubkeysHex.join());
      assert.equal(new Set(groups).size, count / 2);
    }
    assert.deepEqual(c.leaves.map((l) => l.leafHashHex).sort(), c.disputeClosure.leafHashesHex);
  }
});

function signedManifest(c, { endsAt = NOW - 1 } = {}) {
  const m = buildDisputeManifest({
    contractId: "pos-1", txid: "ab".repeat(32), currency: "USD", side: "short", totalSats: 40_000, notional: 12, openedAt: NOW - 86_400,
    fundingBps: 3, userPubHex: user.pubHex, lpKey: lp, contractScript: c.vtxoScript, disputeClosure: c.disputeClosure, endsAt,
  });
  assert.equal(m.manifest_version, 4);
  return { ...m, user_manifest_sig_hex: hex.encode(schnorrSign(user, computeDisputeManifestHash(m))) };
}
const collect = (c, m, built, key, over = {}) =>
  collectDisputeSigs({
    manifest: m, built, leaves: c.leaves, oracles: c.quorum.oracles, partyPubHex: key.pubHex, signParty: (h) => schnorrSign(key, h),
    request: async (pub, p) => {
      const o = c.oracles.find((x) => x.pubHex === pub);
      return { signature_hex: hex.encode(schnorrSign(o, built.leafSighash(hex.decode(p.dispute_script_hex)))) };
    },
    ...over,
  });

test("user and oracles, or LP and oracles, get a transaction that Bitcoin accepts", async () => {
  for (const [n, k] of [[3, 2], [5, 3]]) {
    const c = contract(n, k);
    const m = signedManifest(c);
    for (const key of [user, lp]) {
      const built = buildDisputeTx(m, { disputeTimestamp: NOW, spot: 60_000, csvSequence: c.disputeClosure.csvSequence });
      const res = await collect(c, m, built, key);
      assert.equal(oraclesSigned(res), k);
      const tx = btc.Transaction.fromRaw(hex.decode(finalizeDisputeTx(built, res.leaf, res.sigsByOracle)), { allowUnknownInputs: true });
      const wit = tx.getInput(0).finalScriptWitness;
      const script = wit.at(-2);
      const sighash = built.leafSighash(script);
      assert.ok(runLeaf(script, wit.slice(0, -2), sighash));
      // the same witness without the party's signature, or with another's, is worthless
      const own = wit.length - 3;
      assert.ok(schnorr.verify(wit[own], sighash, key.pubXOnly));
      for (const bad of [new Uint8Array(0), schnorrSign(thief, sighash), schnorrSign(c.oracles[0], sighash)]) {
        assert.equal(runLeaf(script, [...wit.slice(0, own), bad], sighash), false);
      }
      // the control block leads to the contract's address
      assert.equal(hex.encode(wit.at(-1)), res.leaf.controlBlockHex);
    }
  }
});

test("an oracle that is offline is replaced by another group with the same party", async () => {
  const c = contract(3, 2);
  const m = signedManifest(c);
  const built = buildDisputeTx(m, { disputeTimestamp: NOW, spot: 60_000, csvSequence: c.disputeClosure.csvSequence });
  const gone = c.oracles[0].pubHex;
  const res = await collect(c, m, built, user, {
    request: async (pub, p) => {
      if (pub === gone) throw new Error("timeout");
      return { signature_hex: hex.encode(schnorrSign(c.oracles.find((x) => x.pubHex === pub), built.leafSighash(hex.decode(p.dispute_script_hex)))) };
    },
  });
  assert.ok(!res.leaf.pubkeysHex.includes(gone));
  assert.equal(res.leaf.partyPubHex, user.pubHex);
  finalizeDisputeTx(built, res.leaf, res.sigsByOracle);
});

test("the oracles alone, or with a stranger, get nothing", async () => {
  const c = contract(3, 2);
  const m = signedManifest(c);
  const built = buildDisputeTx(m, { disputeTimestamp: NOW, spot: 60_000, csvSequence: c.disputeClosure.csvSequence });
  await assert.rejects(collect(c, m, built, thief), /no dispute path for this party/);
  for (const signParty of [null, () => null, (h) => schnorrSign(thief, h)]) {
    const asked = [];
    const res = await collect(c, m, built, user, { signParty, request: async (pub) => void asked.push(pub) });
    assert.equal(asked.length, 0, "no oracle is asked without the party's signature");
    assert.throws(() => finalizeDisputeTx(built, res.leaf, res.sigsByOracle), /missing/);
  }
});

test("the watchtower's package has every path, and older contracts are rebuilt as they were", () => {
  const c = contract(3, 2);
  const spec = buildDisputeSpec(c.vtxoScript, c.disputeClosure, c.quorum);
  assert.equal(spec.leaves.length, 6);
  const old = buildDlcContractScript(user.pubXOnly, lp.pubXOnly, server.pubXOnly, 2048n, c.quorum, { partyLeaves: false });
  assert.equal(old.disputeClosure.allLeaves.length, 3);
  assert.equal(old.disputeClosure.version, 3);
  assert.notEqual(hex.encode(old.vtxoScript.pkScript), hex.encode(c.vtxoScript.pkScript));
  const leaves = disputeLeavesFromTapTree({ tapTreeHex: hex.encode(old.vtxoScript.encode()), pkScriptHex: hex.encode(old.vtxoScript.pkScript), oracleQuorum: c.quorum });
  assert.ok(leaves.length === 3 && leaves.every((l) => l.partyPubHex === null));
});

test("manifest v4 hash matches the oracles' (vector shared with nostracle and the watchtower)", () => {
  const m = {
    contract_id: "pos-vector-1", vtxo_outpoint: `${"aa".repeat(32)}:0`, currency: "USD", side: "short", total_collateral_sats: 333_334,
    notional_fiat: 100, opened_at: 1_795_000_000, funding_rate_bps_per_day: 3, user_pubkey_hex: "11".repeat(32), lp_pubkey_hex: "22".repeat(32),
    vtxo_pk_script_hex: `5120${"33".repeat(32)}`, dispute_script_hex: "51", user_payout_script_hex: `5120${"44".repeat(32)}`,
    lp_payout_script_hex: `5120${"55".repeat(32)}`, manifest_version: 4, ends_at: 1_795_086_400,
    dispute_leaf_hashes_hex: ["bb".repeat(32), "aa".repeat(32), "CC".repeat(32)],
  };
  assert.equal(hex.encode(computeDisputeManifestHash(m)), "f0ad3dc1ff9de0156c0ebe1b5610967fc5e2930c3563ecce34406b33743d01bf");
});
