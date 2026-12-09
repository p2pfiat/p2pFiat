import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextBlindRetry,
  createBlindExitWatcher,
  BLIND_RETRY_MIN_SECS,
  BLIND_RETRY_MAX_SECS,
} from "../src/lp-blind-watch.mjs";

test("a round that asked the oracles and did not settle waits longer each time, up to 30 min", () => {
  let st = null;
  const waits = [];
  for (let i = 0; i < 10; i++) {
    st = nextBlindRetry(st, 1_000, { settled: false, failed: false, askedOracles: true });
    waits.push(st.wait);
  }
  assert.deepEqual(waits.slice(0, 4), [30, 60, 120, 240]);
  assert.equal(waits.at(-1), BLIND_RETRY_MAX_SECS);
  assert.equal(st.nextAt, 1_000 + BLIND_RETRY_MAX_SECS);
});

test("an error backs off too; a settled position clears; a pass that asked nobody changes nothing", () => {
  const first = nextBlindRetry(null, 0, { settled: false, failed: true, askedOracles: false });
  assert.equal(first.wait, BLIND_RETRY_MIN_SECS);
  assert.equal(nextBlindRetry(first, 10, { settled: true, failed: false, askedOracles: true }), null);
  assert.equal(nextBlindRetry(first, 10, { settled: false, failed: false, askedOracles: false }), first);
  assert.equal(nextBlindRetry(null, 10, { settled: false, failed: false, askedOracles: false }), null);
});

test("a pass that asks no oracle (no lock found) sets no backoff", async () => {
  let now = 1_000;
  let fetches = 0;
  const pos = {
    positionId: "p1",
    status: "open",
    disputeManifest: { manifest_version: 6 },
    oracleQuorum: { oracles: [{ pubkey: "a".repeat(64) }] },
    vtxoTxid: "b".repeat(64),
    vtxoVout: 0,
  };
  const watcher = createBlindExitWatcher({
    store: { read: () => ({ positions: { p1: pos } }), update: (fn) => fn({ positions: { p1: pos } }) },
    relays: [],
    lpKey: { pubHex: "c".repeat(64) },
    serverXOnly: new Uint8Array(32),
    fetchExitRequests: async () => {
      fetches++;
      throw new Error("relay down");
    },
    requestDisputeSig: async () => ({}),
    nowSecs: () => now,
    log: { log() {}, warn() {} },
  });
  // refreshLocks swallows fetch errors: nothing asked, no lock, so no backoff and a fetch per tick
  await watcher.tick();
  await watcher.tick();
  assert.equal(fetches, 2);
  assert.equal(watcher.retryState("p1"), null);
});
