// Arkade's signing key can change: what the app and the LP make of a contract with an old one.
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { contractKeyState, contractServerKey, keyCutoffAt, onServerKey, setServerKeys } from "../web/src/server-key.js";
import { autoRenewal, renewBlocked } from "../web/src/renew.js";
import { autoUnrollDue } from "../web/src/auto-unroll.js";
import { isAutoRollDue } from "../web/src/autoroll.js";
import { canFundSend } from "../web/src/fiat-send.js";
import { buildSpendingCsvSweepTx, evaluatePositionExitPolicy } from "../web/src/l1-exit.js";
import { buildDefaultArkScript, defaultOraclePayoutScripts } from "../src/contract.mjs";
import { randomEvenKey } from "../src/crypto.mjs";
import { buildContractScript } from "../web/src/position-scan.js";

const DAY = 86_400;
const NOW = 1_800_000_000;
const [now, old, gone, other] = Array.from({ length: 4 }, () => randomEvenKey());
const info = (cutoff = 0) => ({
  signerPubkey: `02${now.pubHex}`,
  deprecatedSigners: [
    { pubkey: `03${old.pubHex}`, cutoffDate: String(cutoff) },
    { pubkey: `02${gone.pubHex}`, cutoffDate: String(NOW - DAY) },
  ],
});
const pos = (key, extra = {}) => ({ status: "open", side: "short", disputeManifest: { manifest_version: 8, ark_server_pubkey_hex: key.pubHex }, ...extra });

test("the state of a contract's server key", () => {
  setServerKeys(null);
  assert.equal(contractKeyState(pos(old), NOW), "current", "nothing known yet: nothing changes");
  setServerKeys(info());
  assert.equal(contractKeyState(pos(now), NOW), "current");
  assert.equal(contractKeyState(pos(old), NOW), "old", "no last day given");
  assert.equal(contractKeyState(pos(gone), NOW), "closed", "past its last day");
  assert.equal(contractKeyState(pos(other), NOW), "closed", "Arkade does not know it any more");
  assert.equal(contractKeyState(pos(gone, { onchain: true }), NOW), "current", "on Bitcoin the server does not sign");
  assert.equal(contractKeyState({ status: "open", disputeManifest: { manifest_version: 4 } }, NOW), "current");
  assert.equal(contractServerKey({}), null);

  setServerKeys(info(NOW + DAY));
  assert.equal(contractKeyState(pos(old), NOW), "old");
  assert.equal(contractKeyState(pos(old), NOW + DAY), "old", "the last day itself still counts");
  assert.equal(contractKeyState(pos(old), NOW + DAY + 1), "closed");
  assert.equal(keyCutoffAt(pos(old)), NOW + DAY);
  assert.equal(keyCutoffAt(pos(now)), 0);
});

test("the oracles' standard addresses follow the key, their own do not", () => {
  const oracles = [1, 2, 3].map(() => randomEvenKey().pubHex);
  const scripts = (key, delay = 2_048) => defaultOraclePayoutScripts(oracles, key.pubXOnly, BigInt(delay));
  const p = pos(old, { exitDelaySecs: 2_048 });
  p.disputeManifest.oracle_payout_scripts = scripts(old);
  assert.deepEqual(onServerKey(p, now.pubHex, 2_048n).disputeManifest.oracle_payout_scripts, scripts(now));
  assert.deepEqual(onServerKey(p, now.pubHex, 4_096n).disputeManifest.oracle_payout_scripts, scripts(now, 4_096), "with the wait Arkade asks now");
  assert.equal(onServerKey(p, old.pubHex, 2_048n), p, "the same key: the same terms");
  assert.deepEqual(p.disputeManifest.oracle_payout_scripts, scripts(old), "not changed in place");
  const own = { ...scripts(old)[1], ark_script_hex: `5120${other.pubHex}` };
  p.disputeManifest.oracle_payout_scripts = [scripts(old)[0], own, scripts(old)[2]];
  assert.deepEqual(onServerKey(p, now.pubHex, 2_048n).disputeManifest.oracle_payout_scripts, [scripts(now)[0], own, scripts(now)[2]]);
});

test("a contract with an old key is renewed as soon as that is free", () => {
  const coin = (days, extra = {}) => ({ expiresAt: new Date((NOW + days * DAY) * 1000), swept: false, steps: 1, ...extra });
  const due = (days, o) => autoRenewal(pos(old), coin(days), { nowSecs: NOW, ...o });
  assert.equal(due(6.5, { keyState: "current", free: true }), null);
  assert.equal(due(6.5, { keyState: "old", free: true }), "renew");
  assert.equal(due(6.5, { keyState: "old", free: false }), null, "Arkade still asks a fee: wait");
  assert.equal(due(1, { keyState: "old", free: false }), "renew");
  assert.equal(due(-1, { keyState: "old", free: true }), null);
  assert.equal(due(1, { keyState: "closed", free: true }), null, "Arkade would refuse it");
  assert.equal(autoRenewal(pos(gone), coin(-1, { swept: true }), { nowSecs: NOW, keyState: "closed" }), "recover", "a swept coin can still be recovered");

  const raw = { txid: "aa", vout: 0, value: 1_000, isSpent: false, isPreconfirmed: false, expiresAt: new Date((NOW + 6.5 * DAY) * 1000) };
  assert.match(renewBlocked(raw, 1_000, NOW, { feeSats: 0 }), /./);
  assert.equal(renewBlocked(raw, 1_000, NOW, { feeSats: 0, moving: true }), null);
  assert.match(renewBlocked(raw, 1_000, NOW, { feeSats: 5, moving: true }), /./);
});

test("Arkade refuses the old key: Bitcoin, in time, and nothing offered that cannot work", () => {
  setServerKeys(info());
  const p = pos(gone, { vtxoTxid: "aa".repeat(32), openedAt: NOW - 10 * DAY, termSecs: DAY, autoRoll: true, notional: 10 });
  const live = { ...p, disputeManifest: pos(now).disputeManifest };
  assert.equal(isAutoRollDue(p, NOW), false);
  assert.equal(isAutoRollDue(live, NOW), true);
  setServerKeys({ ...info(), deprecatedSigners: [] });
  assert.equal(canFundSend(p), false);
  assert.equal(canFundSend(live), true);

  const base = { pos: p, hasDispute: true, arkOnline: true, lpOnline: true, hasOffchainDispute: true, locked: false, legacy: false };
  const before = evaluatePositionExitPolicy(base);
  const after = evaluatePositionExitPolicy({ ...base, keyClosed: true });
  assert.equal(before.canRollOrRenew, true);
  assert.deepEqual([after.canRollOrRenew, after.canForceExitDlcOnArk, after.canForceExitDlc, after.requiresArkExitFirst], [false, false, false, true]);
  assert.equal(after.canExitArk, before.canExitArk, "step 1, to Bitcoin, stays open");

  // the app exits in the last day and a half, as always; only there is no failed renewal to wait for
  const at = { expiresAt: NOW + 21 * 3_600, nowSecs: NOW };
  assert.equal(autoUnrollDue(p, at).due, false);
  assert.equal(autoUnrollDue(p, { ...at, noRenewal: true }).due, true);
  assert.equal(autoUnrollDue(p, { ...at, expiresAt: NOW + 40 * 3_600, noRenewal: true }).due, false);
});

// ---- the parties' own coins

const m = new Map();
globalThis.localStorage = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
const W = await import("../web/src/wallet.js");
const user = randomEvenKey();
const DELAY = 2_048n;
const scriptOf = (key) => buildDefaultArkScript(user.pubXOnly, key.pubXOnly, DELAY);
/** The app with one coin under Arkade's present key and one under the former. */
function app({ report } = {}) {
  const calls = [];
  const coin = (key, value) => ({ txid: String(value).padStart(64, "0"), vout: 0, value, script: hex.encode(scriptOf(key).pkScript), expiresAt: new Date(Date.now() + 5.9 * DAY * 1000) });
  const w = Object.create(W.BrowserP2pFiatWallet.prototype);
  Object.assign(w, {
    userKey: W.keyFromHex(user.privHex), info: info(), serverXOnly: now.pubXOnly, exitDelaySecs: DELAY, userArkScript: scriptOf(now), arkOnline: true,
    _coins: { size: () => 0, isReserved: () => false },
    indexerProvider: { getVirtualTxs: async () => ({ txs: [] }) },
    wallet: {
      getVtxos: async () => [coin(old, 50_000), coin(now, 9_000)],
      getVtxoManager: async () => ({
        migrateDeprecatedSignerVtxos: async () => (calls.push("move"), report || { vtxos: { migrated: [{ value: 50_000 }] } }),
        renewVtxos: async () => void calls.push("renew"),
      }),
    },
  });
  return { w, calls };
}

test("the app moves its own coins to the new key, and spends none under the old one", async () => {
  const { w, calls } = app();
  assert.deepEqual((await w.freeCoins()).map((c) => c.value), [9_000]);
  assert.equal(await w.refreshCoins(), "Arkade has a new key");
  assert.deepEqual(calls, ["move"]);
  // a coin of which Arkade did not give the script is not held back
  w.wallet.getVtxos = async () => [{ txid: "aa".repeat(32), vout: 0, value: 7_000 }];
  assert.equal((await w.freeCoins()).length, 1);
  assert.equal(await w.moveCoinsToNewKey(await w.wallet.getVtxos()), 0);
  assert.deepEqual(calls, ["move"], "nothing to move: Arkade is not asked");
  // a move that failed is said, not taken for done
  await assert.rejects(app({ report: { vtxos: { migrated: [], error: "server busy" } } }).w.refreshCoins(), /server busy/);
});

test("a server key that changes while the app is open", () => {
  const { w } = app();
  w._useServerInfo({ signerPubkey: `02${old.pubHex}`, deprecatedSigners: [], unilateralExitDelay: "2048" });
  assert.equal(hex.encode(w.userArkScript.pkScript), hex.encode(scriptOf(old).pkScript));
  assert.equal(contractKeyState(pos(old), NOW), "current");
  w._useServerInfo({ ...info(), unilateralExitDelay: "2048" });
  assert.equal(hex.encode(w.userArkScript.pkScript), hex.encode(scriptOf(now).pkScript));
  assert.equal(contractKeyState(pos(old), NOW), "old");
});

test("Spending coins on Bitcoin are claimed with the key they were made with", async () => {
  const { w } = app();
  const script = { a: scriptOf(old), b: scriptOf(now), c: scriptOf(other) };
  const real = globalThis.fetch;
  globalThis.fetch = async (u) => new Response(JSON.stringify({ vout: [{ scriptpubkey: hex.encode(script[String(u).at(-1)].pkScript) }] }));
  let coins;
  try {
    coins = [];
    for (const t of ["a", "b", "c"]) coins.push(hex.encode(await w._serverKeyOnBitcoin(t, 0)));
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(coins, [old.pubHex, now.pubHex, now.pubHex]);

  const dest = btc.p2tr(user.pubXOnly, undefined, btc.TEST_NETWORK).address;
  const built = await buildSpendingCsvSweepTx({
    coins: [{ txid: "aa".repeat(32), vout: 0, value: 50_000, serverXOnly: old.pubXOnly }, { txid: "bb".repeat(32), vout: 1, value: 9_000 }],
    userKey: W.keyFromHex(user.privHex), serverXOnly: now.pubXOnly, exitDelaySecs: Number(DELAY), destAddress: dest, network: btc.TEST_NETWORK,
  });
  // each input is signed for the script of its own coin
  const tx = btc.Transaction.fromRaw(hex.decode(built.rawTxHex), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  const prev = [scriptOf(old), scriptOf(now)];
  for (const i of [0, 1]) {
    const [sig, leaf] = tx.getInput(i).finalScriptWitness;
    assert.equal(hex.encode(leaf), hex.encode(prev[i].exit()[1].slice(0, -1)));
    const hash = tx.preimageWitnessV1(i, prev.map((s) => s.pkScript), btc.SigHash.DEFAULT, [50_000n, 9_000n], -1, leaf, 0xc0);
    assert.ok(schnorr.verify(sig, hash, user.pubXOnly), `input ${i}`);
  }
});

test("the search for lost contracts also looks for those under a former key", async () => {
  const { w } = app();
  const lp = randomEvenKey();
  const quorum = { threshold: 2, oracles: [1, 2, 3].map(() => ({ pubkey: randomEvenKey().pubHex })) };
  const { contractScript } = buildContractScript({ userPubXOnly: user.pubXOnly, lpPubXOnly: lp.pubXOnly, quorum, serverXOnly: old.pubXOnly, exitDelaySecs: Number(DELAY), partyLeaves: true, offchainDisputeV5: true });
  const script = hex.encode(contractScript.pkScript);
  w.indexerProvider = {
    getVtxos: async ({ scripts = [] }) => ({ vtxos: scripts.includes(script) ? [{ txid: "cc".repeat(32), vout: 0, value: 33_400, script, isSpent: false }] : [] }),
    getVirtualTxs: async () => ({ txs: [] }),
  };
  const res = await w.scanLostPositions({ counterparties: [{ pubkey: lp.pubHex, name: "LP" }], quorums: [quorum] });
  assert.deepEqual(res.found.map((f) => f.outpoint), [`${"cc".repeat(32)}:0`]);
});
