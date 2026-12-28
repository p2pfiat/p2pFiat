/**
 * The pure parts of not depending on the LP: which signed coins must be moved, and when a half-done
 * close or roll opens the exit through the Nostracles.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { forgetSignedCoin, loadSignedCoins, rememberSignedCoin, signedCoinDue, SIGNED_COIN_WAIT_SECS } from "../web/src/signed-coins.js";
import { evaluatePositionExitPolicy } from "../web/src/l1-exit.js";

const mem = new Map();
const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };

test("a signed coin is remembered once, by its latest signature, until it is forgotten", () => {
  const coin = { txid: "AB".repeat(32), vout: 1 };
  rememberSignedCoin({ ...coin, positionId: "one", at: 100 }, storage);
  rememberSignedCoin({ ...coin, positionId: "two", at: 200 }, storage);
  rememberSignedCoin({ ...coin, vout: 2, positionId: "three", at: 300 }, storage);
  assert.deepEqual(loadSignedCoins(storage).map((c) => c.positionId), ["two", "three"]);
  forgetSignedCoin({ txid: "ab".repeat(32), vout: 1 }, storage);
  assert.deepEqual(loadSignedCoins(storage).map((c) => c.positionId), ["three"]);
  mem.set("p2pfiat_signed_coins_v1", "not json");
  assert.deepEqual(loadSignedCoins(storage), []);
});

test("a coin is moved once its open is not going to happen", () => {
  const entry = { at: 1_000 };
  const pending = { status: "pending" };
  assert.equal(signedCoinDue(entry, pending, 1_000 + SIGNED_COIN_WAIT_SECS - 1), false, "the LP may still finish");
  assert.equal(signedCoinDue(entry, pending, 1_000 + SIGNED_COIN_WAIT_SECS), true);
  assert.equal(signedCoinDue(entry, { ...pending, openRefused: true }, 1_001), true);
  assert.equal(signedCoinDue(entry, undefined, 1_001), true, "the app gave the open up");
});

test("an unfinished step opens the Nostracle exit although the LP says it is online", () => {
  const pos = { disputeScriptHex: "51", disputeManifest: { manifest_version: 8 } };
  const healthy = { pos, lpState: "online", arkOnline: true };
  const normal = evaluatePositionExitPolicy(healthy);
  assert.equal(normal.canForceExitDlcOnArk, false);
  assert.equal(normal.canForceExitDlc, false);
  const stuck = evaluatePositionExitPolicy({ ...healthy, stepStuck: true });
  assert.equal(stuck.requiresArkExitFirst, true, "the coin is locked on Arkade");
  assert.equal(stuck.canForceExitDlcOnArk, false);
  assert.equal(stuck.canForceExitDlc, false, "first the exit to Bitcoin");
  assert.match(stuck.blockReason, /first do step 1/);
  const onchain = evaluatePositionExitPolicy({ ...healthy, pos: { ...pos, onchain: true }, stepStuck: false });
  assert.equal(onchain.canForceExitDlc, true, "once on Bitcoin nothing waits for the LP");
});
