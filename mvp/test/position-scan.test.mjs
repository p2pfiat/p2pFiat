// Finding contract coins that no local or Nostr-restored position knows (web/src/position-scan.js).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import * as btc from "@scure/btc-signer";
import { MultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import {
  buildContractScript,
  buildScanCandidates,
  collectScanInputs,
  esploraScriptHash,
  keysInArkTxInputs,
  loadFoundContracts,
  pruneFoundContracts,
  saveFoundContracts,
  scanForContractCoins,
} from "../web/src/position-scan.js";
import { buildDlcContractScript } from "../src/contract.mjs";

const key = (n) => hex.encode(schnorr.getPublicKey(hex.decode(n.toString(16).padStart(64, "0"))));
const ME = key(11);
const LP = key(12);
const PEER = key(13);
const SERVER = key(14);
const ORACLES = [key(21), key(22), key(23)];
const QUORUM = { threshold: 2, oracles: ORACLES.map((pubkey) => ({ pubkey })) };
const DELAY = 1024;
const OWN_SCRIPT = "5120" + "ab".repeat(32);
const txid = (c) => c.repeat(64);

function candidates(extra = {}) {
  return buildScanCandidates({
    myPubHex: ME,
    counterparties: [{ pubkey: LP, name: "LP-Home" }, { pubkey: PEER, kind: "p2p" }],
    quorums: [QUORUM],
    serverXOnlyHex: SERVER,
    exitDelaySecs: DELAY,
    ...extra,
  });
}

const lpScript = (user, lp, opts = {}, quorum = QUORUM) =>
  hex.encode(
    buildDlcContractScript(hex.decode(user), hex.decode(lp), hex.decode(SERVER), DELAY, quorum, opts).vtxoScript.pkScript
  );

test("the candidates hold the scripts the LP builds, in both roles and every leaf layout", () => {
  const c = candidates();
  const cases = [
    [lpScript(ME, LP), "user", LP],
    [lpScript(ME, LP, { offchainDisputeV5: true }), "user", LP],
    [lpScript(ME, LP, { partyLeaves: false }), "user", LP],
    [lpScript(ME, LP, {}, null), "user", LP],
    [lpScript(PEER, ME), "lp", PEER],
    [lpScript(ME, PEER, { offchainDisputeV5: true }), "user", PEER],
  ];
  for (const [script, role, cp] of cases) {
    const hit = c.get(script);
    assert.ok(hit, `missing ${role} ${cp.slice(0, 8)}`);
    assert.equal(hit.myRole, role);
    assert.equal(hit.counterpartyPubHex, cp);
  }
  // 2 counterparties x 2 roles x (1 quorum x 3 layouts + no quorum)
  assert.equal(c.size, 16);
  const peer = c.get(lpScript(PEER, ME));
  assert.equal(peer.counterpartyKind, "p2p");
  assert.equal(peer.userPubHex, PEER);
  assert.equal(peer.lpPubHex, ME);
});

test("buildContractScript matches the LP's builder and its taptree decodes to the same script", () => {
  const { contractScript } = buildContractScript({
    userPubXOnly: hex.decode(ME),
    lpPubXOnly: hex.decode(LP),
    quorum: QUORUM,
    serverXOnly: hex.decode(SERVER),
    exitDelaySecs: DELAY,
    offchainDisputeV5: true,
  });
  assert.equal(hex.encode(contractScript.pkScript), lpScript(ME, LP, { offchainDisputeV5: true }));
  const cand = candidates().get(hex.encode(contractScript.pkScript));
  assert.equal(cand.tapTreeHex, hex.encode(contractScript.encode()));
});

test("own key, bad keys and duplicates are not counterparties; a bad quorum is ignored", () => {
  const c = buildScanCandidates({
    myPubHex: ME,
    counterparties: [ME, "zz", LP, `02${LP}`],
    quorums: [{ threshold: 4, oracles: ORACLES }, { threshold: 2, oracles: ["nope", ORACLES[0]] }],
    serverXOnlyHex: SERVER,
    exitDelaySecs: DELAY,
  });
  assert.equal(c.size, 2); // LP only, both roles, no dispute leaves
  assert.throws(() => buildScanCandidates({ myPubHex: ME, serverXOnlyHex: "", exitDelaySecs: DELAY }));
});

function fakeIndexer(coins, virtualTxs = {}) {
  const calls = [];
  return {
    calls,
    async getVirtualTxs(txids) {
      return { txs: txids.map((t) => virtualTxs[t]).filter(Boolean) };
    },
    async getVtxos(opts) {
      calls.push(opts);
      if (opts.outpoints) {
        const want = new Set(opts.outpoints.map((o) => `${o.txid}:${o.vout}`));
        return { vtxos: coins.filter((v) => want.has(`${v.txid}:${v.vout}`)) };
      }
      const scripts = new Set(opts.scripts);
      return {
        vtxos: coins.filter((v) => scripts.has(v.script) && (!opts.spentOnly || v.isSpent)),
      };
    },
  };
}

test("scan finds a contract via the wallet's spent coins and via its script, and skips spent and known coins", async () => {
  const c = candidates();
  const contract = lpScript(ME, LP);
  const p2p = lpScript(PEER, ME, { offchainDisputeV5: true });
  const coins = [
    // the wallet's coin that funded the position, spent by Ark tx "a…"
    { txid: txid("1"), vout: 0, value: 30_000, script: OWN_SCRIPT, isSpent: true, arkTxId: txid("a") },
    // that tx's outputs: the contract (vout 0) and change back to the wallet (vout 1)
    { txid: txid("a"), vout: 0, value: 60_000, script: contract, isSpent: false },
    { txid: txid("a"), vout: 1, value: 1_000, script: OWN_SCRIPT, isSpent: false },
    // a P2P contract (this wallet as maker), unrolled to L1
    { txid: txid("b"), vout: 0, value: 40_000, script: p2p, isUnrolled: true },
    // an old contract coin that was closed (spent), and one the browser already knows
    { txid: txid("c"), vout: 0, value: 50_000, script: contract, isSpent: true, arkTxId: txid("d") },
    { txid: txid("e"), vout: 0, value: 20_000, script: contract, isSpent: false },
  ];
  const indexer = fakeIndexer(coins);
  const res = await scanForContractCoins({
    indexer,
    ownScriptsHex: [OWN_SCRIPT],
    candidates: c,
    knownOutpoints: new Set([`${txid("e")}:0`]),
  });
  assert.deepEqual(res.errors, []);
  assert.equal(res.checked.arkTxs, 1);
  assert.equal(res.checked.scripts, c.size);
  const byOp = new Map(res.found.map((f) => [f.outpoint, f]));
  assert.equal(res.found.length, 2);
  const a = byOp.get(`${txid("a")}:0`);
  assert.deepEqual(a.sources, ["spent-coins", "script"]);
  assert.equal(a.state, "ark");
  assert.equal(a.valueSats, 60_000);
  assert.equal(a.counterpartyName, "LP-Home");
  assert.equal(a.myRole, "user");
  const b = byOp.get(`${txid("b")}:0`);
  assert.equal(b.state, "l1");
  assert.equal(b.myRole, "lp");
  assert.equal(b.counterpartyKind, "p2p");
  assert.deepEqual(b.sources, ["script"]);
  // the spent-coins lookup asked only for this wallet's spent coins
  assert.ok(indexer.calls.some((o) => o.spentOnly && o.scripts?.[0] === OWN_SCRIPT));
});

/** An Ark tx (base64 PSBT) with one input: a coin of `owner` spent via its owner + server leaf. */
function arkTxSpendingCoinOf(owner) {
  const leaf = MultisigTapscript.encode({ pubkeys: [hex.decode(owner), hex.decode(SERVER)] }).script;
  const coinScript = new VtxoScript([leaf]);
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({
    txid: txid("9"),
    index: 0,
    witnessUtxo: { script: coinScript.pkScript, amount: 30_000n },
    tapLeafScript: [coinScript.findLeaf(hex.encode(leaf))],
  });
  tx.addOutput({ script: coinScript.pkScript, amount: 30_000n });
  return base64.encode(tx.toPSBT());
}

test("keysInArkTxInputs reads the keys in the inputs' tapscripts", () => {
  assert.deepEqual(keysInArkTxInputs(arkTxSpendingCoinOf(LP)).sort(), [LP, SERVER].sort());
});

test("a contract with a counterparty the wallet no longer knows is found through its funding tx", async () => {
  const known = buildScanCandidates({
    myPubHex: ME,
    counterparties: [PEER],
    quorums: [QUORUM],
    serverXOnlyHex: SERVER,
    exitDelaySecs: DELAY,
  });
  const contract = lpScript(ME, LP, { offchainDisputeV5: true });
  assert.equal(known.has(contract), false);
  const coins = [
    { txid: txid("1"), vout: 0, value: 23_975, script: OWN_SCRIPT, isSpent: true, arkTxId: txid("a") },
    { txid: txid("a"), vout: 0, value: 47_950, script: contract, isSpent: false },
  ];
  const asked = [];
  const res = await scanForContractCoins({
    indexer: fakeIndexer(coins, { [txid("a")]: arkTxSpendingCoinOf(LP) }),
    ownScriptsHex: [OWN_SCRIPT],
    candidates: known,
    candidatesForKeys: (keys) => {
      asked.push(...keys);
      return buildScanCandidates({
        myPubHex: ME,
        counterparties: keys.map((pubkey) => ({ pubkey, kind: "found" })),
        quorums: [QUORUM],
        serverXOnlyHex: SERVER,
        exitDelaySecs: DELAY,
      });
    },
  });
  assert.deepEqual(asked.sort(), [LP, SERVER].sort());
  assert.equal(res.checked.keysFromTxs, 2);
  assert.equal(res.found.length, 1);
  assert.equal(res.found[0].counterpartyPubHex, LP);
  assert.equal(res.found[0].counterpartyKind, "found");
  assert.deepEqual(res.found[0].sources, ["spent-coins", "script"]);
  assert.equal(known.has(contract), false); // the caller's map is left alone
});

test("with Arkade offline the scan asks Esplora for L1 outputs on the scripts", async () => {
  const c = candidates();
  const contract = lpScript(ME, LP);
  const asked = [];
  const res = await scanForContractCoins({
    arkOnline: false,
    indexer: fakeIndexer([]),
    esploraGet: async (path) => {
      asked.push(path);
      return path === `/scripthash/${esploraScriptHash(contract)}/utxo` ? [{ txid: txid("f"), vout: 0, value: 55_000 }] : [];
    },
    candidates: c,
    maxEsploraScripts: 100,
  });
  assert.equal(asked.length, c.size);
  assert.equal(res.found.length, 1);
  assert.equal(res.found[0].state, "l1");
  assert.deepEqual(res.found[0].sources, ["esplora"]);
});

test("esploraScriptHash is the reversed sha256 of the script", () => {
  const script = lpScript(ME, LP);
  const digest = createHash("sha256").update(Buffer.from(script, "hex")).digest();
  assert.equal(esploraScriptHash(script), Buffer.from(digest).reverse().toString("hex"));
});

test("collectScanInputs takes counterparties and quorums from offers, positions and typed keys", () => {
  const { counterparties, quorums } = collectScanInputs({
    offers: [
      { pubkey: LP, lpName: "LP-Home", oracleQuorum: QUORUM },
      { pubkey: PEER, makerType: "p2p" },
    ],
    positions: [{ lpPubHex: LP, userPubHex: ME, oracleQuorum: QUORUM, p2p: false }],
    extraPubkeys: [key(30)],
    poolQuorums: [QUORUM],
  });
  assert.deepEqual(
    counterparties.map((c) => [c.pubkey, c.kind]),
    [
      [LP, "lp"],
      [PEER, "p2p"],
      [LP, "lp"],
      [ME, "lp"],
      [key(30), "manual"],
    ]
  );
  assert.equal(quorums.length, 3);
});

test("found coins are stored per wallet and drop out once they are a known position", () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const list = [{ outpoint: `${txid("a")}:0` }, { outpoint: `${txid("b")}:0` }];
  saveFoundContracts(storage, ME, list);
  assert.deepEqual(loadFoundContracts(storage, ME), list);
  assert.deepEqual(loadFoundContracts(storage, LP), []);
  assert.deepEqual(pruneFoundContracts(list, new Set([`${txid("a").toUpperCase()}:0`])), [list[1]]);
});
