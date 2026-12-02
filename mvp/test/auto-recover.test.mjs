import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectRecoveryTargets,
  createAutoRecoverer,
  isPermanentRecoveryError,
} from "../web/src/auto-recover.js";
import { findOrphanSubmittedPositions, promoteSubmitted } from "../src/lp.mjs";

test("collectRecoveryTargets collects locks, orphan txs, and deduplicates by arkTxid", () => {
  const positions = {
    p1: { positionId: "p1", status: "pending", awaitingFinalize: true, vtxoTxid: "AA".repeat(32) },
    p2: { positionId: "p2", status: "pending", awaitingFinalize: false, vtxoTxid: "BB".repeat(32) },
    p3: { positionId: "p3", status: "open", awaitingFinalize: true, vtxoTxid: "CC".repeat(32) },
    p4: { positionId: "p4", status: "closed", vtxoTxid: "DD".repeat(32) },
  };
  const stuckTxs = [
    { arkTxid: "aa".repeat(32), positionId: null }, // duplicate of p1
    { arkTxid: "ee".repeat(32), positionId: "p-known" }, // has positionId, not orphan
    { arkTxid: "FF".repeat(32), positionId: null }, // true orphan
  ];

  const targets = collectRecoveryTargets({ positions, stuckTxs });
  assert.deepEqual(targets, [
    { kind: "lock", key: "lock:p1", id: "p1", arkTxid: "aa".repeat(32) },
    { kind: "tx", key: "tx:" + "ff".repeat(32), arkTxid: "ff".repeat(32) },
  ]);
});

test("createAutoRecoverer recovers locks and orphan txs sequentially and clears state", async () => {
  const order = [];
  const recovered = [];
  let inFlightObserved = false;

  const recoverer = createAutoRecoverer({
    runLock: async (id) => {
      assert.equal(recoverer.getState(`lock:${id}`)?.inFlight, true);
      inFlightObserved = true;
      order.push(`lock:${id}`);
      return { status: "recovered" };
    },
    runTx: async (txid) => {
      assert.equal(recoverer.getState(`tx:${txid}`)?.inFlight, true);
      order.push(`tx:${txid}`);
      return { status: "recovered-and-refunded", userRefundSats: 12_345 };
    },
    onRecovered: async (target, res) => {
      recovered.push({ key: target.key, status: res.status });
    },
  });

  const summary = await recoverer.runOnce({
    positions: {
      pos1: { positionId: "pos1", status: "pending", awaitingFinalize: true, vtxoTxid: "11".repeat(32) },
    },
    stuckTxs: [{ arkTxid: "22".repeat(32), positionId: null }],
  });

  assert.equal(inFlightObserved, true);
  assert.deepEqual(summary, { attempted: 2, recovered: 2, failed: 0 });
  assert.deepEqual(order, ["lock:pos1", `tx:${"22".repeat(32)}`]);
  assert.deepEqual(recovered, [
    { key: "lock:pos1", status: "recovered" },
    { key: `tx:${"22".repeat(32)}`, status: "recovered-and-refunded" },
  ]);
  assert.equal(recoverer.getState("lock:pos1"), null);
  assert.equal(recoverer.getState(`tx:${"22".repeat(32)}`), null);
});

test("createAutoRecoverer respects isBusy at start and between targets", async () => {
  let busy = true;
  let calls = 0;
  const recoverer = createAutoRecoverer({
    isBusy: () => busy,
    runLock: async () => {
      calls++;
      busy = true; // simulate another tx starting mid-loop
      return { status: "recovered" };
    },
    runTx: async () => {
      calls++;
      return { status: "recovered" };
    },
  });

  const positions = {
    p1: { positionId: "p1", status: "pending", awaitingFinalize: true, vtxoTxid: "11".repeat(32) },
  };
  const stuckTxs = [{ arkTxid: "22".repeat(32), positionId: null }];

  // Skipped completely when busy at start
  assert.deepEqual(await recoverer.runOnce({ positions, stuckTxs }), { attempted: 0, recovered: 0, failed: 0 });
  assert.equal(calls, 0);

  // Stops before second target if wallet becomes busy after first
  busy = false;
  const res = await recoverer.runOnce({ positions, stuckTxs });
  assert.deepEqual(res, { attempted: 1, recovered: 1, failed: 0 });
  assert.equal(calls, 1);
});

test("createAutoRecoverer applies exponential backoff and stops at maxAttempts", async () => {
  let clock = 1_000_000;
  let attempts = 0;
  const recoverer = createAutoRecoverer({
    now: () => clock,
    backoffMs: [1_000, 2_000],
    maxAttempts: 3,
    runLock: async () => {
      attempts++;
      throw new Error("LP offline");
    },
    runTx: async () => ({}),
  });

  const input = {
    positions: { p1: { positionId: "p1", status: "pending", awaitingFinalize: true, vtxoTxid: "11".repeat(32) } },
    stuckTxs: [],
  };

  // Attempt 1 fails -> nextAttemptAt = +1000ms
  assert.deepEqual(await recoverer.runOnce(input), { attempted: 1, recovered: 0, failed: 1 });
  assert.equal(recoverer.getState("lock:p1")?.attempts, 1);
  assert.equal(recoverer.getState("lock:p1")?.permanent, false);
  assert.equal(recoverer.getState("lock:p1")?.lastError, "LP offline");

  // Too early -> skipped
  clock += 999;
  assert.deepEqual(await recoverer.runOnce(input), { attempted: 0, recovered: 0, failed: 0 });
  assert.equal(attempts, 1);

  // Attempt 2 fails -> nextAttemptAt = +2000ms
  clock += 1;
  assert.deepEqual(await recoverer.runOnce(input), { attempted: 1, recovered: 0, failed: 1 });
  assert.equal(attempts, 2);

  clock += 1_999;
  assert.deepEqual(await recoverer.runOnce(input), { attempted: 0, recovered: 0, failed: 0 });

  // Attempt 3 hits maxAttempts
  clock += 1;
  assert.deepEqual(await recoverer.runOnce(input), { attempted: 1, recovered: 0, failed: 1 });
  assert.equal(attempts, 3);

  // Even far in the future, no 4th automatic attempt
  clock += 10_000_000;
  assert.deepEqual(await recoverer.runOnce(input), { attempted: 0, recovered: 0, failed: 0 });
  assert.equal(attempts, 3);
});

test("permanent recovery errors stop automatic retries immediately and reset clears state", async () => {
  for (const msg of [
    "Arkade has no pending transaction abcd for this coin (it may have expired)",
    "No coin of this wallet is locked by this transaction; nothing to recover",
    "Recovered, but no position with the same contract address to rebuild it from; ask the LP to refund it",
    "Transaction expired on server",
  ]) {
    assert.equal(isPermanentRecoveryError(new Error(msg)), true);
  }
  assert.equal(isPermanentRecoveryError(new Error("LP offline")), false);

  let clock = 10_000;
  let calls = 0;
  let shouldFail = true;
  const recoverer = createAutoRecoverer({
    now: () => clock,
    backoffMs: [100],
    maxAttempts: 5,
    runTx: async () => {
      calls++;
      if (shouldFail) throw new Error("Arkade has no pending transaction 1234 (it may have expired)");
      return { status: "recovered-and-refunded", userRefundSats: 500 };
    },
    runLock: async () => ({}),
  });

  const input = { positions: {}, stuckTxs: [{ arkTxid: "aa".repeat(32), positionId: null }] };
  const key = `tx:${"aa".repeat(32)}`;

  await recoverer.runOnce(input);
  assert.equal(calls, 1);
  assert.equal(recoverer.getState(key)?.permanent, true);

  clock += 1_000_000;
  await recoverer.runOnce(input);
  assert.equal(calls, 1, "must not auto-retry permanent failures");

  // Manual reset clears permanent block so retry works
  shouldFail = false;
  recoverer.reset(key);
  assert.equal(recoverer.getState(key), null);
  const res = await recoverer.runOnce(input);
  assert.deepEqual(res, { attempted: 1, recovered: 1, failed: 0 });
  assert.equal(calls, 2);
});

test("prune removes resolved keys without dropping in-flight targets", async () => {
  let releaseInFlight;
  const inFlightLock = new Promise((r) => {
    releaseInFlight = r;
  });

  const recoverer = createAutoRecoverer({
    runLock: async (id) => {
      if (id === "p-active") await inFlightLock;
      throw new Error("temporary");
    },
    runTx: async () => ({}),
  });

  await recoverer.runOnce({
    positions: { pOld: { positionId: "pOld", status: "pending", awaitingFinalize: true, vtxoTxid: "aa".repeat(32) } },
    stuckTxs: [],
  });
  assert.ok(recoverer.getState("lock:pOld"));

  // While p-active is inFlight, prune must not drop lock:p-active
  const activeRun = recoverer.runOnce({
    positions: {
      pOld: { positionId: "pOld", status: "pending", awaitingFinalize: true, vtxoTxid: "aa".repeat(32) },
      "p-active": { positionId: "p-active", status: "pending", awaitingFinalize: true, vtxoTxid: "bb".repeat(32) },
    },
    stuckTxs: [],
  });
  // Allow runOnce microtask loop to enter p-active
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(recoverer.getState("lock:p-active")?.inFlight, true);

  recoverer.prune(new Set());
  assert.equal(recoverer.getState("lock:pOld"), null, "resolved non-inFlight key was pruned");
  assert.equal(recoverer.getState("lock:p-active")?.inFlight, true, "inFlight key was preserved");

  releaseInFlight();
  await activeRun;
});

test("findOrphanSubmittedPositions returns only submitted positions absent from pendingFinalizes", () => {
  const data = {
    pendingFinalizes: {
      ["aa".repeat(32)]: { kind: "open", positionId: "pos-queued-by-id" },
      ["bb".repeat(32)]: { kind: "open", positionId: "other-id" },
    },
    positions: {
      "pos-queued-by-id": { positionId: "pos-queued-by-id", status: "submitted", vtxoTxid: "cc".repeat(32) },
      "pos-queued-by-tx": { positionId: "pos-queued-by-tx", status: "submitted", vtxoTxid: "BB".repeat(32) },
      "pos-open": { positionId: "pos-open", status: "open", vtxoTxid: "dd".repeat(32) },
      "pos-closed": { positionId: "pos-closed", status: "closed", vtxoTxid: "ee".repeat(32) },
      "pos-no-tx": { positionId: "pos-no-tx", status: "submitted" },
      "pos-orphan": { positionId: "pos-orphan", status: "submitted", vtxoTxid: "ff".repeat(32) },
    },
  };

  const orphans = findOrphanSubmittedPositions(data);
  assert.deepEqual(
    orphans.map((p) => p.positionId),
    ["pos-orphan"]
  );
});

test("promoteSubmitted opens a submitted position only while its coin is still there", () => {
  const pos = { positionId: "p1", status: "submitted", vtxoTxid: "aa".repeat(32) };
  const run = (coin, stored = pos) => {
    const data = { positions: { p1: { ...stored } } };
    const done = promoteSubmitted(data, pos, coin);
    return [done, data.positions.p1.status];
  };
  assert.deepEqual(run({ isSpent: false }), [true, "open"]);
  assert.deepEqual(run({ isSpent: false, isSwept: true }), [true, "open"], "a swept coin can be recovered");
  assert.deepEqual(run({ isSpent: true }), [false, "submitted"], "refunded or closed meanwhile");
  assert.deepEqual(run({ isSpent: false, isUnrolled: true }), [false, "submitted"], "onchain");
  assert.deepEqual(run(undefined), [false, "submitted"], "not final on Arkade");
  assert.deepEqual(run({ isSpent: false }, { ...pos, status: "closed" }), [false, "closed"]);
  assert.deepEqual(run({ isSpent: false }, { ...pos, vtxoTxid: "bb".repeat(32) }), [false, "submitted"], "another coin now");
});
