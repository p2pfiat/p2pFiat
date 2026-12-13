import test from "node:test";
import assert from "node:assert/strict";
import { DefaultVtxo, Unroll, timelockToSequence } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  clearAllUnrollCaches,
  createOfflineUnrollStore,
  csvMaturityStatus,
  estimateUnrollCostSats,
  evaluatePositionExitPolicy,
  exportOfflineUnrollBackup,
  findHarmedSiblings,
  importOfflineUnrollBackup,
  loadCachedArkInfo,
  nonCommitmentTxids,
  saveCachedArkInfo,
  summarizeEmergencyL1State,
  toVirtualTxRepository,
  buildSpendingCsvSweepTx,
} from "../web/src/l1-exit.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test("per-account offline unroll store isolation, deduplicated PSBTs & VirtualTxRepository", async () => {
  const storage = makeMemoryStorage();
  const acctA = "aa".repeat(32);
  const acctB = "bb".repeat(32);

  const storeA = createOfflineUnrollStore(storage, acctA);
  const storeB = createOfflineUnrollStore(storage, acctB);

  storeA.upsertSpending({
    outpoint: "tx1:0",
    txid: "tx1",
    vout: 0,
    value: 25_000,
    kind: "spending",
    chain: [
      { txid: "tx1", type: "INDEXER_CHAINED_TX_TYPE_ARK" },
      { txid: "root_tree", type: "INDEXER_CHAINED_TX_TYPE_TREE" },
      { txid: "commit_1", type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT" },
    ],
    psbtsByTxid: { tx1: "PSBT_TX1", root_tree: "PSBT_ROOT" },
  });

  // Strict account isolation: account B sees nothing from account A.
  assert.equal(storeB.listSpending().length, 0);
  assert.equal(await toVirtualTxRepository(storeB).getVirtualTx("root_tree"), null);

  const repoA = toVirtualTxRepository(storeA);
  assert.equal((await repoA.getVirtualTx("root_tree"))?.psbt, "PSBT_ROOT");
  assert.equal((await repoA.getVirtualTx("tx1"))?.psbt, "PSBT_TX1");

  // Active exit keeps spending coin visible even if removed from live VTXOs until claimed.
  storeA.setSpendingExit("tx1:0", { stage: "unrolling", stepsDone: 1, vtxo: storeA.getSpending("tx1:0") });
  storeA.pruneSpending([]);
  assert.equal(storeA.listSpending().length, 1);

  // Once claimed, pruning drops it and garbage-collects orphaned PSBTs.
  storeA.setSpendingExit("tx1:0", { stage: "claimed" });
  storeA.pruneSpending([]);
  assert.equal(storeA.getSpending("tx1:0"), null);
  assert.equal(await repoA.getVirtualTx("root_tree"), null);

  clearAllUnrollCaches(storage);
  assert.equal(storeA.listSpending().length, 0);
});

test("findHarmedSiblings detects shared preconfirmed ancestors while ignoring commitments & self", () => {
  const targetChain = [
    { txid: "pos1_tx", type: "INDEXER_CHAINED_TX_TYPE_ARK" },
    { txid: "shared_tree_tx", type: "INDEXER_CHAINED_TX_TYPE_TREE" },
    { txid: "shared_commit", type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT" },
  ];
  const openPositions = [
    { positionId: "pos-1", status: "open", vtxoTxid: "pos1_tx", vtxoVout: 0, totalCollateralSats: 20_000 },
    { positionId: "pos-2", status: "open", vtxoTxid: "pos2_tx", vtxoVout: 0, totalCollateralSats: 30_000 },
    { positionId: "pos-3", status: "open", vtxoTxid: "pos3_tx", vtxoVout: 0, totalCollateralSats: 40_000 },
    { positionId: "pos-4-onchain", status: "open", onchain: true, vtxoTxid: "pos4_tx", vtxoVout: 0 },
    { positionId: "pos-5-missing", status: "open", vtxoTxid: "pos5_tx", vtxoVout: 0 },
  ];
  const chainByOutpoint = new Map([
    ["pos2_tx:0", [{ txid: "pos2_tx", type: "ARK" }, { txid: "shared_tree_tx", type: "TREE" }]],
    ["pos3_tx:0", [{ txid: "pos3_tx", type: "ARK" }, { txid: "shared_commit", type: "COMMITMENT" }]],
  ]);

  const { harmedPositions, unknownCount } = findHarmedSiblings(
    "pos1_tx:0",
    targetChain,
    openPositions,
    chainByOutpoint
  );
  assert.deepEqual(
    harmedPositions.map((p) => p.positionId),
    ["pos-2"]
  );
  assert.equal(unknownCount, 1);
  assert.deepEqual(nonCommitmentTxids(targetChain), ["pos1_tx", "shared_tree_tx"]);
});

test("evaluatePositionExitPolicy strictly separates Ark exit vs DLC Force Exit & L1 position states", () => {
  const posOnArk = { positionId: "p1", onchain: false, disputeScriptHex: "ab".repeat(32) };
  const posOnL1 = {
    positionId: "p2",
    onchain: true,
    disputeScriptHex: "ab".repeat(32),
    exitScriptHex: "cd".repeat(40),
    contractPkScriptHex: "5120" + "ef".repeat(32),
  };

  // 1. Ark online + LP online: Exit from Ark allowed (with warning); Force Exit DLC blocked.
  const s1 = evaluatePositionExitPolicy({ pos: posOnArk, arkOnline: true, lpState: "online" });
  assert.equal(s1.canExitArk, true);
  assert.equal(s1.arkOnlineWarning, true);
  assert.equal(s1.canCoopCloseOnArk, true);
  assert.equal(s1.canCoopCloseOnL1, false);
  assert.equal(s1.canRollOrRenew, true);
  assert.equal(s1.canForceExitDlc, false);

  // 2. LP refused Close at Spot: Force Exit DLC unlocks cleanly.
  const s2 = evaluatePositionExitPolicy({
    pos: posOnArk,
    arkOnline: true,
    lpState: "online",
    closeRefused: true,
  });
  assert.equal(s2.canForceExitDlc, true);
  assert.equal(s2.requiresArkExitFirst, true);

  // 3. LP offline: Force Exit DLC unlocked.
  const s3 = evaluatePositionExitPolicy({ pos: posOnArk, arkOnline: true, lpState: "offline" });
  assert.equal(s3.canForceExitDlc, true);

  // 4. Ark offline: Exit from Ark enabled with no Ark-online warning; Coop close disabled.
  const s4 = evaluatePositionExitPolicy({ pos: posOnArk, arkOnline: false, lpState: "online" });
  assert.equal(s4.canExitArk, true);
  assert.equal(s4.arkOnlineWarning, false);
  assert.equal(s4.canCoopCloseOnArk, false);

  // 5. L1 Position: Cooperative L1 close enabled when CSV ready; Force Exit DLC not gated on the LP.
  const s5Wait = evaluatePositionExitPolicy({ pos: posOnL1, arkOnline: false, lpState: "online", csvReady: false });
  assert.equal(s5Wait.isL1Position, true);
  assert.equal(s5Wait.canExitArk, false);
  assert.equal(s5Wait.canRollOrRenew, false);
  assert.equal(s5Wait.canCoopCloseOnL1, true);
  assert.equal(s5Wait.requiresCsvWait, true);
  assert.equal(s5Wait.canForceExitDlc, true, "the button itself waits for the delay");
  assert.equal(s5Wait.phase2Note, false);

  const s5ReadyOnline = evaluatePositionExitPolicy({ pos: posOnL1, arkOnline: false, lpState: "online", csvReady: true });
  assert.equal(s5ReadyOnline.canCoopCloseOnL1, true);
  assert.equal(s5ReadyOnline.requiresCsvWait, false);
  assert.equal(s5ReadyOnline.canForceExitDlc, true, "an LP that stalls cannot hold it back");

  const s5ReadyOffline = evaluatePositionExitPolicy({ pos: posOnL1, arkOnline: false, lpState: "offline", csvReady: true });
  assert.equal(s5ReadyOffline.canForceExitDlc, true);

  const s5ReadyRefused = evaluatePositionExitPolicy({
    pos: posOnL1,
    arkOnline: false,
    lpState: "online",
    closeRefused: true,
    csvReady: true,
  });
  assert.equal(s5ReadyRefused.canForceExitDlc, true);
});

test("csvMaturityStatus & estimateUnrollCostSats", () => {
  assert.equal(estimateUnrollCostSats(4, 2), 4 * 350 * 2);
  assert.equal(csvMaturityStatus({ confirmed: false, blockTime: 0, tipMedianTime: 0, exitDelaySecs: 512 }).stage, "unconfirmed");

  const wait = csvMaturityStatus({ confirmed: true, blockTime: 1_000, tipMedianTime: 1_400, exitDelaySecs: 512 });
  assert.equal(wait.ready, false);
  assert.equal(wait.stage, "waiting_csv");
  assert.equal(wait.remainingSecs, 712); // 512 + 600 margin - 400

  const ready = csvMaturityStatus({ confirmed: true, blockTime: 1_000, tipMedianTime: 2_200, exitDelaySecs: 512 });
  assert.equal(ready.ready, true);
  assert.equal(ready.remainingSecs, 0);
});

test("buildSpendingCsvSweepTx signs verifiable BIP-342 CSV witnesses & rejects unsafe inputs", async () => {
  const privHex = "11".repeat(32);
  const pubXOnly = schnorr.getPublicKey(hex.decode(privHex));
  const serverXOnly = new Uint8Array(32).fill(3);
  const exitDelaySecs = 512;
  const destAddress = btc.p2tr(pubXOnly, undefined, btc.TEST_NETWORK).address;

  const built = await buildSpendingCsvSweepTx({
    coins: [
      { txid: "aa".repeat(32), vout: 0, value: 30_000 },
      { txid: "bb".repeat(32), vout: 1, value: 20_000 },
    ],
    userKey: { privHex, pubXOnly },
    serverXOnly,
    exitDelaySecs,
    destAddress,
    feeRateSatVb: 2,
    network: btc.TEST_NETWORK,
  });

  assert.equal(built.inputSats, 50_000);
  assert.equal(built.outputSats + built.feeSats, 50_000);
  assert.equal(built.csvSequence, timelockToSequence({ type: "seconds", value: BigInt(exitDelaySecs) }));

  // Parse serialized Bitcoin tx and verify both BIP-340 Schnorr Tapscript signatures cryptographically.
  const rawTx = btc.Transaction.fromRaw(hex.decode(built.rawTxHex));
  assert.equal(rawTx.inputsLength, 2);
  assert.equal(rawTx.outputsLength, 1);
  assert.equal(rawTx.getOutput(0).amount, BigInt(built.outputSats));

  const userArkScript = new DefaultVtxo.Script({
    pubKey: pubXOnly,
    serverPubKey: serverXOnly,
    csvTimelock: { type: "seconds", value: BigInt(exitDelaySecs) },
  });
  const [controlBlockObj, scriptWithVersion] = userArkScript.exit();
  const leafScriptNoVer = scriptWithVersion.subarray(0, scriptWithVersion.length - 1);

  for (let i = 0; i < 2; i++) {
    assert.equal(rawTx.getInput(i).sequence, built.csvSequence);
    const wit = rawTx.getInput(i).finalScriptWitness;
    assert.equal(wit.length, 3);
    assert.equal(wit[0].length, 64);
    assert.equal(hex.encode(wit[1]), hex.encode(leafScriptNoVer));
    assert.equal(wit[2].length, btc.TaprootControlBlock.encode(controlBlockObj).length);

    const sighash = rawTx.preimageWitnessV1(
      i,
      [userArkScript.pkScript, userArkScript.pkScript],
      btc.SigHash.DEFAULT,
      [30_000n, 20_000n],
      undefined,
      leafScriptNoVer,
      0xc0
    );
    assert.equal(schnorr.verify(wit[0], sighash, pubXOnly), true);
  }

  // Negative checks: mainnet address rejected on testnet, dust rejected, empty coins rejected.
  const mainnetAddr = btc.p2tr(pubXOnly, undefined, btc.NETWORK).address;
  await assert.rejects(
    () =>
      buildSpendingCsvSweepTx({
        coins: [{ txid: "aa".repeat(32), vout: 0, value: 30_000 }],
        userKey: { privHex, pubXOnly },
        serverXOnly,
        exitDelaySecs,
        destAddress: mainnetAddr,
        network: btc.TEST_NETWORK,
      }),
    /network/i
  );

  await assert.rejects(
    () =>
      buildSpendingCsvSweepTx({
        coins: [{ txid: "aa".repeat(32), vout: 0, value: 400 }],
        userKey: { privHex, pubXOnly },
        serverXOnly,
        exitDelaySecs,
        destAddress,
        feeRateSatVb: 2,
      }),
    /dust/i
  );

  await assert.rejects(
    () =>
      buildSpendingCsvSweepTx({
        coins: [],
        userKey: { privHex, pubXOnly },
        serverXOnly,
        exitDelaySecs,
        destAddress,
      }),
    /No unrolled/i
  );
});

test("Unroll.Session reaches DONE offline when Arkade indexer throws", async () => {
  const storage = makeMemoryStorage();
  const store = createOfflineUnrollStore(storage, "cc".repeat(32));
  const txid = "dd".repeat(32);
  store.upsertSpending({
    outpoint: `${txid}:0`,
    txid,
    vout: 0,
    value: 10_000,
    kind: "spending",
    chain: [{ txid, type: "INDEXER_CHAINED_TX_TYPE_ARK" }],
    psbtsByTxid: { [txid]: "unused_since_confirmed" },
  });

  const session = new Unroll.Session(
    { txid, vout: 0, chain: store.getSpending(`${txid}:0`).chain },
    { async bumpP2A() { throw new Error("should not bump confirmed hop"); } },
    { async getTxStatus() { return { confirmed: true, block_time: 12345 }; } },
    { async getVirtualTxs() { throw new Error("indexer offline"); } },
    toVirtualTxRepository(store)
  );
  const step = await session.next();
  assert.equal(step.type, Unroll.StepType.DONE);
  await step.do();
});

test("scoped unroll stores & cached ArkInfo isolate servers and clearAllUnrollCaches wipes both", () => {
  const storage = makeMemoryStorage();
  const userPub = "aa".repeat(32);

  const sMutiny = createOfflineUnrollStore(storage, userPub);
  const sMain = createOfflineUnrollStore(storage, userPub, "arkade_computer");

  sMutiny.upsertSpending({
    outpoint: `${"11".repeat(32)}:0`,
    txid: "11".repeat(32),
    vout: 0,
    value: 5_000,
    chain: [{ txid: "11".repeat(32), type: "ARK" }],
  });
  assert.equal(sMutiny.listSpending().length, 1);
  assert.equal(sMain.listSpending().length, 0);

  saveCachedArkInfo(storage, { signerPubkey: "02" + "aa".repeat(32), unilateralExitDelay: 512, network: "mutinynet" });
  saveCachedArkInfo(
    storage,
    { signerPubkey: "03" + "bb".repeat(32), unilateralExitDelay: 1024, network: "bitcoin" },
    "arkade_computer"
  );
  assert.equal(loadCachedArkInfo(storage).network, "mutinynet");
  assert.equal(loadCachedArkInfo(storage, "arkade_computer").network, "bitcoin");

  clearAllUnrollCaches(storage);
  assert.equal(sMutiny.listSpending().length, 0);
  assert.equal(sMain.listSpending().length, 0);
  assert.equal(loadCachedArkInfo(storage), null);
  assert.equal(loadCachedArkInfo(storage, "arkade_computer"), null);
});

test("summarizeEmergencyL1State estimates L1 unroll fees & export/import restores offline exit cache", () => {
  const storage = makeMemoryStorage();
  const storeA = createOfflineUnrollStore(storage, "11".repeat(32), "arkade_computer");
  storeA.upsertSpending({
    outpoint: `${"aa".repeat(32)}:0`,
    txid: "aa".repeat(32),
    vout: 0,
    value: 25_000,
    chain: [
      { txid: "99".repeat(32), type: "COMMITMENT" },
      { txid: "aa".repeat(32), type: "ARK" },
      { txid: "bb".repeat(32), type: "ARK" },
    ],
    psbtsByTxid: { ["aa".repeat(32)]: "psbtA" },
  });
  storeA.setSpendingExit(`${"aa".repeat(32)}:0`, { stage: "waiting_csv", stepsDone: 1 });

  const openPos = {
    positionId: "pos-1",
    status: "open",
    onchain: false,
    vtxoTxid: "cc".repeat(32),
    vtxoVout: 0,
    totalCollateralSats: 40_000,
  };
  const posChains = new Map([
    [
      `${"cc".repeat(32)}:0`,
      [
        { txid: "dd".repeat(32), type: "ARK" },
        { txid: "cc".repeat(32), type: "ARK" },
      ],
    ],
  ]);

  const summary = summarizeEmergencyL1State({
    arkOnline: false,
    positions: [openPos, { positionId: "pos-closed", status: "closed", totalCollateralSats: 10_000 }],
    spendingVtxos: [{ outpoint: `${"aa".repeat(32)}:0`, value: 25_000, chain: storeA.getSpending(`${"aa".repeat(32)}:0`).chain }],
    vaultBalanceSats: 1_000,
    feeRateSatVb: 2,
    positionChains: posChains,
  });

  assert.equal(summary.arkOnline, false);
  assert.equal(summary.cachedSpendingCount, 1);
  assert.equal(summary.spendingTotalSats, 25_000);
  assert.equal(summary.openArkPositionsCount, 1);
  assert.equal(summary.arkPositionCollateralSats, 40_000);
  assert.equal(summary.estimatedHops, 4);
  assert.equal(summary.estimatedMinFeeSats, estimateUnrollCostSats(4, 2));
  assert.equal(summary.needsVaultFunding, true);

  const backup = exportOfflineUnrollBackup({
    store: storeA,
    positions: { [openPos.positionId]: openPos },
    arkInfo: { signerPubkey: "02" + "aa".repeat(32), unilateralExitDelay: 512, network: "bitcoin" },
    arkUrl: "https://arkade.computer",
  });
  assert.equal(backup.v, 1);
  assert.equal(backup.openPositions.length, 1);

  const storeB = createOfflineUnrollStore(makeMemoryStorage(), "11".repeat(32), "arkade_computer");
  // Existing spendingExit progress in storeB must NOT be overwritten
  storeB.setSpendingExit(`${"aa".repeat(32)}:0`, { stage: "unrolling", stepsDone: 2 });
  // the fixture's "PSBTs" are not transactions, so nothing of it is taken over (see the next test)
  const res = importOfflineUnrollBackup(storeB, JSON.stringify(backup), { ownSpendingScriptHex: "5120" + "11".repeat(32) });
  assert.equal(res.spendingImported, 0);
  assert.equal(res.rejected, 1);
  assert.equal(storeB.getSpendingExit(`${"aa".repeat(32)}:0`).stage, "unrolling");

  assert.throws(() => importOfflineUnrollBackup(storeB, "{bad"), /Invalid backup JSON/i);
  assert.throws(() => importOfflineUnrollBackup(storeB, JSON.stringify({ v: 2 })), /Unrecognized/i);
});

/** A virtual transaction as base64 PSBT: spends `prevTxid`, pays `script` `amount`. */
function vtx(prevTxid, script, amount) {
  const tx = new btc.Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: hex.decode(prevTxid), index: 0 });
  tx.addOutput({ script: hex.decode(script), amount: BigInt(amount) });
  return { id: tx.id, psbt: Buffer.from(tx.toPSBT()).toString("base64") };
}

test("an imported exit backup takes over only this wallet's coins, with their whole chain", () => {
  const own = "5120" + "11".repeat(32);
  const other = "5120" + "22".repeat(32);
  const contract = "5120" + "33".repeat(32);
  const parent = vtx("ee".repeat(32), "5120" + "44".repeat(32), 90_000);
  const mine = vtx(parent.id, own, 25_000);
  const theirs = vtx(parent.id, other, 30_000);
  const pos = vtx(parent.id, contract, 40_000);
  const chain = (leaf) => [
    { txid: "99".repeat(32), type: "COMMITMENT" },
    { txid: parent.id, type: "TREE" },
    { txid: leaf.id, type: "ARK" },
  ];
  const entry = (leaf, value) => ({ outpoint: `${leaf.id}:0`, txid: leaf.id, vout: 0, value, chain: chain(leaf) });
  const backup = {
    v: 1,
    unrollStore: {
      spending: {
        [`${mine.id}:0`]: entry(mine, 25_000),
        [`${theirs.id}:0`]: entry(theirs, 30_000), // someone else's coin
      },
      positions: {
        [`${pos.id}:0`]: entry(pos, 40_000),
        [`${"77".repeat(32)}:0`]: { ...entry(pos, 40_000), outpoint: `${"77".repeat(32)}:0` }, // not an open position
      },
      spendingExits: {
        [`${mine.id}:0`]: { stage: "unrolling", stepsDone: 1 },
        [`${theirs.id}:0`]: { stage: "unrolling", stepsDone: 1 },
      },
      extraPsbts: { [parent.id]: parent.psbt, [mine.id]: mine.psbt, [theirs.id]: theirs.psbt, [pos.id]: pos.psbt, ["ab".repeat(32)]: mine.psbt },
    },
  };
  const store = createOfflineUnrollStore(makeMemoryStorage(), "11".repeat(32));
  const res = importOfflineUnrollBackup(store, JSON.stringify(backup), {
    ownSpendingScriptHex: own,
    positionScripts: new Map([[`${pos.id}:0`, contract]]),
  });
  assert.deepEqual(res, { spendingImported: 1, positionsImported: 1, psbtsImported: 3, rejected: 2 });
  assert.ok(store.getSpending(`${mine.id}:0`));
  assert.equal(store.getSpending(`${theirs.id}:0`), null);
  assert.equal(store.getSpendingExit(`${theirs.id}:0`), null, "no exit progress for a coin that is not ours");
  const psbts = store.read().extraPsbts;
  assert.ok(psbts[parent.id] && psbts[mine.id] && psbts[pos.id]);
  assert.equal(psbts[theirs.id], undefined);
  assert.equal(psbts["ab".repeat(32)], undefined, "a PSBT filed under another txid is never taken");

  // a wrong amount, or a chain step missing from the file: not taken
  const store2 = createOfflineUnrollStore(makeMemoryStorage(), "11".repeat(32));
  const bad = JSON.parse(JSON.stringify(backup));
  bad.unrollStore.spending[`${mine.id}:0`].value = 26_000;
  assert.equal(importOfflineUnrollBackup(store2, bad, { ownSpendingScriptHex: own }).spendingImported, 0);
  const gap = JSON.parse(JSON.stringify(backup));
  delete gap.unrollStore.extraPsbts[parent.id];
  assert.equal(importOfflineUnrollBackup(store2, gap, { ownSpendingScriptHex: own }).spendingImported, 0);
  // without knowing its own script the wallet takes no Spending coin at all
  assert.equal(importOfflineUnrollBackup(store2, backup).spendingImported, 0);
});
