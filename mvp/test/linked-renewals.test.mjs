// A renewal in one transaction that was left half done, when one of its coins gets to Bitcoin or
// expires: the LP's exits with the SDK's real unroll session, real signatures and a simulated chain.
import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { randomEvenKey, schnorrSign, tapscriptSighash } from "../src/crypto.mjs";
import { buildDefaultArkScript, buildDisputeManifest, buildDlcContractScript } from "../src/contract.mjs";
import { createForcedExits } from "../src/lp-exit.mjs";
import { contractCkFrom } from "../src/linked-renewals.mjs";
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

/** One half-done renewal, and the LP's exits around it. */
function world({ coinHours = 100, contractHours = 100, others = {} } = {}) {
  // the contract hangs from one transaction, the LP's coin from two
  const root = treeTx("aa".repeat(32), [[contract.vtxoScript.pkScript, 40_000]]);
  const parent = treeTx("ab".repeat(32), [[lpScript.pkScript, 20_000]]);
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
      contractId: "pos-1", txid, currency: "USD", side: "short", totalSats: total, notional: 12, openedAt: NOW - 48 * HOUR, fundingBps: 3,
      userPubHex: user.pubHex, lpKey, contractScript: contract.vtxoScript, disputeClosure: contract.disputeClosure, endsAt: NOW - 24 * HOUR,
    });
    return { ...m, user_manifest_sig_hex: hex.encode(schnorrSign(user, computeDisputeManifestHash(m))) };
  };
  const pos = {
    positionId: "pos-1", status: "open", side: "short", currency: "USD", notional: 12, openedAt: NOW - 48 * HOUR, termSecs: 24 * HOUR,
    totalCollateralSats: 40_000, vtxoTxid: root.id, vtxoVout: 0, oracleQuorum: quorum, userPubHex: user.pubHex, lpPubHex: lpKey.pubHex,
    disputeManifest: manifestOf(root.id, 40_000), exitDelaySecs: 2048, disputeCsvSequence: contract.disputeClosure.csvSequence,
    unrollCache: { txid: root.id, vout: 0, chain: [tree(root), COMMITMENT], psbtsByTxid: { [root.id]: b64(root) } },
  };
  const cp = {
    arkTxid: arkTx.id, finalArkTxB64: b64(arkTx), serverCkB64: b64(serverCk), ckUnsignedB64: b64(ck), lpCoinCkB64: b64(lpCoinCk),
    link, lpCoinSigHex: hex.encode(lpCoinSig), lpCkSigHex: hex.encode(schnorrSign(lpKey, ckHash.hash)),
    settleLeafHashHex: hex.encode(ckHash.leafHash), userPubHex: user.pubHex, createdAt: (NOW - 2 * HOUR) * 1000,
    finalizeSpec: { kind: "roll", positionId: "pos-1", patch: { prevVtxoTxid: root.id, vtxoTxid: arkTx.id, vtxoVout: 0, totalCollateralSats: 49_000, disputeManifest: manifestOf(arkTx.id, 49_000) } },
  };
  const w = {
    now: NOW, log: [], sent: [], chain: new Map(), spends: new Map(), final: new Set(), gone: new Set(), refuse: false,
    id: { root: root.id, parent: parent.id, coin: coinTx.id, ck: ck.id, coinCk: coinCk.id, ark: arkTx.id },
    data: { positions: { "pos-1": pos, ...others(parent) }, pendingCheckpoints: { "roll:pos-1": cp } },
  };
  const virtual = new Map([root, parent, coinTx].map((t) => [t.id, b64(t)]));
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
    txid, vout: 0, value, isSpent: !w.released, arkTxId: w.released ? undefined : arkTx.id, isSwept: w.gone.has(txid), isUnrolled: w.chain.has(txid),
    expiresAt: new Date((NOW + hours * HOUR) * 1000),
  });
  w.exits = createForcedExits({
    store, lpPubHex: lpKey.pubHex, signAsLp: (h) => schnorrSign(lpKey, h), nowSecs: () => w.now, log: { log: (t) => w.log.push(t) },
    checkpointDelaySecs: DELAY,
    finishRenewal: (key, c, patch) => {
      Object.assign(w.data.positions["pos-1"], c.finalizeSpec.patch, patch);
      delete w.data.pendingCheckpoints[key];
    },
    indexerProvider: {
      getVtxos: async ({ outpoints }) => ({
        vtxos: outpoints.flatMap(({ txid, vout }) => {
          if (vout !== 0) return [];
          if (txid === root.id) return [coinOf(txid, 40_000, contractHours)];
          if (txid === coinTx.id) return [coinOf(txid, 9_000, coinHours)];
          return w.final.has(txid) ? [{ txid, vout: 0, value: 49_000 }] : [];
        }),
      }),
      getVtxoChain: async ({ txid }) => {
        if (w.arkadeGone) throw new Error("no connection");
        if (txid === root.id) return { chain: [tree(root), COMMITMENT] };
        if (txid === coinTx.id) return { chain: [tree(coinTx), tree(parent), COMMITMENT] };
        const step = (t, type) => ({ txid: t, type: `INDEXER_CHAINED_TX_TYPE_${type}`, expiresAt: 0, spends: [] });
        return { chain: [step(arkTx.id, "ARK"), step(ck.id, "CHECKPOINT"), step(coinCk.id, "CHECKPOINT"), tree(root), tree(coinTx), tree(parent), COMMITMENT] };
      },
      getVirtualTxs: async (ids) => ({ txs: ids.map((t) => virtual.get(t)) }),
    },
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
          assert.ok(w.chain.has(parentId) || /^a[ab]a[ab]/.test(parentId), `${tx.id} before its parent`); // aa… and ab…: the batch
          assert.equal(w.spends.has(o), false, "spent already");
        }
        checkWitness(tx);
        w.sent.push(tx.id);
        w.land(tx.id, { spends: from });
      },
    }),
    bumper: {
      address: "tb1lp",
      getBalance: async () => w.funds ?? 50_000,
      // as the SDK's: it sends the transaction itself, and says nothing when that fails
      bumpP2A: async (tx) => {
        await w.onchain.broadcastTransaction(tx).catch((e) => assert.match(e.message, /min relay fee/));
        return [tx, "child"];
      },
    },
    esplora: async (url) => {
      const [, , txid, what, vout] = url.split("/");
      const t = w.chain.get(txid);
      if (what === "outspend") {
        const by = w.spends.get(`${txid}:${vout}`);
        return by ? { spent: true, txid: by, status: { confirmed: w.chain.get(by).at < w.now, block_time: w.chain.get(by).at } } : { spent: false };
      }
      if (what === "status") return { confirmed: Boolean(t && t.at < w.now), block_time: t?.at };
      if (!t) throw new Error("tx: Transaction not found");
      return { txid, vin: [{ witness: t.witness }], vout: t.outs, status: { confirmed: t.at < w.now, block_time: t.at } };
    },
    requestSig: async () => assert.fail("no oracle is asked"),
    getSpot: async () => 60_000,
  });
  w.run = async (rounds, secs = 300) => {
    for (let i = 0; i < rounds; i++) {
      await w.exits.tick();
      w.now += secs;
    }
  };
  w.names = () => w.sent.map((t) => Object.entries(w.id).find(([, id]) => id === t)?.[0]);
  w.pos = () => w.data.positions["pos-1"];
  w.pending = () => w.data.pendingCheckpoints["roll:pos-1"];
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

test("without the fees for every step, the LP does not send the first one", async () => {
  const w = world(alone);
  w.land(w.id.parent);
  w.land(w.id.coin);
  w.userPuts("coinCk");
  w.funds = 1_900; // three transactions of 350, one to spare, and what the SDK wants left over
  await w.run(3, 30);
  assert.deepEqual(w.sent, []);
  assert.match(w.log.join("\n"), /waits for fees: needs about 2000 sats within the hour, has 1900; fund tb1lp/);
  w.funds = 2_000;
  await w.run(7, 30);
  assert.deepEqual(w.names(), ["root", "ck", "ark"]);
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
  const free = world({ ...alone, coinHours: 37 });
  free.released = true;
  await free.run(3);
  assert.equal(free.pending(), undefined, "Arkade let go of it");
});
