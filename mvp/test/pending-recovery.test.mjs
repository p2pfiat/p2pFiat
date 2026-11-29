/**
 * Recovering a submitted-but-unfinalized Arkade tx (`web/src/pending-recovery.js`): each party
 * finds and signs only its own checkpoint, keeps the server's signature, and the pending tx is
 * checked against the expected ark txid.
 */
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { randomEvenKey, tapLeafHash } from "../src/crypto.mjs";
import { parsePendingTx, ownCheckpointIndex, signCheckpoint, tapLeafHashOf, hasValidSignatureFrom, checkpointOwnerKey, contributionOf } from "../web/src/pending-recovery.js";

const user = randomEvenKey();
const lp = randomEvenKey();
const server = randomEvenKey();
const collabLeaf = (k) => btc.Script.encode([k.pubXOnly, "CHECKSIGVERIFY", server.pubXOnly, "CHECKSIG"]);
const pay = (k) => btc.p2tr(server.pubXOnly, [{ script: collabLeaf(k) }], undefined, true);
const p2tr = (k) => pay(k).script;

// one checkpoint per party: spends that party's coin into a checkpoint output
function checkpoint(owner, coinTxid, amount) {
  const tx = new btc.Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({
    txid: coinTxid,
    index: 0,
    witnessUtxo: { script: p2tr(owner), amount },
    tapLeafScript: pay(owner).tapLeafScript,
  });
  tx.addOutput({ script: p2tr(owner), amount });
  // the server already signed (as in getPendingTxs' signedCheckpointTxs)
  const leaf = collabLeaf(owner);
  const sh = tx.preimageWitnessV1(0, [p2tr(owner)], btc.SigHash.DEFAULT, [amount], -1, leaf, 0xc0);
  tx.updateInput(0, {
    tapScriptSig: [[{ pubKey: server.pubXOnly, leafHash: tapLeafHash(leaf) }, schnorr.sign(sh, hex.decode(server.privHex))]],
  });
  return tx;
}
assert.equal(hex.encode(tapLeafHashOf(collabLeaf(user))), hex.encode(tapLeafHash(collabLeaf(user))), "leaf hash matches crypto.mjs");
const ckUser = checkpoint(user, "11".repeat(32), 17_040n);
const ckLp = checkpoint(lp, "22".repeat(32), 16_719n);

const arkTx = new btc.Transaction({ version: 3, allowUnknownOutputs: true });
arkTx.addInput({ txid: ckUser.id, index: 0, witnessUtxo: ckUser.getOutput(0) });
arkTx.addInput({ txid: ckLp.id, index: 0, witnessUtxo: ckLp.getOutput(0) });
arkTx.addOutput({ script: p2tr(user), amount: 6_748n });
const b64 = (t) => base64.encode(t.toPSBT());

const pend = { arkTxid: arkTx.id, finalArkTxB64: b64(arkTx), checkpointsB64: [b64(ckUser), b64(ckLp)] };
const { checkpoints } = parsePendingTx(pend);
assert.equal(checkpoints.length, 2);

// a pending tx for another txid, or a checkpoint the ark tx does not spend, is refused
assert.throws(() => parsePendingTx({ ...pend, arkTxid: "ab".repeat(32) }), /expected/);
const stray = checkpoint(user, "33".repeat(32), 1_000n);
assert.throws(() => parsePendingTx({ ...pend, checkpointsB64: [b64(ckUser), b64(stray)] }), /not spent by ark tx/);

// each party finds only its own checkpoint
assert.equal(ownCheckpointIndex(checkpoints, hex.encode(p2tr(user))), 0);
assert.equal(ownCheckpointIndex(checkpoints, hex.encode(p2tr(lp))), 1);
assert.equal(ownCheckpointIndex(checkpoints, hex.encode(p2tr(server))), -1);

// signing adds a valid owner signature and keeps the server's
for (const [owner, i, amount] of [[user, 0, 17_040n], [lp, 1, 16_719n]]) {
  const signedB64 = signCheckpoint(checkpoints[i], { privHex: owner.privHex, leafScript: collabLeaf(owner) });
  const signed = btc.Transaction.fromPSBT(base64.decode(signedB64), { allowUnknownOutputs: true });
  const sigs = signed.getInput(0).tapScriptSig;
  assert.equal(sigs.length, 2, "server + owner");
  const mine = sigs.find(([k]) => hex.encode(k.pubKey) === hex.encode(owner.pubXOnly));
  const sh = signed.preimageWitnessV1(0, [p2tr(owner)], btc.SigHash.DEFAULT, [amount], -1, collabLeaf(owner), 0xc0);
  assert.ok(schnorr.verify(mine[1], sh, owner.pubXOnly), "owner signature verifies");
  assert.ok(sigs.some(([k]) => hex.encode(k.pubKey) === hex.encode(server.pubXOnly)), "server signature kept");
  // signing twice does not duplicate the owner's entry
  const again = signCheckpoint(signed, { privHex: owner.privHex, leafScript: collabLeaf(owner) });
  assert.equal(btc.Transaction.fromPSBT(base64.decode(again), { allowUnknownOutputs: true }).getInput(0).tapScriptSig.length, 2);
}

// the counterparty's key is read from its checkpoint
assert.equal(checkpointOwnerKey(ckLp), hex.encode(lp.pubXOnly));
assert.equal(checkpointOwnerKey(ckUser), hex.encode(user.pubXOnly));

// "the LP signed exactly this ark tx": a valid LP signature on its input, not someone else's
const signedArk = btc.Transaction.fromPSBT(arkTx.toPSBT(), { allowUnknownOutputs: true });
signedArk.updateInput(1, { tapLeafScript: pay(lp).tapLeafScript });
const prevScripts = [0, 1].map((i) => signedArk.getInput(i).witnessUtxo.script);
const prevAmounts = [0, 1].map((i) => signedArk.getInput(i).witnessUtxo.amount);
assert.equal(hasValidSignatureFrom(signedArk, lp.pubXOnly), false, "unsigned: no");
const sh = signedArk.preimageWitnessV1(1, prevScripts, btc.SigHash.DEFAULT, prevAmounts, -1, collabLeaf(lp), 0xc0);
signedArk.updateInput(1, { tapScriptSig: [[{ pubKey: lp.pubXOnly, leafHash: tapLeafHash(collabLeaf(lp)) }, schnorr.sign(sh, hex.decode(lp.privHex))]] });
assert.equal(hasValidSignatureFrom(signedArk, lp.pubXOnly), true, "LP signature verifies");
assert.equal(hasValidSignatureFrom(signedArk, user.pubXOnly), false, "nobody else's");
const forged = btc.Transaction.fromPSBT(arkTx.toPSBT(), { allowUnknownOutputs: true });
forged.updateInput(1, { tapLeafScript: pay(lp).tapLeafScript });
forged.updateInput(1, { tapScriptSig: [[{ pubKey: lp.pubXOnly, leafHash: tapLeafHash(collabLeaf(lp)) }, schnorr.sign(new Uint8Array(32), hex.decode(lp.privHex))]] });
assert.equal(hasValidSignatureFrom(forged, lp.pubXOnly), false, "a signature over something else does not count");

// contributions: coin in minus change back (the reported d03bdca8 shape)
const ckU = checkpoint(user, "44".repeat(32), 16_861n);
const ckL = checkpoint(lp, "55".repeat(32), 231_528n);
const lock = new btc.Transaction({ version: 3, allowUnknownOutputs: true });
lock.addInput({ txid: ckU.id, index: 0, witnessUtxo: ckU.getOutput(0) });
lock.addInput({ txid: ckL.id, index: 0, witnessUtxo: ckL.getOutput(0) });
lock.addOutput({ script: p2tr(server), amount: 16_866n }); // contract
lock.addOutput({ script: p2tr(user), amount: 8_428n }); // user change
lock.addOutput({ script: p2tr(lp), amount: 223_095n }); // LP change
assert.equal(contributionOf({ arkTx: lock, checkpoints: [ckU, ckL], ownPkScriptHex: hex.encode(p2tr(lp)) }), 8_433n);
assert.equal(contributionOf({ arkTx: lock, checkpoints: [ckU, ckL], ownPkScriptHex: hex.encode(p2tr(user)) }), 8_433n);

console.log("[PASS] pending tx recovery: tx checked, own checkpoint found and signed, server signature kept");
