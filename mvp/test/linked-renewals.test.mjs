// A renewal in one transaction that was left half done, when one of its coins gets to Bitcoin or
// expires: the LP's exits with the SDK's real unroll session, real signatures and a simulated chain.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sdk from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { randomEvenKey, schnorrSign, tapscriptSighash } from "../src/crypto.mjs";
import { buildDefaultArkScript, buildDisputeManifest, buildDlcContractScript } from "../src/contract.mjs";
import { createForcedExits } from "../src/lp-exit.mjs";
import { exitOnlyUntilArkade, saveArkInfo } from "../src/lp-exit-only.mjs";
import { contractCkFrom, takeOverRenewal, vbytesOf } from "../src/linked-renewals.mjs";
import { adaptorComplete, adaptorSign, newLink, secretOf } from "../web/src/adaptor.js";
import { checkpointSighash } from "../web/src/ark-tx-verify.js";
import { computeDisputeManifestHash } from "../web/src/dispute-manifest.js";

const HOUR = 3_600;
const NOW = 1_798_000_000;
const DELAY = 4_096;
const [user, lpKey, server, operator] = Array.from({ length: 4 }, () => randomEvenKey());
const quorum = { threshold: 2, oracles: [1, 2, 3].map((i) => ({ name: `O${i}`, pubkey: randomEvenKey().pubHex })) };
const contract = buildDlcContractScript(user.pubXOnly, lpKey.pubXOnly, server.pubXOnly, 2048n, quorum, { partyLeaves: true });
const lpScript = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, 2048n);
const settle = contract.settleClosure.script;
const b64 = (tx) => base64.encode(tx.toPSBT());
const OPTS = { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true };

/** A transaction of Arkade's tree: `outs` [[script, sats]], spending `from`. */
function treeTx(from, outs) {
  const tx = new sdk.Transaction({ version: 3, ...OPTS });
  tx.addInput({ txid: from, index: 0, witnessUtxo: { script: outs[0][0], amount: 1n } });
  for (const [script, amount] of outs) tx.addOutput({ script, amount: BigInt(amount) });
  tx.updateInput(0, { tapKeySig: new Uint8Array(64).fill(1) }, true);
  return tx;
}
const sign = (tx, i, scripts, amounts, leaf, keys) => {
  const hash = tapscriptSighash(tx, i, scripts, amounts, leaf);
  const { leafHash } = checkpointSighashOf(leaf);
  tx.updateInput(i, { tapScriptSig: [...(tx.getInput(i).tapScriptSig || []), ...keys.map((k) => [{ pubKey: k.pubXOnly, leafHash }, schnorrSign(k, hash)])] });
};
const checkpointSighashOf = (leaf) => ({ leafHash: schnorr.utils.taggedHash("TapLeaf", Uint8Array.from([0xc0, leaf.length, ...leaf])) });

const COMMITMENT = { txid: "cc".repeat(32), type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT" };
const tree = (tx) => ({ txid: tx.id, type: "INDEXER_CHAINED_TX_TYPE_TREE", expiresAt: 0, spends: [] });

/** One half-done renewal, and the LP's exits around it. With `next` (another world) that one's renewal too. */
function world({ coinHours = 100, contractHours = 100, others = {}, nr = 1, next = null } = {}) {
  const [batch, batch2] = [`a${nr}`.repeat(32), `b${nr}`.repeat(32)];
  const id = `pos-${nr}`;
  // the contract hangs from one transaction, the LP's coin from two
  const root = treeTx(batch, [[contract.vtxoScript.pkScript, 40_000]]);
  const parent = treeTx(batch2, [[lpScript.pkScript, 20_000]]);
  const coinTx = treeTx(parent.id, [[lpScript.pkScript, 9_000]]);
  const lpLeaf = lpScript.forfeit();
  const { arkTx, checkpoints } = sdk.buildOffchainTx(
    [
      { txid: root.id, vout: 0, value: 40_000, tapLeafScript: contract.vtxoScript.findLeaf(hex.encode(settle)), tapTree: contract.vtxoScript.encode() },
      { txid: coinTx.id, vout: 0, value: 9_000, tapLeafScript: lpLeaf, tapTree: lpScript.encode() },
    ],
    [{ script: contract.vtxoScript.pkScript, amount: 49_000n }],
    sdk.CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: BigInt(DELAY) }, pubkeys: [operator.pubXOnly] })
  );
  const [ck, coinCk] = checkpoints;
  const prev = checkpoints.map((c) => c.getOutput(0));
  const lpLeafScript = lpLeaf[1].slice(0, -1);
  [[settle, [user, lpKey, server]], [lpLeafScript, [lpKey, server]]].forEach(([leaf, keys], i) =>
    sign(arkTx, i, prev.map((o) => o.script), prev.map((o) => o.amount), leaf, keys)
  );
  const [ckHash, coinHash] = checkpoints.map((c) => checkpointSighash(c));
  const { secretHex, link } = newLink(user, ckHash.hash);
  const serverCk = sdk.Transaction.fromPSBT(ck.toPSBT(), OPTS);
  sign(serverCk, 0, [contract.vtxoScript.pkScript], [40_000n], settle, [server]);
  const lpCoinCk = sdk.Transaction.fromPSBT(coinCk.toPSBT(), OPTS);
  sign(lpCoinCk, 0, [lpScript.pkScript], [9_000n], lpLeafScript, [lpKey, server]);
  const lpCoinSig = adaptorSign(lpKey, coinHash.hash, link.pointHex);

  const manifestOf = (txid, total) => {
    const m = buildDisputeManifest({
      contractId: id, txid, currency: "USD", side: "short", totalSats: total, notional: 12, openedAt: NOW - 48 * HOUR, fundingBps: 3,
      userPubHex: user.pubHex, lpKey, contractScript: contract.vtxoScript, disputeClosure: contract.disputeClosure, endsAt: NOW - 24 * HOUR,
    });
    return { ...m, user_manifest_sig_hex: hex.encode(schnorrSign(user, computeDisputeManifestHash(m))) };
  };
  const pos = {
    positionId: id, status: "open", side: "short", currency: "USD", notional: 12, openedAt: NOW - 48 * HOUR, termSecs: 24 * HOUR,
    totalCollateralSats: 40_000, vtxoTxid: root.id, vtxoVout: 0, oracleQuorum: quorum, userPubHex: user.pubHex, lpPubHex: lpKey.pubHex,
    disputeManifest: manifestOf(root.id, 40_000), exitDelaySecs: 2048, disputeCsvSequence: contract.disputeClosure.csvSequence,
    unrollCache: { txid: root.id, vout: 0, chain: [tree(root), COMMITMENT], psbtsByTxid: { [root.id]: b64(root) } },
  };
  const cp = {
    arkTxid: arkTx.id, finalArkTxB64: b64(arkTx), serverCkB64: b64(serverCk), ckUnsignedB64: b64(ck), lpCoinCkB64: b64(lpCoinCk),
    link, lpCoinSigHex: hex.encode(lpCoinSig), lpCkSigHex: hex.encode(schnorrSign(lpKey, ckHash.hash)),
    settleLeafHashHex: hex.encode(ckHash.leafHash), userPubHex: user.pubHex, createdAt: (NOW - 2 * HOUR) * 1000,
    finalizeSpec: { kind: "roll", positionId: id, patch: { prevVtxoTxid: root.id, vtxoTxid: arkTx.id, vtxoVout: 0, totalCollateralSats: 49_000, disputeManifest: manifestOf(arkTx.id, 49_000) } },
  };
  const w = {
    now: NOW, log: [], sent: [], chain: new Map(), spends: new Map(), final: new Set(), gone: new Set(), refuse: false,
    id: { root: root.id, parent: parent.id, coin: coinTx.id, ck: ck.id, coinCk: coinCk.id, ark: arkTx.id },
    data: {
      positions: { [id]: pos, ...others(parent), ...next?.data.positions },
      pendingCheckpoints: { [`roll:${id}`]: cp, ...next?.data.pendingCheckpoints },
    },
  };
  const virtual = new Map([...[root, parent, coinTx].map((t) => [t.id, b64(t)]), ...(next?.virtual || [])]);
  const inputs = (tx) => Array.from({ length: tx.inputsLength }, (_, i) => `${hex.encode(tx.getInput(i).txid)}:${tx.getInput(i).index}`);
  w.land = (txid, { outs = [], witness = [], spends = [] } = {}) => {
    w.chain.set(txid, { at: w.now, witness, outs });
    for (const o of spends) w.spends.set(o, txid);
  };
  w.virtual = virtual;
  const secret = secretOf(secretHex);
  w.shown = { ck: adaptorComplete(hex.decode(link.sigHex), secret), coinCk: adaptorComplete(lpCoinSig, secret) };
  /** What the user puts on Bitcoin: the finished checkpoint of the contract, or that of the LP's coin. */
  w.userPuts = (which) => {
    w.land(w.id[which], { witness: ["ab".repeat(64), hex.encode(w.shown[which]), "20"], spends: [`${which === "ck" ? root.id : coinTx.id}:0`] });
  };
  /** Every signature that the leaf of a sent transaction asks for is there. */
  const checkWitness = (tx) => {
    for (let i = 0; i < tx.inputsLength; i++) {
      const { finalScriptWitness: wit, witnessUtxo } = tx.getInput(i);
      if (wit.length === 1) continue; // of the tree
      const all = Array.from({ length: tx.inputsLength }, (_, j) => tx.getInput(j).witnessUtxo);
      const leaf = wit.at(-2);
      const hash = tapscriptSighash(tx, i, all.map((u) => u.script), all.map((u) => u.amount), leaf);
      for (const k of sdk.MultisigTapscript.decode(leaf).params.pubkeys) assert.ok(wit.slice(0, -2).some((s) => schnorr.verify(s, hash, k)), "a signature is missing");
      assert.ok(witnessUtxo);
    }
  };
  const store = { read: () => structuredClone(w.data), update: (f) => f(w.data) };
  const coinOf = (txid, value, hours) => ({
    txid, vout: 0, value, isSpent: !w.released, arkTxId: w.released ? undefined : w.usedBy || arkTx.id, isSwept: w.gone.has(txid), isUnrolled: w.chain.has(txid),
    expiresAt: new Date((NOW + hours * HOUR) * 1000),
  });
  w.indexer = {
      getVtxos: async ({ outpoints }) => ({
        vtxos: [
          ...outpoints.flatMap(({ txid, vout }) => {
            if (vout !== 0) return [];
            if (txid === root.id) return [coinOf(txid, 40_000, contractHours)];
            if (txid === coinTx.id) return [coinOf(txid, 9_000, coinHours)];
            return w.final.has(txid) ? [{ txid, vout: 0, value: 49_000 }] : [];
          }),
          ...(next ? (await next.indexer.getVtxos({ outpoints })).vtxos : []),
        ],
      }),
      getVtxoChain: async ({ txid }) => {
        if (w.arkadeGone) throw new Error("no connection");
        if (txid === root.id) return { chain: [tree(root), COMMITMENT] };
        if (txid === coinTx.id) return { chain: [tree(coinTx), tree(parent), COMMITMENT] };
        if (next && txid !== arkTx.id) return next.indexer.getVtxoChain({ txid });
        const step = (t, type) => ({ txid: t, type: `INDEXER_CHAINED_TX_TYPE_${type}`, expiresAt: 0, spends: [] });
        return { chain: [step(arkTx.id, "ARK"), step(ck.id, "CHECKPOINT"), step(coinCk.id, "CHECKPOINT"), tree(root), tree(coinTx), tree(parent), COMMITMENT] };
      },
      getVirtualTxs: async (ids) => ({ txs: ids.map((t) => virtual.get(t)) }),
  };
  w.exits = createForcedExits({
    store, lpPubHex: lpKey.pubHex, signAsLp: (h) => schnorrSign(lpKey, h), nowSecs: () => w.now, log: { log: (t) => w.log.push(t) },
    checkpointDelaySecs: DELAY,
    finishRenewal: (key, c, patch) => {
      assert.equal(takeOverRenewal(w.data, key, c, patch), true);
    },
    indexerProvider: w.indexer,
    onchainProvider: (w.onchain = {
      getFeeRate: async () => w.feeRate || 1,
      getTxStatus: async (txid) => {
        const t = w.chain.get(txid);
        if (!t) throw new Error("Transaction not found");
        return { confirmed: t.at < w.now, blockTime: t.at };
      },
      broadcastTransaction: async (tx) => {
        if (w.refuse) throw new Error("min relay fee not met");
        if (w.chain.has(tx.id)) throw new Error("already there"); // step.do() after bumpP2A
        const from = inputs(tx);
        for (const o of from) {
          const [parentId] = o.split(":");
          assert.ok(w.chain.has(parentId) || /^([ab]\d)\1{31}$/.test(parentId), `${tx.id} before its parent`); // a1a1… and b1b1…: the batch
          assert.equal(w.spends.has(o), false, "spent already");
        }
        checkWitness(tx);
        const cps = Object.values(w.data.pendingCheckpoints);
        const psbt = virtual.get(tx.id) || cps.flatMap((x) => [x.finalArkTxB64, x.serverCkB64, x.lpCoinCkB64]).find((x) => sdk.Transaction.fromPSBT(base64.decode(x), OPTS).id === tx.id);
        const more = vbytesOf(psbt) - tx.vsize; // the estimate, before it had its signatures
        assert.ok(more >= 0 && more <= 3, `${more} vB off`);
        w.sent.push(tx.id);
        if (w.funds) w.funds -= tx.vsize + 153; // and the one that pays the fee
        w.land(tx.id, { spends: from });
      },
    }),
    bumper: (w.bumper = {
      address: "tb1lp",
      getBalance: async () => w.funds ?? 50_000,
      // as the SDK's: it sends the transaction itself, and says nothing when that fails
      bumpP2A: async (tx) => {
        await w.onchain.broadcastTransaction(tx).catch((e) => assert.match(e.message, /min relay fee/));
        return [tx, "child"];
      },
    }),
    esplora: (w.esplora = async (url) => {
      const [, , txid, what, vout] = url.split("/");
      const t = w.chain.get(txid);
      if (what === "outspend") {
        const by = w.spends.get(`${txid}:${vout}`);
        return by ? { spent: true, txid: by, status: { confirmed: w.chain.get(by).at < w.now, block_time: w.chain.get(by).at } } : { spent: false };
      }
      if (what === "status") return { confirmed: Boolean(t && t.at < w.now), block_time: t?.at };
      if (!t) throw new Error("tx: Transaction not found");
      return { txid, vin: [{ witness: t.witness }], vout: t.outs, status: { confirmed: t.at < w.now, block_time: t.at } };
    }),
    requestSig: async () => assert.fail("no oracle is asked"),
    getSpot: async () => 60_000,
  });
  w.run = async (rounds, secs = 300) => {
    for (let i = 0; i < rounds; i++) {
      await w.exits.tick();
      w.now += secs;
    }
  };
  w.drops = (txid) => {
    w.chain.delete(txid);
    for (const [o, by] of w.spends) if (by === txid) w.spends.delete(o);
  };
  w.names = () => w.sent.map((t) => Object.entries(w.id).find(([, id]) => id === t)?.[0]);
  w.pos = () => w.data.positions[id];
  w.pending = () => w.data.pendingCheckpoints[`roll:${id}`];
  return w;
}
const alone = { others: () => ({}) };

test("nothing on Bitcoin and nothing about to expire: the LP does nothing", async () => {
  const w = world(alone);
  await w.run(20);
  assert.deepEqual([w.sent, w.log], [[], []]);
  assert.ok(w.pending().lpCoinCache.chain.length, "but it has what its coin hangs from, for when Arkade is gone");
});

test("the user puts the contract's checkpoint on Bitcoin: the LP brings its own coin and the rest", async () => {
  const w = world(alone);
  await w.exits.tick();
  w.arkadeGone = true;
  w.land(w.id.root);
  w.userPuts("ck");
  await w.run(1);
  assert.equal(w.pos().status, "open");
  await w.run(6);
  assert.deepEqual(w.names(), ["parent", "coin", "coinCk", "ark"]);
  assert.equal(w.pos().vtxoTxid, w.id.ark);
  assert.equal(w.pos().unrollCache.txid, w.id.ark);
  assert.equal(w.pending(), undefined);
  assert.match(w.log.join("\n"), /renewed on Bitcoin/);
});

test("the user puts the checkpoint of the LP's coin on Bitcoin: with the secret it shows, the LP finishes the renewal", async () => {
  const w = world(alone);
  await w.exits.tick();
  w.land(w.id.parent);
  w.land(w.id.coin);
  w.userPuts("coinCk");
  await w.run(7);
  assert.deepEqual(w.names(), ["root", "ck", "ark"]);
  assert.equal(w.pos().vtxoTxid, w.id.ark);
});

const need = (w) => Number([...w.log.join("\n").matchAll(/needs about (\d+) sats within the hour/g)].at(-1)[1]);

test("without the fees for every step, the LP does not send the first one", async () => {
  const w = world(alone);
  w.land(w.id.parent);
  w.land(w.id.coin);
  w.userPuts("coinCk");
  w.funds = 1_000;
  await w.run(3, 30);
  assert.deepEqual(w.sent, []);
  // the contract's transaction, its checkpoint and the renewal, each with what pays its fee, half as
  // much again for a higher fee rate, and the 546 sats that the SDK wants left over
  assert.ok(need(w) > (111 + 215 + 307 + 3 * 153) * 1.5 + 546 && need(w) < 2_600, String(need(w)));
  assert.equal(w.exits.feesInUse(), true, "the operator does not move the fees away now");
  w.funds = need(w) - 1;
  await w.run(1, 30);
  assert.deepEqual(w.sent, []);
  w.funds++;
  await w.run(7, 30);
  assert.deepEqual(w.names(), ["root", "ck", "ark"]);
  assert.equal(w.exits.feesInUse(), false);
});

test("two renewals at once, and fees for one: the second waits until the first is done", async () => {
  const b = world({ ...alone, nr: 2 });
  const a = world({ ...alone, next: b });
  for (const w of [a, b]) {
    a.land(w.id.parent);
    a.land(w.id.coin);
    a.land(w.id.coinCk, { witness: [hex.encode(w.shown.coinCk)], spends: [`${w.id.coin}:0`] });
  }
  a.funds = 1;
  await a.run(2, 30);
  a.funds = need(a) + 500; // not twice
  const of = (w) => a.sent.filter((t) => Object.values(w.id).includes(t)).length;
  await a.run(8, 30);
  assert.deepEqual([of(a), of(b)], [3, 0]);
  a.funds += 1_500;
  await a.run(8, 30);
  assert.deepEqual([of(a), of(b)], [3, 3]);
  assert.equal(a.data.positions["pos-2"].vtxoTxid, b.id.ark);
});

test("the user's checkpoint drops out of the mempool: the LP can send it itself, and gets stuck on nothing", async () => {
  const w = world(alone);
  w.land(w.id.root);
  w.now += 60;
  w.userPuts("ck");
  await w.exits.tick(); // sees it in the mempool, and brings its own coin
  assert.ok(w.pending().late);
  w.drops(w.id.ck);
  w.now += 60;
  await w.run(2);
  assert.equal(w.pending().late, null);
  assert.equal(w.exits.feesInUse(), false);
  assert.equal(w.pos().vtxoTxid, w.id.root);
  // the same, but now the LP's coin is past its checkpoint already
  const v = world(alone);
  for (const t of ["root", "parent", "coin"]) v.land(v.id[t]);
  v.now += 60;
  v.userPuts("ck");
  await v.exits.tick();
  assert.deepEqual(v.names(), [], "first the one of the user must be in a block");
  v.now += 60;
  await v.exits.tick();
  assert.deepEqual(v.names(), ["coinCk"]);
  v.drops(v.id.ck);
  v.now += 60;
  await v.run(4);
  assert.deepEqual(v.names(), ["coinCk", "ck", "ark"]);
  assert.equal(v.pos().vtxoTxid, v.id.ark);
});

test("a position that is closed or has another coin gets no renewal; the record goes when the LP's coin is spent", async () => {
  for (const change of [{ status: "closed" }, { vtxoTxid: "0c".repeat(32) }]) {
    const w = world(alone);
    Object.assign(w.pos(), change);
    w.land(w.id.parent);
    w.land(w.id.coin);
    w.userPuts("coinCk");
    await w.run(3);
    assert.deepEqual(w.sent, []);
    assert.equal(w.pending(), undefined);
    assert.match(w.log.join("\n"), /ask the Arkade operator for it/);
    const own = world({ ...alone, coinHours: 37 });
    Object.assign(own.pos(), change);
    await own.run(6);
    assert.equal(own.pending().coinExit.stage, "onchain");
    own.land("0e".repeat(32), { spends: [`${own.id.coin}:0`] });
    await own.run(2);
    assert.equal(own.pending(), undefined, "so that it does not count for the limit any more");
  }
});

test("a renewal is taken over once, and only by the position it was for", () => {
  const w = world(alone);
  const cp = w.pending();
  const fresh = () => structuredClone(w.data);
  const d = fresh();
  assert.equal(takeOverRenewal(d, "roll:pos-1", cp), true);
  assert.deepEqual([d.positions["pos-1"].vtxoTxid, d.pendingCheckpoints["roll:pos-1"]], [w.id.ark, undefined]);
  assert.equal(takeOverRenewal(d, "roll:pos-1", cp), false);
  const waiting = fresh();
  waiting.positions["pos-1"].forcedExit = { stage: "waiting" };
  assert.equal(takeOverRenewal(waiting, "roll:pos-1", cp), false);
  assert.equal(takeOverRenewal(waiting, "roll:pos-1", cp, { unrollCache: 1 }), true, "on Bitcoin it is the renewal that counts");
  assert.equal(waiting.positions["pos-1"].forcedExit.stage, "dropped");
});

test("while the LP itself is leaving with the contract, its checkpoint is no settlement", async () => {
  const w = world(alone);
  w.pos().forcedExit = { stage: "waiting", onchainAt: NOW };
  w.land(w.id.root);
  w.userPuts("ck");
  await w.run(1);
  await w.run(6);
  assert.equal(w.pos().status, "open");
  assert.equal(w.pos().vtxoTxid, w.id.ark);
});

test("finished on Arkade while the contract is on Bitcoin: the renewal goes there too", async () => {
  const w = world(alone);
  await w.exits.tick();
  w.land(w.id.root);
  w.final.add(w.id.ark);
  // Arkade has every signature then, and hands them out
  const cp = w.pending();
  const done = contractCkFrom(cp, [hex.encode(w.shown.coinCk)]);
  w.virtual.set(w.id.ck, done).set(w.id.coinCk, cp.lpCoinCkB64).set(w.id.ark, cp.finalArkTxB64);
  await w.run(9);
  assert.deepEqual(w.names(), ["parent", "coin", "coinCk", "ck", "ark"]);
  assert.equal(w.pos().vtxoTxid, w.id.ark);
});

test("too late for both: the LP does not send the contract after its coin", async () => {
  const w = world(alone);
  w.land(w.id.parent);
  w.land(w.id.coin);
  w.userPuts("coinCk");
  w.now += DELAY - 10 * 60;
  await w.run(4, 60);
  assert.equal(w.names().includes("ck"), false);
  assert.match(w.log.join("\n"), /too late to finish/);
  w.land("0d".repeat(32), { spends: [`${w.id.coinCk}:0`] });
  await w.run(2);
  assert.equal(w.pending(), undefined);
  assert.equal(w.pos().status, "open", "the old contract is what it was");
  assert.equal(w.pos().vtxoTxid, w.id.root);
});

test("the operator took the contract: the position is closed with nothing", async () => {
  const w = world(alone);
  w.land(w.id.root);
  w.userPuts("ck");
  w.refuse = true;
  await w.run(3);
  assert.match(w.log.join("\n"), /is not accepted yet; trying again/);
  w.land("0d".repeat(32), { spends: [`${w.id.ck}:0`] });
  await w.run(2);
  const p = w.pos();
  assert.deepEqual([p.status, p.takenByOperator, p.userPayoutSats, p.lpPayoutSats], ["closed", true, 0, 0]);
  assert.equal(w.pending().late, null, "its own coin is still locked, and gets out before it expires");
  w.refuse = false;
  w.now = NOW + 63 * HOUR;
  await w.run(6);
  assert.deepEqual(w.names(), ["parent", "coin"]);
  w.land("0e".repeat(32), { spends: [`${w.id.coin}:0`] });
  await w.run(2);
  assert.equal(w.pending(), undefined);
});

test("the contract was settled: the renewal is over, and its checkpoints are not sent", async () => {
  const w = world(alone);
  w.land(w.id.root);
  w.land("0e".repeat(32), { spends: [`${w.id.root}:0`] });
  w.pos().status = "closed";
  await w.run(10);
  assert.deepEqual(w.sent, []);
  assert.ok(w.pending(), "the LP's coin is still locked");
});

test("not when it costs others their exit, or more than it brings", async () => {
  const other = (parent) => ({
    "pos-2": { positionId: "pos-2", status: "open", vtxoTxid: "0f".repeat(32), vtxoVout: 0, totalCollateralSats: 90_000, unrollCache: { txid: "0f".repeat(32), chain: [tree(parent)] } },
  });
  const w = world({ others: other });
  w.land(w.id.root);
  w.userPuts("ck");
  await w.run(3);
  assert.deepEqual(w.sent, []);
  assert.match(w.log.join("\n"), /1 other contracts would lose their own exit/);
  const dear = world(alone);
  dear.feeRate = 50;
  dear.land(dear.id.root);
  dear.userPuts("ck");
  await dear.run(3);
  assert.deepEqual(dear.sent, []);
  assert.match(dear.log.join("\n"), /costs about \d+ sats/);
});

test("the LP's own coin is taken to Bitcoin before Arkade takes it", async () => {
  const w = world({ ...alone, coinHours: 37 });
  await w.run(6);
  assert.deepEqual(w.names(), ["parent", "coin"]);
  assert.equal(w.pending().coinExit.stage, "onchain");
  assert.equal(w.pos().vtxoTxid, w.id.root);
  // the LP uses it: that renewal cannot happen any more
  w.land("0e".repeat(32), { spends: [`${w.id.coin}:0`] });
  await w.run(2);
  assert.equal(w.pending(), undefined);

  const poor = world({ ...alone, coinHours: 37 });
  poor.funds = 10;
  await poor.run(3);
  assert.deepEqual(poor.sent, []);
  assert.match(poor.log.join("\n"), /waits for fees/);
});

test("the LP's coin is free again on Arkade: the record stays until it is used, for its checkpoint still works on Bitcoin", async () => {
  const w = world(alone);
  w.released = true;
  await w.run(20);
  assert.ok(w.pending());
  w.land(w.id.parent);
  w.land(w.id.coin);
  w.userPuts("coinCk");
  await w.run(7);
  assert.equal(w.pos().vtxoTxid, w.id.ark, "the LP can still answer");

  const used = world({ ...alone, coinHours: 37 });
  used.usedBy = "0b".repeat(32);
  await used.run(1);
  assert.ok(used.pending(), "submitted, but not final");
  used.final.add(used.usedBy);
  await used.run(8);
  assert.equal(used.pending(), undefined);
  assert.equal(used.names().includes("coinCk"), false);
});

test("the LP's coin is past its expiry: the record goes only when Arkade has swept it", async () => {
  const w = world({ ...alone, coinHours: -1 });
  await w.run(8);
  assert.ok(w.pending());
  assert.deepEqual(w.sent, [], "too late to take it out");
  w.gone.add(w.id.coin);
  await w.run(8);
  assert.equal(w.pending(), undefined);
  assert.match(w.log.join("\n"), /expired on Arkade before it was on Bitcoin: ask the operator/);
});

test("an exit that only waits does not keep the LP from saving its own coin; one that pays fees does", async () => {
  const other = (stage) => () => ({
    "pos-9": { positionId: "pos-9", status: "open", vtxoTxid: "0f".repeat(32), vtxoVout: 0, totalCollateralSats: 90_000, exitDelaySecs: 2048, unrollCache: { txid: "0f".repeat(32), chain: [{ txid: "0f".repeat(32), type: "INDEXER_CHAINED_TX_TYPE_TREE", expiresAt: 0, spends: [] }], psbtsByTxid: { x: 1 } }, forcedExit: { stage, startedAt: NOW } },
  });
  const w = world({ others: other("waiting"), coinHours: 37 });
  await w.run(6);
  assert.deepEqual(w.names(), ["parent", "coin"]);
  const busy = world({ others: other("unrolling"), coinHours: 37 });
  busy.chain.set("0f".repeat(32), { at: Infinity }); // its step waits for a block
  await busy.run(3, 60);
  assert.deepEqual(busy.sent, []);
  assert.ok(busy.pending().lpCoinCache.chain.length, "but it has what it needs without Arkade");
  delete busy.data.positions["pos-9"];
  await busy.run(3, 60);
  assert.deepEqual(busy.names(), ["parent", "coin"], "at once, not half an hour later");
});

test("what uses the fee address goes one at a time, and nothing starts after stop", async () => {
  const w = world(alone);
  const order = [];
  const slow = w.exits.withFees(async () => {
    order.push("a");
    await new Promise((r) => setTimeout(r, 30));
    order.push("b");
    throw new Error("failed");
  });
  const after = w.exits.withFees(async () => order.push("c"));
  await assert.rejects(slow, /failed/);
  await after;
  assert.deepEqual(order, ["a", "b", "c"]);
  w.land(w.id.root);
  w.userPuts("ck");
  w.exits.stop();
  await w.run(5);
  assert.deepEqual(w.sent, []);
});

test("an LP that starts while Arkade is away finishes the renewal, and has the new contract afterwards", async () => {
  const w = world({ ...alone, coinHours: 1e6, contractHours: 1e6 }); // this one has the real clock
  w.now = Math.floor(Date.now() / 1000) - 600;
  await w.exits.tick(); // while Arkade was there
  w.exits.stop();
  w.arkadeGone = true;
  for (const t of ["root", "parent", "coin"]) w.land(w.id[t]);
  w.userPuts("coinCk");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-late-"));
  const file = path.join(dir, "lp.json");
  fs.writeFileSync(file, JSON.stringify({ lpKeyHex: lpKey.privHex, ...w.data }));
  saveArkInfo(dir, "https://ark", { signerPubkey: `02${server.pubHex}` });
  const blocks = setInterval(() => (w.now += 5), 10);
  const read = () => JSON.parse(fs.readFileSync(file));
  const until = Date.now() + 15_000;
  await exitOnlyUntilArkade({
    dataDir: dir, arkUrl: "https://ark", retryMs: 50, tickMs: 50, indexerProvider: w.indexer, onchainProvider: w.onchain, esplora: w.esplora,
    getSpot: async () => 60_000, createBumper: async () => w.bumper, log: { log: (t) => w.log.push(t), warn: (t) => w.log.push(t) },
    arkProvider: {
      getInfo: async () => {
        if (read().positions["pos-1"].vtxoTxid !== w.id.ark && Date.now() < until) throw new Error("away");
        return {};
      },
    },
  }).finally(() => clearInterval(blocks));
  assert.deepEqual(w.names(), ["ck", "ark"]);
  const { positions, pendingCheckpoints } = read();
  const p = positions["pos-1"];
  assert.deepEqual([p.vtxoTxid, p.unrollCache.txid, p.totalCollateralSats, pendingCheckpoints], [w.id.ark, w.id.ark, 49_000, {}]);
});
