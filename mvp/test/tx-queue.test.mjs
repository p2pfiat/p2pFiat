/**
 * Wallet transactions never run into each other (`web/src/tx-queue.js`): the app's queue runs
 * one at a time, and a coin picked for a transaction is never picked again until released.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTxQueue, createCoinReservations } from "../web/src/tx-queue.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("queue runs jobs one at a time, in order, and survives a failing job", async () => {
  const q = createTxQueue();
  const events = [];
  const seen = [];
  q.onChange((s) => seen.push(s.running));
  let concurrent = 0;
  let maxConcurrent = 0;
  const job = (name, ms, fail = false) =>
    q.run(name, async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      events.push(`start ${name}`);
      await sleep(ms);
      events.push(`end ${name}`);
      concurrent--;
      if (fail) throw new Error(`${name} failed`);
      return name;
    });
  // e.g. a manual lock, Auto-Stabilize firing meanwhile, and a failing auto-roll
  const a = job("Lock $2", 30);
  const b = job("Auto-Stabilize", 5, true);
  const c = job("Auto-Roll", 5);
  assert.equal(q.busy(), true);
  assert.equal(await a, "Lock $2");
  await assert.rejects(b, /Auto-Stabilize failed/);
  assert.equal(await c, "Auto-Roll");
  assert.equal(maxConcurrent, 1, "never two at once");
  assert.deepEqual(events, ["start Lock $2", "end Lock $2", "start Auto-Stabilize", "end Auto-Stabilize", "start Auto-Roll", "end Auto-Roll"]);
  assert.equal(q.busy(), false);
  assert.equal(q.current(), null);
  assert.ok(seen.includes("Lock $2") && seen.includes("Auto-Roll"), "listeners see the running job");
});

test("coin reservations: two concurrent picks never get the same coin", () => {
  const r = createCoinReservations({ ttlMs: 1_000 });
  const coins = [
    { txid: "AA", vout: 0, value: 17_040 },
    { txid: "bb", vout: 1, value: 5_000 },
  ];
  const first = r.pick(coins, 3_374, 0);
  const second = r.pick(coins, 3_374, 0);
  assert.equal(first.txid, "AA", "largest first");
  assert.equal(second.txid, "bb", "the reserved coin is skipped");
  assert.equal(r.pick(coins, 3_374, 0), null, "nothing left");
  assert.ok(r.isReserved({ txid: "aa", vout: 0 }, 0), "case-insensitive txid");

  r.release(first);
  assert.equal(r.pick(coins, 3_374, 0).txid, "AA", "released coin is available again");
  // a reservation from a crashed flow expires
  assert.equal(r.pick(coins, 1, 2_000).txid, "AA", "expired reservations free the coin");
  assert.equal(r.pick([{ txid: "cc", vout: 0, value: 100 }], 3_374, 0), null, "too small");
});
