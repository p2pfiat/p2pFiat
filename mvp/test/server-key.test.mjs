// Arkade's signing key can change: what the app and the LP make of a contract with an old one.
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { CSVMultisigTapscript, InMemoryContractRepository, InMemoryWalletRepository, SingleKey, Wallet } from "@arkade-os/sdk";
import { KEY_CLOSED_TEXT, arkExitClosed, contractKeyState, contractServerKey, keyCutoffAt, onServerKey, setServerKeys } from "../web/src/server-key.js";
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
  for (const unreadable of ["soon", "2027-01-01", "-5"]) {
    setServerKeys(info(unreadable));
    assert.equal(contractKeyState(pos(old), NOW), "closed", `a last day that cannot be read: ${unreadable}`);
  }
  for (const none of ["0", "", null, undefined, 0]) {
    setServerKeys({ ...info(), deprecatedSigners: [{ pubkey: `03${old.pubHex}`, cutoffDate: none }] });
    assert.equal(contractKeyState(pos(old), NOW), "old");
  }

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

test("a server key that changes while the app is open", async () => {
  const { w } = app();
  await w._useServerInfo({ signerPubkey: `02${old.pubHex}`, deprecatedSigners: [], unilateralExitDelay: "2048" });
  assert.equal(hex.encode(w.userArkScript.pkScript), hex.encode(scriptOf(old).pkScript));
  assert.equal(contractKeyState(pos(old), NOW), "current");
  await w._useServerInfo({ ...info(), unilateralExitDelay: "2048" });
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
    // no answer: say so, rather than sign with a guessed key
    for (const none of [async () => new Response("busy", { status: 503 }), async () => new Response("<html>"), async () => Promise.reject(new Error("offline"))]) {
      globalThis.fetch = none;
      await assert.rejects(w._serverKeyOnBitcoin("a", 0), /could not be read from Bitcoin/);
    }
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

test("the SDK's wallet follows the new key too, also when there is no coin to move", async () => {
  const { w } = app();
  const live = {
    network: "mutinynet", dust: 330n, sessionDuration: 60n, unilateralExitDelay: DELAY, boardingExitDelay: 7_776_256n, vtxoMinAmount: 1n, vtxoMaxAmount: -1n, utxoMinAmount: 1n, utxoMaxAmount: -1n,
    forfeitPubkey: `02${other.pubHex}`, forfeitAddress: btc.p2wpkh(hex.decode(`02${other.pubHex}`), btc.TEST_NETWORK).address,
    checkpointTapscript: hex.encode(CSVMultisigTapscript.encode({ pubkeys: [other.pubXOnly], timelock: { type: "seconds", value: DELAY } }).script),
    fees: { intentFee: {}, txFeeRate: "0" }, digest: "a",
  };
  let served = { ...live, signerPubkey: `02${old.pubHex}`, deprecatedSigners: [] };
  w.wallet = await Wallet.create({
    identity: SingleKey.fromHex(user.privHex),
    arkProvider: { getInfo: async () => served },
    indexerProvider: {
      getVtxos: async () => ({ vtxos: [] }),
      subscribeForScripts: async () => "sub",
      unsubscribeForScripts: async () => {},
      getSubscription: async function* (_id, signal) {
        await new Promise((done) => signal.addEventListener("abort", done)); // open, and silent
      },
    },
    onchainProvider: { getCoins: async () => [], getChainTip: async () => ({ height: 1, time: NOW, hash: "00".repeat(32) }), watchAddresses: async () => () => {} },
    settlementConfig: false,
    storage: { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() },
  });
  await w._useServerInfo(served);
  const before = await w.wallet.getAddress();
  assert.equal(before, scriptOf(old).address("tark", old.pubXOnly).encode());
  served = { ...live, signerPubkey: `02${now.pubHex}`, deprecatedSigners: info().deprecatedSigners };
  await w._useServerInfo(served);
  assert.equal(await w.wallet.getAddress(), scriptOf(now).address("tark", now.pubXOnly).encode());
  assert.equal(hex.encode(w.wallet.arkServerPublicKey), now.pubHex);
  // both the old and the new address are still watched for coins
  const watched = (await (await w.wallet.getContractManager()).getContracts()).map((c) => c.script);
  for (const key of [old, now]) assert.ok(watched.includes(hex.encode(scriptOf(key).pkScript)));

  await w.wallet.dispose();

  // one that failed is tried again at the next check, though this wallet knows the key already
  let tries = 0;
  w.wallet = { arkServerPublicKey: old.pubXOnly, handleServerInfoChanged: async () => void (tries += 1) };
  await w._useServerInfo(served);
  await w._useServerInfo(served);
  assert.equal(tries, 2);
});

test("past the cutoff the app starts no close and no forced exit on Arkade", async () => {
  const { w } = app();
  const past = { pubkey: `02${gone.pubHex}`, cutoffDate: String(Math.floor(Date.now() / 1000) - 60) };
  await w._useServerInfo({ ...info(), deprecatedSigners: [info().deprecatedSigners[0], past], unilateralExitDelay: "2048" });
  const asked = [];
  Object.assign(w, {
    callLp: async (_t, method) => (asked.push(method), Promise.reject(new Error("the LP was asked"))),
    getNip17Peer: () => (asked.push("nostr"), { sockets: new Map([[1, 1]]) }),
    _independentSpot: async () => 100_000,
  });
  const save = (p) => localStorage.setItem("p2pfiat_user_positions", JSON.stringify({ x: { positionId: "x", vtxoTxid: "ab".repeat(32), ...p } }));
  const blind = { targetSlotEpoch: NOW - 600, locks: [], disputeMode: "ark" };
  save(pos(gone, { pendingBlindExit: blind }));
  assert.equal(await w.prepareClose("x"), null);
  await assert.rejects(w.closePosition("x"), { message: KEY_CLOSED_TEXT });
  await assert.rejects(w.forceOffchainDisputeExit("x"), { message: KEY_CLOSED_TEXT });
  assert.deepEqual(asked, [], "neither the LP nor a Nostracle was asked");

  // the old key still signs: nothing is held back
  save(pos(old));
  await assert.rejects(w.closePosition("x"), /the LP was asked/);
  // one that a Nostracle signed already may be finished
  assert.equal(arkExitClosed(pos(gone)), true);
  assert.equal(arkExitClosed(pos(gone, { pendingDispute: { spot: 1 } })), false);
  assert.equal(arkExitClosed(pos(gone, { onchain: true })), false, "on Bitcoin it settles");
});

test("a swept contract from before manifest v7 is paid out, as it cannot move to the new key", () => {
  const { w } = app();
  w._disputeLeavesOf = () => [{}];
  const at = (key, manifest_version) => w.needsPayout({ ...pos(key), disputeManifest: { manifest_version, ark_server_pubkey_hex: key.pubHex } });
  assert.deepEqual([at(now, 6), at(old, 6), at(gone, 6), at(old, 7), at(gone, 8)], [false, true, true, false, false]);
});
