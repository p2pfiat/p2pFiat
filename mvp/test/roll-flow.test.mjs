import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ROLL_PROPOSAL_MAX_AGE_MS,
  assertPreparedRollStillValid,
  createRollCoordinator,
} from "../web/src/roll-flow.js";
import { createTxQueue } from "../web/src/tx-queue.js";

test("assertPreparedRollStillValid accepts matching open position within TTL and rejects stale/changed state", () => {
  const basePrepared = {
    positionId: "pos-1",
    vtxoTxid: "AA".repeat(32),
    vtxoVout: 0,
    preparedAt: 1_000_000,
  };
  const openPos = {
    positionId: "pos-1",
    status: "open",
    vtxoTxid: "aa".repeat(32),
    vtxoVout: 0,
  };

  assert.doesNotThrow(() =>
    assertPreparedRollStillValid(basePrepared, openPos, 1_000_000 + ROLL_PROPOSAL_MAX_AGE_MS)
  );
  assert.throws(
    () => assertPreparedRollStillValid(basePrepared, null, 1_000_000),
    /changed while preparing/
  );
  assert.throws(
    () => assertPreparedRollStillValid(basePrepared, { ...openPos, status: "closed" }, 1_000_000),
    /changed while preparing/
  );
  assert.throws(
    () => assertPreparedRollStillValid(basePrepared, { ...openPos, vtxoTxid: "bb".repeat(32) }, 1_000_000),
    /changed while preparing/
  );
  assert.throws(
    () => assertPreparedRollStillValid(basePrepared, { ...openPos, vtxoVout: 1 }, 1_000_000),
    /changed while preparing/
  );
  assert.throws(
    () => assertPreparedRollStillValid(basePrepared, openPos, 1_000_000 + ROLL_PROPOSAL_MAX_AGE_MS + 1),
    /expired before signing/
  );
});

test("createRollCoordinator runs prepare before queue lock and commit inside queue lock", async () => {
  const events = [];
  const coordinator = createRollCoordinator({
    prepare: async (id, opts) => {
      events.push(`prepare:${id}:${opts.auto}`);
      assert.equal(coordinator.isPreparing(id), true);
      return { id, token: "prop-1" };
    },
    commit: async (prepared) => {
      events.push(`commit:${prepared.id}:${prepared.token}`);
      assert.equal(coordinator.isPreparing(prepared.id), false);
      return { status: "rolled", token: prepared.token };
    },
    runInQueue: async (label, fn) => {
      events.push(`queue-enter:${label}`);
      try {
        return await fn();
      } finally {
        events.push(`queue-exit:${label}`);
      }
    },
  });

  const res = await coordinator.run("pos-1", {
    label: "Rolling pos-1",
    opts: { auto: false },
    onCommitStart: (id, prepared) => events.push(`onCommitStart:${id}:${prepared.token}`),
  });

  assert.deepEqual(res, { status: "rolled", token: "prop-1" });
  assert.deepEqual(events, [
    "prepare:pos-1:false",
    "queue-enter:Rolling pos-1",
    "onCommitStart:pos-1:prop-1",
    "commit:pos-1:prop-1",
    "queue-exit:Rolling pos-1",
  ]);
  assert.equal(coordinator.isPreparing("pos-1"), false);
});

test("unreachable LP or failed preflight never enters tx queue or commits", async () => {
  let queueCalls = 0;
  let commitCalls = 0;
  let onCommitStartCalls = 0;

  const coordinator = createRollCoordinator({
    prepare: async () => {
      throw new Error("NIP-17 RPC timeout for roll/propose");
    },
    commit: async () => {
      commitCalls++;
      return {};
    },
    runInQueue: async (_label, fn) => {
      queueCalls++;
      return fn();
    },
  });

  await assert.rejects(
    () =>
      coordinator.run("pos-unreachable", {
        label: "Rolling pos-unreachable",
        onCommitStart: () => {
          onCommitStartCalls++;
        },
      }),
    /NIP-17 RPC timeout/
  );
  assert.equal(queueCalls, 0);
  assert.equal(commitCalls, 0);
  assert.equal(onCommitStartCalls, 0);
  assert.equal(coordinator.isPreparing("pos-unreachable"), false);
});

test("skipIfBusyBeforeCommit yields cleanly if another tx starts during prepare", async () => {
  let busy = false;
  let queueCalls = 0;
  let commitCalls = 0;

  const coordinator = createRollCoordinator({
    prepare: async (id) => {
      busy = true; // simulate another tx becoming active while checking LP
      return { id };
    },
    commit: async () => {
      commitCalls++;
      return { ok: true };
    },
    runInQueue: async (_label, fn) => {
      queueCalls++;
      return fn();
    },
    isBusy: () => busy,
  });

  const res = await coordinator.run("pos-1", {
    label: "Auto-Roll pos-1",
    skipIfBusyBeforeCommit: true,
  });
  assert.equal(res, null);
  assert.equal(queueCalls, 0);
  assert.equal(commitCalls, 0);
});

test("per-position guard rejects duplicate concurrent prepare while allowing other positions", async () => {
  let releasePos1;
  const pos1Gate = new Promise((r) => {
    releasePos1 = r;
  });
  let prepareCalls = 0;

  const coordinator = createRollCoordinator({
    prepare: async (id) => {
      prepareCalls++;
      if (id === "pos-1") await pos1Gate;
      return { id };
    },
    commit: async (p) => ({ id: p.id }),
    runInQueue: async (_label, fn) => fn(),
  });

  const p1 = coordinator.run("pos-1", { label: "Rolling pos-1" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coordinator.isPreparing("pos-1"), true);

  await assert.rejects(
    () => coordinator.run("pos-1", { label: "Rolling pos-1" }),
    (err) => err?.code === "already-preparing"
  );

  // Another position can prepare concurrently during Phase 1
  const p2 = await coordinator.run("pos-2", { label: "Rolling pos-2" });
  assert.deepEqual(p2, { id: "pos-2" });

  releasePos1();
  assert.deepEqual(await p1, { id: "pos-1" });
  assert.equal(prepareCalls, 2);
});

test("integrates with createTxQueue so queue remains idle during prepare and busy only during commit", async () => {
  const walletTx = createTxQueue();
  const busySnapshots = [];

  const coordinator = createRollCoordinator({
    prepare: async () => {
      busySnapshots.push({ phase: "prepare-start", busy: walletTx.busy(), current: walletTx.current() });
      await new Promise((r) => setTimeout(r, 15));
      busySnapshots.push({ phase: "prepare-end", busy: walletTx.busy(), current: walletTx.current() });
      return { id: "pos-q" };
    },
    commit: async () => {
      busySnapshots.push({ phase: "commit", busy: walletTx.busy(), current: walletTx.current() });
      return { ok: true };
    },
    runInQueue: (label, fn) => walletTx.run(label, fn),
    isBusy: () => walletTx.busy(),
  });

  await coordinator.run("pos-q", { label: "Rolling pos-q" });

  assert.deepEqual(busySnapshots, [
    { phase: "prepare-start", busy: false, current: null },
    { phase: "prepare-end", busy: false, current: null },
    { phase: "commit", busy: true, current: "Rolling pos-q" },
  ]);
  assert.equal(walletTx.busy(), false);
});
