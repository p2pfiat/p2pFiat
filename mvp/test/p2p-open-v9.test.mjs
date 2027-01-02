// Opening a contract with a locked term (v9) between two users: two real wallets, the one that posted
// the order (the maker) and the one that takes it, against a simulated Arkade operator. Also what
// happens when one of the two apps cheats.
import test from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

// each wallet runs in its own context and sees only its own storage
const who = new AsyncLocalStorage();
const stores = { taker: new Map(), maker: new Map() };
const mem = () => stores[who.getStore() || "taker"];
globalThis.localStorage = {
  getItem: (k) => mem().get(k) ?? null,
  setItem: (k, v) => mem().set(k, String(v)),
  removeItem: (k) => mem().delete(k),
  key: (i) => [...mem().keys()][i] ?? null,
  get length() {
    return mem().size;
  },
};
// relays that accept every order
globalThis.WebSocket = class {
  constructor() {
    setTimeout(() => this.onopen?.(), 0);
  }
  send(text) {
    const [, event] = JSON.parse(text);
    if (!published.some((e) => e.id === event.id)) published.push(event); // once, not per relay
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(["OK", event.id, true]) }), 0);
  }
  close() {}
};
const published = [];
globalThis.fetch = async () => new Response("{}", { status: 503 });

import { hex } from "@scure/base";
import * as btc from "@scure/btc-signer";
import { CSVMultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import { randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { checkQuote, manifestSigValid, quoteFeesExpected, refundDelaySecs, refundSigValid } from "../web/src/contract-check.js";
import { CONTRACT_FIELDS } from "../web/src/contract-papers.js";
import { computeDisputeManifestHash, disputeLeavesFromTapTree } from "../web/src/dispute-manifest.js";
import { evaluatePositionExitPolicy } from "../web/src/l1-exit.js";
import { l1CloseTimes } from "../web/src/l1-position.js";
import { longLockOf, ownExitDelaySecs, ownLockedUntil } from "../web/src/long-lock.js";
import { LocalOrderBook, MAX_ORDERS_PER_EVENT, offersPerTerm, verifyOfferEvent } from "../web/src/offerbook.js";
import { createLpServer } from "../src/lp.mjs";
import { signedOffer } from "./fixtures/events.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pickAutoOffer } from "../web/src/oracle-choice.js";
import { LOCKED_TERM_DAYS, checkTakerCoin, lockedTermText, openFeeText, orderAmountInput, p2pBackupWatchtowers } from "../web/src/p2p-open.js";
import { buildQuorumForPreset } from "../web/src/offerbook.js";
import { openTries } from "../web/src/open-recovery.js";
import { setServerKeys } from "../web/src/server-key.js";
import { clearAllWalletAuth } from "../web/src/nostr-account.js";
import { createCoinReservations } from "../web/src/tx-queue.js";
import { bountyScriptOf } from "../web/src/watchtower-bounty.js";
import * as W from "../web/src/wallet.js";
import { FakeArk, INFO, server } from "./fixtures/fake-ark.mjs";

const DAY = 86_400;
const TERM = 91 * DAY; // 3 months
const SPOT = 90_000;
const EXIT_DELAY = Number(INFO.unilateralExitDelay);
const LS_POSITIONS = "p2pfiat_user_positions";
const near = (a, b) => assert.ok(Math.abs(a - b) <= 2, `${a} is not about ${b}`);
const other = (name) => (name === "taker" ? "maker" : "taker");

const ark = new FakeArk();
const keys = { taker: randomEvenKey(), maker: randomEvenKey() };
const nostr = { taker: randomEvenKey(), maker: randomEvenKey() };
const watchtowers = { taker: randomEvenKey().pubHex, maker: randomEvenKey().pubHex };
ark.parties = Object.values(keys);

let tamper = (_method, reply) => reply; // what the asking app receives
let forge = (_method, params) => params; // what the answering app receives
const wrapped = []; // sent to a watchtower
const registered = [];
let txid = 0;
let spot = SPOT; // the BTC price that both apps see
const wallets = {};
for (const name of ["taker", "maker"]) {
  const key = keys[name];
  const script = buildDefaultArkScript(key.pubXOnly, server.pubXOnly, BigInt(EXIT_DELAY));
  wallets[name] = Object.assign(Object.create(W.BrowserP2pFiatWallet.prototype), {
    userKey: W.keyFromHex(key.privHex),
    nostrKey: W.keyFromHex(nostr[name].privHex),
    serverXOnly: server.pubXOnly,
    exitDelaySecs: BigInt(EXIT_DELAY),
    info: INFO,
    userArkScript: script,
    arkProvider: ark,
    indexerProvider: ark,
    wallet: {
      getVtxos: async () => [...ark.coins.values()].filter((c) => c.owner === name && !c.isSpent),
      makeGetPendingTxIntentSignature: async () => ({}),
    },
    _openRetryMs: 1,
    _coins: createCoinReservations(),
    _spotGuard: async () => spot,
    _approvedOracles: () => buildQuorumForPreset(W.getQuorumPreset()).oracles.map((o) => ({ pubkey: o.pubkey })),
    refreshCoins: async () => null,
    getNip17Peer: () => ({ connect: async () => 1, sockets: new Map([[1, 1]]), sendWrapped: async (to, text) => void wrapped.push([name, to, JSON.parse(text)]) }),
    ensureP2pCloseListener: () => {},
    cachePositionUnroll: async () => {},
    callLp: async (target, method, params) => {
      assert.equal(target.pubkey, nostr[other(name)].pubHex, "asked the other side");
      const body = forge(method, JSON.parse(JSON.stringify(params)));
      const reply = await who.run(other(name), () => wallets[other(name)]._handleP2pMakerRpc(method, body, nostr[name].pubHex));
      return tamper(method, JSON.parse(JSON.stringify(reply)));
    },
    registerWithWatchtower: async (id, watchtower) => void registered.push([name, id, watchtower]),
  });
}
test.after(() => {
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); // the time limits of proposals still run
});

const as = (name, fn) => who.run(name, () => fn(wallets[name]));
const records = (name) => JSON.parse(stores[name].get(LS_POSITIONS) || "{}");

/** Two wallets with one coin each and no positions. */
function fresh({ sats = 200_000, life = { taker: 6 * DAY, maker: 5 * DAY } } = {}) {
  ark.coins.clear();
  ark.finalized = [];
  ark.held.clear();
  ark.pending.clear();
  ark.fault = {};
  registered.length = wrapped.length = published.length = 0;
  tamper = (_m, r) => r;
  forge = (_m, p) => p;
  spot = SPOT;
  setServerKeys(INFO);
  for (const name of ["taker", "maker"]) {
    stores[name].clear();
    stores[name].set("p2pfiat_watchtower_pubkey", watchtowers[name]);
    const w = wallets[name];
    w._coins = createCoinReservations();
    w.activeP2pOrder = w._lastOrderSpot = null;
    w._p2pOpening = false;
    w._answerer = undefined;
    delete w._refuseUnlocked;
    const id = (++txid).toString(16).padStart(64, "0");
    ark.coins.set(`${id}:0`, {
      txid: id, vout: 0, value: sats, owner: name, isSpent: false, script: hex.encode(w.userArkScript.pkScript),
      expiresAt: new Date(Date.now() + life[name] * 1000),
    });
  }
}
/** Until fresh(): the apps as they were before every long was locked, to see what they refuse besides that. */
const withoutTheRule = () => Object.values(wallets).forEach((w) => (w._refuseUnlocked = () => {}));
const post = (over = {}) => {
  if (over.longLock === false) withoutTheRule();
  return as("maker", (w) =>
    w.postP2pOrder({ side: "long", notional: 50, spotPrice: SPOT, fundingRateBpsPerDay: -2, termSecs: TERM, longLock: true, ...over })
  );
};
const inBook = (event) => offersPerTerm(verifyOfferEvent(event))[0];
const offer = () => {
  const o = inBook(published.findLast((e) => e.kind === 38384 && JSON.parse(e.content).availableLiquiditySats > 0));
  // the order book has only orders with a lock: one without is made up here, for what the apps refuse
  return wallets.maker.activeP2pOrder?.longLock === false ? { ...o, longLock: undefined, lockFeeBps: 0 } : o;
};
/** Take the order as the app does: from the offer in the order book. */
const take = (over = {}, notional = 50) => {
  if (over.longLock === false) withoutTheRule();
  const o = offer();
  const target = { pubkey: o.pubkey, preferNip17: true, offer: o, termSecs: o.termSecs, longLock: o.longLock === true, ...over };
  return as("taker", (w) => w.openPosition(notional, target, o.lpName, "USD", o.takerSide, { openMode: "fast" }));
};
async function open(over = {}) {
  await post(over);
  const pos = await take();
  return { id: pos.positionId, t: records("taker")[pos.positionId] || pos, m: records("maker")[pos.positionId], pos };
}
/** Nothing was sent to Arkade, and the coins of both are free again. */
function nothingHappened() {
  assert.ok([...ark.coins.values()].every((c) => !c.isSpent));
  assert.deepEqual(records("maker"), {});
}

test("an open between two users locks the long side, whichever of the two that is", async () => {
  for (const makerSide of ["long", "short"]) {
    fresh();
    const { id, pos, m } = await open({ side: makerSide, fundingRateBpsPerDay: makerSide === "long" ? -2 : 2 });
    const takerSide = makerSide === "long" ? "short" : "long";
    assert.equal(pos.status, "open");
    assert.equal(m.status, "open");
    assert.equal(m.pendingSince, undefined);
    assert.equal(m.inputOutpoint, undefined);
    assert.equal(m.vtxoTxid, pos.vtxoTxid);
    assert.deepEqual([pos.side, m.side], [takerSide, makerSide]);
    assert.deepEqual([pos.termSecs, m.termSecs], [TERM, TERM]);
    // all that a forced exit needs, also in the app that got the contract from the other side
    for (const f of CONTRACT_FIELDS) assert.ok(pos[f], f);
    for (const f of CONTRACT_FIELDS) assert.equal(pos[f], m[f], f);

    const manifest = m.disputeManifest;
    assert.deepEqual(manifest, pos.disputeManifest);
    assert.equal(manifest.manifest_version, 9);
    assert.equal(manifest.ends_at, manifest.opened_at + TERM);
    assert.equal(manifest.exit_reserve_sats, m.exitReserveSats);
    assert.ok(manifest.exit_reserve_sats > 0);
    const long = keys[makerSide === "long" ? "maker" : "taker"].pubHex;
    assert.equal(longLockOf(manifest).longPubHex, long);

    // the lock is in the contract's script: each leaf of the long waits for the end of the term
    const leaves = disputeLeavesFromTapTree({ tapTreeHex: m.contractTapTreeHex, pkScriptHex: m.contractPkScriptHex, oracleQuorum: m.oracleQuorum, serverPubHex: server.pubHex });
    assert.ok(leaves.length > 0);
    assert.equal(hex.encode(VtxoScript.decode(hex.decode(m.contractTapTreeHex)).pkScript), m.contractPkScriptHex);

    // both can go to the oracles or use the refund alone: each holds both signatures
    for (const r of [m, pos]) {
      assert.ok(manifestSigValid(manifest, r.disputeManifest.user_manifest_sig_hex, keys.taker.pubHex));
      assert.ok(manifestSigValid(manifest, r.disputeManifest.lp_manifest_sig_hex, keys.maker.pubHex));
      for (const [pubHex, sigHex] of [[keys.taker.pubHex, r.exitSuite.refund.user_sig], [keys.maker.pubHex, r.exitSuite.refund.lp_sig]]) {
        assert.ok(refundSigValid({ txHex: r.exitSuite.refund.tx_hex, contractPkScriptHex: r.contractPkScriptHex, totalSats: r.totalCollateralSats, exitScriptHex: r.exitScriptHex, pubHex, sigHex }));
      }
    }

    // both watchtowers are named, the taker's as the paid one
    const bounty = m.exitSuite.bounty;
    assert.equal(bounty.primary_pubkey, watchtowers.taker);
    assert.equal(bounty.backup_pubkeys[0], watchtowers.maker);
    assert.equal(manifest.watchtower_bounty_script_hex, bountyScriptOf(bounty).pkScriptHex);
    assert.ok(manifest.watchtower_start_at > 0);
    assert.ok(registered.some((r) => r[0] === "maker" && r[1] === id && r[2] === watchtowers.maker));

    // each app knows its own side of the lock
    const end = manifest.ends_at;
    const want = { taker: takerSide === "long" ? end : 0, maker: makerSide === "long" ? end : 0 };
    for (const [name, r] of [["taker", pos], ["maker", m]]) {
      assert.equal(ownLockedUntil(r), want[name], name);
      assert.equal(ownLockedUntil(r, end), 0);
      assert.equal(ownExitDelaySecs(r), want[name] ? manifest.long_exit_delay_secs : EXIT_DELAY, name);
      const policy = evaluatePositionExitPolicy({ pos: r, arkOnline: true, lpState: "offline", csvReady: false });
      assert.equal(policy.canCoopCloseOnArk, !want[name], name);
      const onchain = l1CloseTimes({ ...r, onchain: true }, { stage: "ready", ready: true, remainingSecs: 0, blockTime: 1, tipMedianTime: end - 60 }, end - 60);
      assert.equal(onchain.stage === "locked", Boolean(want[name]), name);
    }
  }
});

test("the long cannot close through the other app, the short can, and that releases both watchtowers", async () => {
  for (const makerSide of ["long", "short"]) {
    fresh();
    const { id } = await open({ side: makerSide, fundingRateBpsPerDay: makerSide === "long" ? -2 : 2 });
    const long = makerSide === "long" ? "maker" : "taker";
    await assert.rejects(as(long, (w) => w.closePosition(id)), /locked until/);
    await assert.rejects(as(long, (w) => w.callLp({ pubkey: nostr[other(long)].pubHex }, "close/propose", { positionId: id })), /locked until/);
    await assert.rejects(as(long, (w) => w.forceDisputeExit(id)), /locked until/);
    const closed = await as(other(long), (w) => w.closePosition(id));
    assert.equal(closed.status, "closed");
    assert.equal(records("maker")[id].status, "closed");
    // only the taker's key can release a watchtower, so its app does that for both
    assert.equal(await as("taker", (w) => w.releaseClosedCoins()), 1);
    assert.deepEqual(wrapped.map(([from, to]) => [from, to]), [["taker", watchtowers.taker], ["taker", watchtowers.maker]]);
    assert.ok(wrapped.every(([, , m]) => m.type === "release_coin" && m.vtxo_outpoint === `${closed.vtxoTxid}:0`));
    assert.equal(await as("maker", (w) => w.releaseClosedCoins()), 0);
  }
});

test("a term of 9 months lasts: all its renewals, with the lock until its last day", async () => {
  const clock = Date.now;
  try {
    for (const makerSide of ["long", "short"]) {
      fresh();
      const { id, m } = await open({ side: makerSide, fundingRateBpsPerDay: makerSide === "long" ? -2 : 2, termSecs: 274 * DAY });
      const { ends_at: end, long_exit_delay_secs: firstLock } = m.disputeManifest;
      const long = makerSide === "long" ? "maker" : "taker";
      assert.ok(firstLock >= 274 * DAY);
      let coin = m.vtxoTxid;
      const step = makerSide === "long" ? 25 : 120; // once in the rhythm of mainnet, once quicker
      for (let day = 25; day < 274; day += step) {
        Date.now = () => clock() + day * DAY * 1000;
        ark.coins.get(`${coin}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
        await as("taker", (w) => w.renewPosition(id));
        await new Promise((r) => setTimeout(r, 100));
        const [a, b] = [records("taker")[id], records("maker")[id]];
        assert.notEqual(a.vtxoTxid, coin, `day ${day}`);
        assert.deepEqual([b.vtxoTxid, b.disputeManifest], [a.vtxoTxid, a.disputeManifest]);
        coin = a.vtxoTxid;
        assert.equal(a.disputeManifest.ends_at, end);
        const [lock, left] = [a.disputeManifest.long_exit_delay_secs, end - Date.now() / 1000];
        assert.ok(lock >= left - 1 && lock < left + 1_024, `day ${day}: locked for the rest of the term`);
        const extra = refundDelaySecs(a.exitSuite.refund.tx_hex) - lock;
        assert.ok(extra >= 60 * DAY - 512, `day ${day}: the refund comes later`);
        await assert.rejects(as(long, (w) => w.closePosition(id)), /locked until/);
      }
      Date.now = () => (end + 60) * 1000;
      ark.coins.get(`${coin}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
      assert.equal((await as(long, (w) => w.closePosition(id))).status, "closed");
      Date.now = clock;
    }
  } finally {
    Date.now = clock;
  }
});

test("a renewal keeps the lock and both watchtowers", async () => {
  for (const makerSide of ["long", "short"]) {
    fresh();
    const { id, m } = await open({ side: makerSide, fundingRateBpsPerDay: makerSide === "long" ? -2 : 2 });
    ark.coins.get(`${m.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
    await as("taker", (w) => w.renewPosition(id));
    await new Promise((r) => setTimeout(r, 100));
    const [a, b] = [records("taker")[id], records("maker")[id]];
    assert.notEqual(a.vtxoTxid, m.vtxoTxid);
    assert.equal(b.vtxoTxid, a.vtxoTxid);
    assert.deepEqual(b.disputeManifest, a.disputeManifest);
    assert.equal(a.disputeManifest.ends_at, m.disputeManifest.ends_at);
    assert.equal(a.exitSuite.bounty.backup_pubkeys[0], watchtowers.maker);
    assert.equal(a.disputeManifest.watchtower_bounty_script_hex, bountyScriptOf(a.exitSuite.bounty).pkScriptHex);
  }
});

test("an order with a lock is in the order book of every build, and the app picks no other", async () => {
  fresh();
  await post();
  const o = offer();
  assert.equal(o.longLock, true);
  assert.equal(o.termSecs, TERM);
  const book = new LocalOrderBook();
  assert.ok(book.ingest(published[0]));
  assert.equal(book.getOffers().length, 1);
  const approved = o.oracleQuorum.oracles.map((x) => ({ pubkey: x.pubkey }));
  assert.equal(pickAutoOffer(book.getOffers(), approved).orderId, o.orderId);
  assert.equal(pickAutoOffer([{ ...o, longLock: undefined }], approved), null, "without the lock it is not used");
});

test("an order for more than the largest coin combines the coins first, and can be taken at once", async () => {
  for (const longLock of [true, false]) {
    const over = { longLock, termSecs: longLock ? TERM : DAY };
    fresh();
    const whole = [...ark.coins.values()].find((c) => c.owner === "maker");
    const need = Math.ceil((50 / SPOT) * 1e8);
    const parts = [need - 4, 5_000, 4_000];
    ark.coins.delete(`${whole.txid}:0`);
    for (const value of parts) {
      const id = (++txid).toString(16).padStart(64, "0");
      ark.coins.set(`${id}:0`, { ...whole, txid: id, value });
    }
    const w = wallets.maker.wallet;
    const sends = [];
    w.getAddress = async () => "tark1maker";
    w.send = async ({ recipients, selectedVtxos }) => {
      sends.push(recipients[0]);
      for (const c of selectedVtxos) c.isSpent = true;
      const id = (++txid).toString(16).padStart(64, "0");
      ark.coins.set(`${id}:0`, { ...whole, txid: id, value: recipients[0].amount });
    };
    try {
      const steps = [];
      await post({ ...over, onStatus: (text) => steps.push(text) });
      assert.deepEqual(steps, ["Combining your coins into one for this order…"]);
      assert.equal(sends.length, 1);
      assert.ok(sends[0].amount >= need);
      assert.equal((await take()).status, "open");

      // coins that cannot be combined, here as one would expire within the term: say so, post nothing
      fresh();
      published.length = 0;
      const only = [...ark.coins.values()].find((c) => c.owner === "maker");
      only.value = need - 4;
      ark.coins.set(`${"e".repeat(64)}:0`, { ...only, txid: "e".repeat(64), value: 5_000, expiresAt: new Date(Date.now() + DAY * 500) });
      const none = [];
      await assert.rejects(post({ ...over, onStatus: (text) => none.push(text) }), /split over small coins/);
      assert.deepEqual([published.length, none.length], [0, 0]);

      // a swept coin fills no order, however large
      fresh();
      published.length = 0;
      [...ark.coins.values()].find((c) => c.owner === "maker").isSwept = true;
      await assert.rejects(post({ ...over, longLock: false, termSecs: DAY }), /Need a spendable Arkade VTXO/);
      assert.equal(published.length, 0);
    } finally {
      delete w.send;
      delete w.getAddress;
    }
  }
});

const shownOrders = () => published.filter((e) => e.kind === 38384).map((e) => ({ ...JSON.parse(e.content), at: e.created_at, until: Number(e.tags.find((t) => t[0] === "expiration")[1]) }));
const nowSecs = () => Math.floor(Date.now() / 1000);
/** The app after a reload: only what it kept in the browser is left (a map, as timers from before still run here). */
const reload = (opts) => {
  Object.assign(wallets.maker, { activeP2pOrder: null, _p2pQuotes: undefined, _p2pPendingOpens: new Map(), _lastOrderSpot: null });
  return as("maker", (w) => w.resumeP2pOrder(opts));
};

test("whoever takes an order gets the BTC price of that moment, not that of when it was posted", async () => {
  for (const [side, now] of [["short", 99_000], ["long", 80_000]]) {
    fresh();
    await post({ side, fundingRateBpsPerDay: side === "long" ? -2 : 2 });
    spot = now; // an app that skips the price check would like the old price
    const pos = await take();
    const m = records("maker")[pos.positionId];
    assert.deepEqual([pos.openSpotPrice, m.openSpotPrice], [now, now]);
    near(m.lpCollateralSats - m.exitReserveSats, (50 / now) * 1e8);
  }
  fresh();
  await post();
  spot = 0;
  await assert.rejects(as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, "quote", { side: "short", longLock: true, maxManifestVersion: 9 })), /no recent BTC price/);
  // the app's own price, which it follows all the time, comes first
  wallets.maker.setOwnSpot((cur) => (cur === "USD" ? 91_000 : 0));
  const q = await as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, "quote", { side: "short", longLock: true, maxManifestVersion: 9 }));
  assert.equal(q.spotPrice, 91_000);
  wallets.maker.setOwnSpot(null);
});

test("an order of days is shown and sent again as an LP does: for 5 minutes, every 2 minutes, with the price of now", async () => {
  fresh();
  const { order } = await post({ expirySecs: 7 * DAY });
  assert.ok(order.expiresAt - nowSecs() > 7 * DAY - 5);
  const keep = () => as("maker", (w) => w.keepP2pOrder());
  assert.ok(shownOrders()[0].until - nowSecs() <= 5 * 60);
  await keep();
  assert.equal(published.length, 1, "not yet");
  spot = 95_000;
  order.checkedAt -= 2 * 60;
  await keep();
  const [first, second] = shownOrders();
  assert.equal(second.spotPrice, 95_000);
  assert.ok(second.at > first.at, "relays keep the newest");
  assert.deepEqual([second.exactNotional, second.termSecs, second.longLock, second.spreadBps], [first.exactNotional, first.termSecs, first.longLock, first.spreadBps]);
  // the last one is not shown longer than the order is open
  order.expiresAt = nowSecs() + 120;
  order.checkedAt = 0;
  await keep();
  assert.ok(shownOrders()[2].until <= order.expiresAt + 2);
  order.expiresAt = nowSecs() - 1;
  order.checkedAt = 0;
  await keep();
  assert.equal(published.length, 3);
  assert.equal(await as("maker", (w) => w.liveP2pOrder()), null);
  assert.equal(await reload(), null);
});

test("an order that cannot be taken leaves the order book until it can", async () => {
  fresh();
  const { order } = await post({ expirySecs: DAY });
  const coin = [...ark.coins.values()].find((c) => c.owner === "maker");
  const keep = async () => {
    order.checkedAt = 0;
    wallets.maker._lastOrderSpot = null;
    await as("maker", (w) => w.keepP2pOrder());
    return [order.paused?.text.replace(/[\d,]+/, "N") || null, published.length, shownOrders().at(-1).availableLiquiditySats];
  };
  coin.isSpent = true; // used for something else
  assert.deepEqual(await keep(), ["your Spending has no coin of N sats that lasts long enough for it now", 2, 0]);
  assert.equal(order.paused.coins, true);
  await keep();
  assert.equal(published.length, 2, "said once");
  coin.isSpent = false;
  assert.deepEqual(await keep(), [null, 3, 200_000]);
  spot = 0;
  assert.deepEqual(await keep(), ["this app has no recent BTC price", 4, 0]);
  spot = SPOT;
  assert.equal((await keep())[0], null);
  // a coin that is too short-lived is renewed first
  coin.expiresAt = new Date(Date.now() + 2 * DAY * 1000);
  assert.equal((await keep())[0], "your Spending has no coin of N sats that lasts long enough for it now");
  wallets.maker.refreshCoins = async () => void (coin.expiresAt = new Date(Date.now() + 6 * DAY * 1000));
  try {
    await as("maker", (w) => w.readyP2pOrder());
  } finally {
    wallets.maker.refreshCoins = async () => null;
  }
  assert.equal(order.paused, null);
  assert.equal((await take()).status, "open");
});

test("after a reload the app goes on with its order, once", async () => {
  fresh();
  await post({ expirySecs: 7 * DAY });
  const filled = [];
  const order = await reload({ onOrderFilled: (p) => filled.push(p.positionId) });
  assert.ok(order.expiresAt - nowSecs() > 7 * DAY - 5);
  assert.equal(published.length, 2, "shown again at once");
  const pos = await take();
  assert.deepEqual(filled, [pos.positionId]);
  assert.equal(await reload(), null, "it was filled");
  // cancelled: gone, with a newer event than the order
  fresh();
  await post({ expirySecs: 7 * DAY });
  await as("maker", (w) => w.cancelP2pOrder());
  const [shown, gone] = shownOrders();
  assert.ok(gone.at > shown.at && gone.availableLiquiditySats === 0);
  assert.ok(verifyOfferEvent(published[1]), "apps accept it");
  assert.equal(await reload(), null);
  // not of another account
  fresh();
  await post({ expirySecs: 7 * DAY });
  const own = wallets.maker.nostrKey;
  wallets.maker.nostrKey = W.keyFromHex(randomEvenKey().privHex);
  assert.equal(await reload(), null);
  wallets.maker.nostrKey = own;
  assert.ok(await reload());
});

test("two open copies of the app fill an order once, also when one of them stops halfway", async () => {
  fresh();
  await post({ expirySecs: DAY });
  const copy = Object.assign(Object.create(Object.getPrototypeOf(wallets.maker)), wallets.maker, { activeP2pOrder: null });
  const live = () => who.run("maker", () => Boolean(copy.liveP2pOrder()));
  const resume = () => who.run("maker", () => copy.resumeP2pOrder());
  assert.ok(await resume());
  const send = W.BrowserP2pFiatWallet.prototype._sendP2pOpen;
  let during = null;
  wallets.maker._sendP2pOpen = async function (...args) {
    during = live();
    return send.apply(this, args);
  };
  try {
    await take();
    assert.equal(during, false, "the other one is filling it");
    assert.equal(live(), false);
    assert.equal(copy.activeP2pOrder, null);

    // the app is closed while Arkade works on it: nobody knows yet whether it was filled
    fresh();
    await post({ expirySecs: DAY });
    wallets.maker._sendP2pOpen = async () => {
      throw new Error("connection lost");
    };
    await assert.rejects(take(), /connection lost/);
    assert.equal(await reload(), null);
    const [id] = Object.keys(records("maker"));
    const set = (change) => stores.maker.set(LS_POSITIONS, JSON.stringify({ [id]: { ...records("maker")[id], ...change } }));
    set({ openRefused: true });
    assert.ok(await reload(), "Arkade refused it: the order is still open");
    set({ openRefused: undefined, status: "open" });
    assert.equal(await reload(), null, "it was filled after all");

    // Arkade has the open but it is not finished: the order is used up, and holds up nothing else
    fresh();
    await post({ expirySecs: 7 * DAY });
    await assert.rejects(take(), /connection lost/);
    assert.equal(await as("maker", (w) => w.liveP2pOrder()), null);
    assert.ok(await as("maker", (w) => w.fillingP2pOrder()), "the user sees that it is being taken");
    const [stuck] = Object.keys(records("maker"));
    stores.maker.set(LS_POSITIONS, JSON.stringify({ [stuck]: { ...records("maker")[stuck], awaitingFinalize: true } }));
    assert.equal(await as("maker", (w) => w.liveP2pOrder()), null);
    assert.equal(wallets.maker.activeP2pOrder, null);
    assert.equal(await reload(), null);

    // a browser that keeps nothing: the app itself still knows that it was being filled
    fresh();
    const { order } = await post({ expirySecs: DAY });
    order.kept = false;
    await assert.rejects(take(), /connection lost/);
    assert.equal(await as("maker", (w) => w.liveP2pOrder()), null);
  } finally {
    delete wallets.maker._sendP2pOpen;
  }
});

test("two copies that get a signed open at the same moment send one", async () => {
  // as in a browser: a lock that all copies of the app share, granted a moment later
  const held = new Set();
  const own = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const request = async (name, { ifAvailable }, fn) => {
    assert.equal(ifAvailable, true);
    await new Promise((r) => setTimeout(r, 1));
    if (held.has(name)) return fn(null);
    held.add(name);
    try {
      return await fn({ name });
    } finally {
      held.delete(name);
    }
  };
  Object.defineProperty(globalThis, "navigator", { value: { locks: { request } }, configurable: true });
  const real = ark.submitTx;
  let sent = 0;
  let second;
  try {
    fresh();
    await post({ expirySecs: DAY });
    const copy = Object.assign(Object.create(Object.getPrototypeOf(wallets.maker)), wallets.maker, { activeP2pOrder: null, _coins: createCoinReservations() });
    await who.run("maker", () => copy.resumeP2pOrder());
    // neither sees what the other one notes, as another tab may see it later
    copy._orderState = wallets.maker._orderState = () => "free";
    forge = (m, p) => {
      if (m === "open/finalize") {
        copy._p2pPendingOpens.set(p.positionId, { ...wallets.maker._p2pPendingOpens.get(p.positionId), ord: copy.activeP2pOrder });
        second = who.run("maker", () => copy._handleP2pMakerRpc(m, p, nostr.taker.pubHex)).then(() => null, (e) => e);
      }
      return p;
    };
    ark.submitTx = async function (...args) {
      sent += 1;
      await new Promise((r) => setTimeout(r, 20));
      return real.apply(this, args);
    };
    const first = await take().then(() => null, (e) => e);
    const refused = [first, await second].filter(Boolean);
    assert.deepEqual(refused.map((e) => e.message), ["This order is being filled right now"]);
    assert.equal(sent, 1);
    assert.equal(held.size, 0);
  } finally {
    ark.submitTx = real;
    delete wallets.maker._orderState;
    if (own) Object.defineProperty(globalThis, "navigator", own);
    else delete globalThis.navigator;
  }
});

/** A coin for `name`: the simulated Arkade gives no change. */
function coin(name, sats = 200_000) {
  const id = (++txid).toString(16).padStart(64, "0");
  ark.coins.set(`${id}:0`, { txid: id, vout: 0, value: sats, owner: name, isSpent: false, script: hex.encode(wallets[name].userArkScript.pkScript), expiresAt: new Date(Date.now() + 5 * DAY * 1000) });
}
const until = async (ok) => {
  for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok());
};

test("an order is taken in parts, until less than the smallest part is left", async () => {
  for (const side of ["long", "short"]) {
    fresh();
    const filled = [];
    const both = { side, notional: 50, minNotional: 10, expirySecs: DAY, fundingRateBpsPerDay: side === "long" ? -2 : 2, onOrderFilled: (p, left) => filled.push([p.notional, left]) };
    await post(both);
    const range = () => ((o) => [o.minNotional, o.maxNotional, undefined])(shownOrders().at(-1).lockedOrders[0]);
    assert.deepEqual(range(), [10, 50, undefined]);
    await assert.rejects(take({}, 60), /Only 50 USD of this order is left/);
    await assert.rejects(take({}, 9), /can be taken from 10 to 50 USD/);
    nothingHappened();
    for (const name of ["taker", "maker"]) coin(name);
    const first = await take({}, 20);
    assert.deepEqual([first.notional, records("maker")[first.positionId].notional], [20, 20]);
    await until(() => published.length === 2);
    assert.deepEqual(range(), [10, 30, undefined], "the rest is offered at once");

    // the rest also after a reload, and only that
    assert.equal(await as("maker", (w) => w.leftOfOrder(w.activeP2pOrder).left), 30);
    assert.ok(await reload({ onOrderFilled: both.onOrderFilled }));
    await assert.rejects(take({}, 31), /Only 30 USD/);
    const second = await take({}, 25);
    assert.notEqual(second.positionId, first.positionId);
    assert.deepEqual(filled, [[20, 30], [25, 5]]);
    assert.equal(shownOrders().at(-1).availableLiquiditySats, 0, "5 is less than the smallest part");
    assert.equal(wallets.maker.activeP2pOrder, null);
    assert.equal(await reload(), null);
    assert.deepEqual([...stores.maker.keys()].filter((k) => k.startsWith("p2pfiat_my_p2p_order")), []);
  }
});

test("a part whose outcome is not known is not offered again, the rest is", async () => {
  fresh();
  await post({ notional: 50, minNotional: 10, expirySecs: DAY });
  const send = W.BrowserP2pFiatWallet.prototype._sendP2pOpen;
  wallets.maker._sendP2pOpen = async () => {
    throw new Error("connection lost");
  };
  try {
    await assert.rejects(take({}, 30), /connection lost/);
  } finally {
    wallets.maker._sendP2pOpen = send;
    delete wallets.maker._sendP2pOpen;
  }
  const left = () => as("maker", (w) => w.leftOfOrder(w.activeP2pOrder));
  assert.deepEqual(await left(), { left: 20, busy: true });
  await assert.rejects(take({}, 21), /Only 20 USD/);
  assert.equal((await take({}, 10)).status, "open");
  assert.deepEqual(await left(), { left: 10, busy: true });
  // Arkade never got it
  const [lost] = Object.values(records("maker")).filter((p) => p.status === "pending");
  stores.maker.set(LS_POSITIONS, JSON.stringify({ ...records("maker"), [lost.positionId]: { ...lost, openRefused: true } }));
  assert.deepEqual(await left(), { left: 40, busy: false });
});

test("Arkade has the open but its answer is lost: that part is never offered again", async () => {
  fresh();
  for (const name of ["taker", "maker"]) coin(name);
  await post({ notional: 50, minNotional: 10, expirySecs: DAY });
  ark.fault = { submitReply: true };
  assert.equal((await take({}, 30)).status, "open", "the taker's app finds it on Arkade");
  ark.fault = {};
  const [lost] = Object.values(records("maker"));
  assert.deepEqual([lost.status, lost.openRefused], ["open", undefined], "and so does the maker's");
  assert.deepEqual(await as("maker", (w) => w.leftOfOrder(w.activeP2pOrder)), { left: 20, busy: false });
  await assert.rejects(take({}, 30), /Only 20 USD/);
});

test("an order with a part that is not certain is hidden, not closed", async () => {
  fresh();
  for (const name of ["taker", "maker"]) coin(name);
  const told = [];
  await post({ notional: 50, minNotional: 10, expirySecs: DAY, onOrderFilled: (p, left) => told.push([left, Boolean(wallets.maker.fillingP2pOrder())]) });
  ark.fault = { submit: "INTERNAL_ERROR" };
  await assert.rejects(take({}, 30));
  ark.fault = {};
  assert.equal((await take({}, 15)).status, "open");
  assert.deepEqual(told, [[5, true]]);
  assert.equal(shownOrders().at(-1).availableLiquiditySats, 0, "5 is too little");
  assert.equal(await as("maker", (w) => w.liveP2pOrder()), null);
  // Arkade never had it: the order goes on with what is left
  const map = records("maker");
  const [lost] = Object.values(map).filter((p) => p.status === "pending");
  delete map[lost.positionId];
  stores.maker.set(LS_POSITIONS, JSON.stringify(map));
  const fillsKey = [...stores.maker.keys()].find((k) => k.startsWith("p2pfiat_my_p2p_order_fills"));
  const kept = JSON.parse(stores.maker.get(fillsKey));
  stores.maker.set(fillsKey, JSON.stringify({ ...kept, fills: kept.fills.map((f) => ({ ...f, at: f.at - 700 })) }));
  coin("maker");
  await as("maker", (w) => w.keepP2pOrder());
  assert.deepEqual([shownOrders().at(-1).lockedOrders[0].minNotional, shownOrders().at(-1).lockedOrders[0].maxNotional], [10, 35]);
});

test("the end of an old fill leaves a new order in the order book", async () => {
  for (const pair of ["BTC-USD", "BTC-EUR"]) {
    fresh();
    await post({ expirySecs: DAY });
    await as("maker", async (w) => {
      const old = w.activeP2pOrder;
      const key = [...stores.maker.keys()].find((k) => k.startsWith("p2pfiat_my_p2p_order"));
      stores.maker.set(key, JSON.stringify({ ...old, id: "next", pair, owner: w.nostrKey.pubHex })); // from another tab
      const before = shownOrders().length;
      assert.equal(w._orderState(old), "gone");
      await w._orderAfterFill(old, "gone");
      // the relays keep one order per pair
      assert.equal(shownOrders().length - before, pair === old.pair ? 0 : 1);
      assert.ok(stores.maker.get(key), "the new one is still kept");
    });
  }
});

test("a quote of before someone else took a part is refused before anyone signs", async () => {
  fresh();
  for (const name of ["taker", "maker"]) coin(name);
  await post({ notional: 50, minNotional: 10, expirySecs: DAY });
  const call = (m, p) => as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, m, { maxManifestVersion: 9, longLock: true, ...p }));
  const early = await call("quote", { notional: 30 });
  let first;
  let seen;
  tamper = (m, r) => (m === "open/propose" && !first ? ((first = r), r) : r);
  await take({}, 30);
  const reserved = wallets.maker._coins.size();
  forge = (m, p) => ((seen = m === "open/propose" ? { ...p, quoteId: early.quoteId } : p), seen);
  await assert.rejects(take({}, 15), /Only 20 USD/);
  assert.equal(wallets.maker._coins.size(), reserved);
});

test("the maker's coin is away for a moment: the taker's app asks again", async () => {
  fresh();
  await post({ notional: 50, minNotional: 10, expirySecs: DAY });
  wallets.maker.ownVtxos = async () => [];
  let asked = 0;
  tamper = (m, r) => ((asked += m === "quote" ? 1 : 0), r);
  setTimeout(() => {
    delete wallets.maker.ownVtxos; // renewed, or the change of the last part is there
  }, 1_000);
  assert.equal((await take({}, 10)).status, "open");
  assert.equal(asked, 2);
});

test("an order that is filled leaves the order book, also when the screen looks at it first", async () => {
  fresh();
  await post({ expirySecs: DAY });
  wallets.maker.onMyOrderChanged = () => wallets.maker.liveP2pOrder(); // as the banner does
  try {
    await take();
  } finally {
    delete wallets.maker.onMyOrderChanged;
  }
  assert.equal(shownOrders().at(-1).availableLiquiditySats, 0);
});

test("a fill that ends after the user posted another order leaves the list of that order alone", async () => {
  fresh();
  await post({ notional: 50, minNotional: 10, expirySecs: DAY });
  await as("maker", (w) => {
    const old = w.activeP2pOrder;
    const next = { ...old, id: "next" };
    localStorage.setItem([...stores.maker.keys()].find((k) => k.startsWith("p2pfiat_my_p2p_order")), JSON.stringify({ ...next, owner: w.nostrKey.pubHex }));
    w._noteFill(next, { positionId: "n", at: 1, notional: 30, done: true });
    w._noteFill(old, { positionId: "o", at: 1, notional: 10, done: true });
    assert.equal(w.leftOfOrder({ ...next, fills: [] }).left, 20);
  });
});

test("two users with a proposal for the same part: only the first one gets it", async () => {
  fresh();
  for (const name of ["taker", "maker"]) coin(name);
  await post({ notional: 50, minNotional: 10, expirySecs: DAY });
  const quote = (notional) => as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, "quote", { notional, longLock: true, maxManifestVersion: 9 }));
  await assert.rejects(quote(50.01), /Only 50 USD/);
  assert.equal((await quote(50)).notional, 50);
  let first;
  tamper = async (m, r) => {
    if (m === "open/propose" && !first) {
      first = true;
      first = await take({}, 30); // the other one is quicker
    }
    return r;
  };
  await assert.rejects(take({}, 30), /Only 20 USD of this order is left/);
  assert.deepEqual(Object.values(records("maker")).map((p) => [p.positionId, p.notional]), [[first.positionId, 30]]);
  await assert.rejects(quote(20.01), /Only 20 USD/);
  assert.equal((await quote(20)).notional, 20);
});

test("who comes second waits for his turn", async () => {
  fresh();
  await post({ notional: 50, minNotional: 10, expirySecs: DAY });
  wallets.maker._p2pOpening = true;
  setTimeout(() => (wallets.maker._p2pOpening = false), 500);
  const status = [];
  const o = offer();
  const target = { pubkey: o.pubkey, preferNip17: true, offer: o, termSecs: o.termSecs, longLock: true };
  const pos = await as("taker", (w) => w.openPosition(10, target, o.lpName, "USD", o.takerSide, { openMode: "fast", onStatus: (t) => status.push(t) }));
  assert.equal(pos.status, "open");
  assert.ok(status.some((t) => /being filled right now/.test(t)));
  assert.deepEqual([openTries(new Error("This order is being filled right now")), openTries(new Error("timeout"))], [8, 3]);
});

test("while someone takes the order nobody else gets a price or holds a coin", async () => {
  fresh();
  await post();
  const ask = () => as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, "quote", { side: "short", longLock: true, maxManifestVersion: 9 }));
  const early = await ask();
  wallets.maker._p2pOpening = true;
  await assert.rejects(ask(), /being filled right now/);
  await assert.rejects(as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, "open/propose", { quoteId: early.quoteId, maxManifestVersion: 9 })), /being filled right now/);
  assert.equal(wallets.maker._coins.size(), 0);
  // it started while the price was being looked up
  wallets.maker._p2pOpening = false;
  wallets.maker.setOwnSpot(() => ((wallets.maker._p2pOpening = true), SPOT));
  await assert.rejects(ask(), /being filled right now/);
  wallets.maker.setOwnSpot(null);
  wallets.maker._p2pOpening = false;
  assert.equal((await take()).status, "open");
});

test("each quote checks again that the lock can be made at the price of now", async () => {
  fresh();
  await post();
  const ask = () => as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, "quote", { side: "short", longLock: true, maxManifestVersion: 9 }));
  spot = SPOT * 1_000; // the same dollars are too few sats for a watchtower
  wallets.maker._lastOrderSpot = null;
  await assert.rejects(ask(), /cannot fill this order now: This amount is too small/);
  spot = SPOT;
  wallets.maker._lastOrderSpot = null;
  stores.maker.set("p2pfiat_watchtower_pubkey", "");
  await assert.rejects(ask(), /cannot fill this order now: .*needs a watchtower/);
  stores.maker.set("p2pfiat_watchtower_pubkey", watchtowers.maker);
  assert.ok((await ask()).quoteId);
});

test("an order belongs to its Arkade server, and goes with the positions of a wallet", async () => {
  fresh();
  await post({ expirySecs: 7 * DAY });
  const url = () => as("maker", () => W.getArkUrl());
  const before = await url();
  const server = (arkUrl) => as("maker", () => W.setArkServerConfig({ ...W.getArkServerConfig(), arkUrl }));
  await server("https://ark.example.test");
  assert.notEqual(await url(), before, "the setting works");
  assert.equal(await reload(), null, "not on another server");
  await server(before);
  assert.ok(await reload(), "still there on its own");

  const mine = () => [...stores.maker.keys()].filter((k) => k.startsWith("p2pfiat_my_p2p_order"));
  for (const wipe of [W.createFreshNostrWallet, () => W.restoreFromBackupKey(nostr.maker.privHex), clearAllWalletAuth]) {
    fresh();
    await post({ expirySecs: 7 * DAY });
    stores.maker.set("p2pfiat_my_p2p_order__ark_example_test", "{}");
    assert.equal(mine().length, 2);
    await who.run("maker", wipe);
    assert.deepEqual(mine(), []);
    assert.equal(await reload(), null);
  }
});

test("an order needs a term of whole weeks or months, a watchtower, an amount that pays it, and a coin that lasts", async () => {
  fresh();
  for (const days of [1, 6, 28, 35, 90, 304, 365]) await assert.rejects(post({ termSecs: days * DAY }), /1 to 3 whole weeks or 1 to 9 whole months/);
  await assert.rejects(post({ notional: 1 }), /too small/);
  stores.maker.set("p2pfiat_watchtower_pubkey", "");
  await assert.rejects(post(), /needs a watchtower/);
  fresh({ life: { taker: 6 * DAY, maker: 2 * DAY } });
  await assert.rejects(post(), /expire on Arkade too soon/);
  fresh({ sats: 20_000 });
  await assert.rejects(post(), /Need a spendable Arkade VTXO/);
  assert.equal(published.length, 0);
  assert.deepEqual(LOCKED_TERM_DAYS, [7, 14, 21, 30, 61, 91, 122, 152, 183, 213, 243, 274]);
  assert.ok(2 * LOCKED_TERM_DAYS.length <= MAX_ORDERS_PER_EVENT, "an LP offers both sides of every term in one event: with more terms it has to split them");
  assert.deepEqual([7, 30, 61, 274, 28].map((d) => lockedTermText(d * DAY)), ["1 week", "1 month", "2 months", "9 months", ""]);
  for (const days of LOCKED_TERM_DAYS) {
    fresh();
    const { m } = await open({ termSecs: days * DAY });
    assert.equal(m.disputeManifest.ends_at - m.disputeManifest.opened_at, days * DAY);
  }
});

test("an app that does not know the lock is told to refresh, and nobody gets a lock unasked", async () => {
  fresh();
  await post();
  await assert.rejects(take({ longLock: false }), /refresh the app/);
  forge = (m, p) => (m === "quote" ? { ...p, maxManifestVersion: 8 } : p);
  await assert.rejects(take(), /refresh the app/);
  forge = (_m, p) => p;
  nothingHappened();
  // the maker's app hides the lock from the quote, or adds one
  tamper = (m, r) => (m === "quote" ? { ...r, longLock: undefined } : r);
  await assert.rejects(take(), /does not lock the long side/);
  fresh();
  await post({ longLock: false, termSecs: DAY });
  await assert.rejects(take({ longLock: true }), /does not lock the long side/);
  tamper = (m, r) => (m === "quote" ? { ...r, longLock: true } : r);
  await assert.rejects(take(), /locks the long side/);
  nothingHappened();
});

test("a taker without a watchtower, or with a coin that expires soon, gets no locked contract", async () => {
  fresh();
  await post();
  stores.taker.set("p2pfiat_watchtower_pubkey", "");
  await assert.rejects(take(), /needs a watchtower/);
  nothingHappened();
  assert.equal(wallets.maker._coins.size(), 0); // the maker's coin is free again

  fresh({ life: { taker: 2 * DAY, maker: 5 * DAY } });
  await post();
  await assert.rejects(take(), /expire on Arkade too soon/);
  // the maker's app looks itself
  const good = [...ark.coins.values()].find((c) => c.owner === "maker");
  const quote = { termSecs: TERM, longLock: true };
  const input = { value: good.value };
  assert.doesNotThrow(() => checkTakerCoin(good, input, quote));
  for (const [coin, why] of [
    [null, /does not know your coin/],
    [{ ...good, isSpent: true }, /cannot be spent/],
    [{ ...good, value: 1 }, /another amount/],
    [{ ...good, expiresAt: null }, /does not say when/],
    [{ ...good, expiresAt: new Date(Date.now() + 2 * DAY * 1000) }, /expires on Arkade too soon/],
  ]) assert.throws(() => checkTakerCoin(coin, input, quote), why);
  nothingHappened();
});

test("the taker signs nothing when the maker's app changes the contract", async () => {
  /** The maker's manifest with other fields, signed again by the maker. */
  const resigned = (r, change) => {
    const { lp_manifest_sig_hex, ...m } = { ...r.disputeManifest, ...change };
    return { ...r, disputeManifest: { ...m, lp_manifest_sig_hex: hex.encode(schnorrSign(keys.maker, computeDisputeManifestHash(m))) } };
  };
  const stranger = randomEvenKey().pubHex;
  const otherBounty = (r) => bountyScriptOf({ ...r.exitSuite.bounty, backup_pubkeys: [stranger] }).pkScriptHex;
  const cases = {
    "a longer lock": (r) => resigned(r, { long_exit_delay_secs: r.disputeManifest.long_exit_delay_secs + 512 * 5_000 }),
    "a shorter lock": (r) => resigned(r, { long_exit_delay_secs: r.disputeManifest.long_exit_delay_secs - 5_120 }),
    "a later end": (r) => resigned(r, { ends_at: r.disputeManifest.ends_at + DAY }),
    "an older version": (r) => resigned(r, { manifest_version: 7 }),
    "no pay for the watchtower": (r) => resigned(r, { watchtower_bounty_sats: 0, watchtower_bounty_script_hex: "", watchtower_fee_script_hex: "", watchtower_start_at: 0 }),
    "a bounty for a watchtower it did not name": (r) => resigned(r, { watchtower_bounty_script_hex: otherBounty(r) }),
    "a watchtower that starts late": (r) => resigned(r, { watchtower_start_at: r.disputeManifest.watchtower_start_at + DAY }),
    "another reserve": (r) => resigned(r, { exit_reserve_sats: 0 }),
    "another rate": (r) => resigned(r, { funding_rate_bps_per_day: -9 }),
    "the sides swapped": (r) => resigned(r, { side: r.disputeManifest.side === "long" ? "short" : "long" }),
    "no view of its own coin": ({ lpCkB64, ...r }) => r,
    "a refund for another watchtower": (r) => ({ ...r, exitSuite: { ...r.exitSuite, bounty: { ...r.exitSuite.bounty, backup_pubkeys: [stranger] } } }),
  };
  for (const makerSide of ["long", "short"]) {
    for (const [name, cheat] of Object.entries(cases)) {
      fresh();
      await post({ side: makerSide, fundingRateBpsPerDay: makerSide === "long" ? -2 : 2 });
      let signed = false;
      tamper = (m, r) => (m === "open/propose" ? cheat(r) : r);
      forge = (m, p) => ((signed ||= m === "open/finalize"), p);
      await assert.rejects(take(), undefined, name);
      assert.equal(signed, false, name);
      nothingHappened();
    }
  }
});

test("another user's app that lies about the lock gets no signature, however well its contract fits together", async () => {
  // it shows a locked order and quote, and makes a sound contract of its own of something else
  const hiddenWayOut = (r, longPub) => {
    const way = CSVMultisigTapscript.encode({ pubkeys: [hex.decode(longPub)], timelock: { type: "seconds", value: 512n } });
    const tree = new VtxoScript([...VtxoScript.decode(hex.decode(r.contractTapTreeHex)).scripts, way.script]);
    return { ...r, contractTapTreeHex: hex.encode(tree.encode()), contractPkScriptHex: hex.encode(tree.pkScript) };
  };
  const lies = {
    "a lock that ends weeks earlier": [(q) => (q.termSecs = 7 * DAY), (r) => r, /end of term/],
    "a contract without a lock": [(q) => delete q.longLock, (r) => r, /does not lock the long side/],
    "one more way out, for the long alone": [() => {}, hiddenWayOut, /wrong contract/],
  };
  for (const makerSide of ["long", "short"]) {
    for (const [name, [inQuote, inReply, why]] of Object.entries(lies)) {
      fresh();
      await post({ side: makerSide, fundingRateBpsPerDay: 0 });
      wallets.maker._refuseUnlocked = () => {}; // its code is not ours to trust
      const asked = [];
      forge = (m, p) => (asked.push(m), p);
      tamper = (m, r) => {
        if (m === "quote") inQuote(wallets.maker._p2pQuotes.get(r.quoteId));
        return m === "open/propose" ? inReply(r, keys[makerSide === "long" ? "maker" : "taker"].pubHex) : r;
      };
      await assert.rejects(take(), why, `${makerSide}: ${name}`);
      assert.ok(asked.includes("open/propose") && !asked.includes("open/finalize"), name);
      nothingHappened();
    }
  }
});

test("the maker sends nothing without the taker's signatures for its own way out", async () => {
  const cases = [
    [{ userManifestSigHex: undefined }, /manifest signature is missing/],
    [{ userRefundSigHex: undefined }, /refund signature is missing/],
    [{ userManifestSigHex: "11".repeat(64) }, /manifest signature is invalid/],
    [{ userRefundSigHex: "11".repeat(64) }, /refund signature is invalid/],
  ];
  // also for the older contract of a short term
  for (const longLock of [true, false]) {
    for (const [change, why] of cases) {
      fresh();
      await post({ longLock, termSecs: longLock ? TERM : DAY });
      forge = (m, p) => (m === "open/finalize" ? { ...p, ...change } : p);
      await assert.rejects(take(), why);
      nothingHappened();
    }
  }
});

test("an open that got lost on the way is found again by the maker's app, or dropped", async () => {
  fresh();
  await post();
  ark.fault = { finalize: true, holdUntilFinalize: true };
  await assert.rejects(take());
  const [kept] = Object.values(records("maker"));
  assert.equal(kept.status, "pending");
  assert.ok(kept.disputeManifest.user_manifest_sig_hex); // all it needs to leave alone
  assert.ok(kept.exitSuite.refund.user_sig);
  ark.fault = {};
  await ark.finalizeTx(kept.vtxoTxid); // the other app finished it
  await as("maker", (w) => w.reconcilePendingPositions());
  const found = records("maker")[kept.positionId];
  assert.equal(found.status, "open");
  assert.equal(found.pendingSince, undefined);

  fresh();
  await post();
  ark.fault = { submit: true };
  await assert.rejects(take());
  const [refused] = Object.values(records("maker"));
  assert.equal(refused.openRefused, true);
  assert.equal((await as("maker", (w) => w.leftOfOrder(w.activeP2pOrder))).busy, false, "free at once");
  stores.maker.set(LS_POSITIONS, JSON.stringify({ [refused.positionId]: { ...refused, pendingSince: refused.pendingSince - 700 } }));
  await as("maker", (w) => w.reconcilePendingPositions());
  assert.deepEqual(records("maker"), {});
});

/** An open that Arkade took while both apps lost their connection to it, and the maker's record before it was finished. */
async function stuckOpen({ told = true } = {}) {
  fresh();
  await post();
  if (!told) {
    // the maker's app is closed before its signature gets to the taker
    forge = (m, p) => {
      if (m === "open/checkpoint") throw new Error("not delivered");
      return p;
    };
  }
  ark.fault = { finalize: true, holdUntilFinalize: true };
  await assert.rejects(take());
  ark.fault = {};
  const [m] = Object.values(records("maker"));
  const [t] = Object.values(records("taker"));
  assert.deepEqual([m.status, t.status], ["pending", "pending"]);
  assert.equal(await as("maker", (w) => w.liveP2pOrder()), null, "the order is gone by now");
  return m.positionId;
}
const recover = (name, id) => as(name, (w) => w.recoverStuckLock(id));
/** Nobody answers `name`. */
async function alone(name, fn) {
  const w = wallets[name];
  const call = w.callLp;
  w.callLp = async () => {
    throw new Error("NIP-17 RPC timeout");
  };
  try {
    return await fn();
  } finally {
    w.callLp = call;
  }
}

test("an open that got stuck halfway is finished by either app alone", async () => {
  for (const name of ["maker", "taker"]) {
    const id = await stuckOpen();
    assert.equal((await alone(name, () => recover(name, id))).status, "recovered", name);
    const pos = records(name)[id];
    assert.deepEqual([pos.status, pos.peerCkB64, pos.pendingSince], ["open", undefined, undefined]);
    // the other one finds it on Arkade
    await as(other(name), (w) => w.reconcilePendingPositions());
    const theirs = records(other(name))[id];
    assert.deepEqual([theirs.status, theirs.peerCkB64], ["open", undefined]);
  }
});

test("without the other side's signature the app asks the other app, also when the order is gone", async () => {
  for (const name of ["maker", "taker"]) {
    const id = await stuckOpen({ told: false });
    // a position of before the apps kept that signature
    stores.maker.set(LS_POSITIONS, JSON.stringify({ [id]: { ...records("maker")[id], peerCkB64: undefined } }));
    assert.equal(records("taker")[id].peerCkB64, undefined);
    await assert.rejects(alone(name, () => recover(name, id)), /timeout/);
    assert.equal((await recover(name, id)).status, "recovered", name);
    assert.deepEqual([records("maker")[id].status, records("taker")[id].status], ["open", "open"]);
  }
});

test("a stranger cannot finish or change someone's open, and a wrong signature is not kept", async () => {
  const id = await stuckOpen({ told: false });
  const { vtxoTxid: arkTxid } = records("maker")[id];
  const [pend] = await ark.getPendingTxs();
  const body = { positionId: id, arkTxid, finalArkTxB64: pend.finalArkTx, checkpointsB64: pend.signedCheckpointTxs };
  const ask = (method, params, from) => as("maker", (w) => w._handleP2pMakerRpc(method, params, from));
  const stranger = randomEvenKey().pubHex;
  for (const from of [stranger, "", undefined]) {
    await assert.rejects(ask("finalize/recover", body, from), /No P2P position with you/);
    await assert.rejects(ask("open/checkpoint", { positionId: id, signedCkB64: pend.signedCheckpointTxs[0] }, from), /No P2P position with you/);
  }
  await assert.rejects(ask("finalize/recover", { ...body, positionId: "constructor" }, nostr.taker.pubHex), /No P2P position with you/);
  await assert.rejects(ask("finalize/recover", { ...body, arkTxid: "ab".repeat(32) }, nostr.taker.pubHex), /not the transaction of this position/);
  const before = records("maker")[id].peerCkB64;
  await assert.rejects(ask("open/checkpoint", { positionId: id, signedCkB64: pend.signedCheckpointTxs[1] }, nostr.taker.pubHex), /not signed by the other side/);
  assert.equal(records("maker")[id].peerCkB64, before);
  assert.equal(records("maker")[id].status, "pending");
});

test("a connection that drops for a moment does not stop an open", async () => {
  // the open never gets to Arkade; it does, but its answer is lost; finishing it fails
  for (const where of ["before", "submit", "finalize"]) {
    fresh();
    await post();
    const { submitTx, finalizeTx } = ark;
    let fails = 2;
    const lost = () => new Error("arkade request failed");
    ark.fault = { holdUntilFinalize: true };
    if (where === "finalize") ark.finalizeTx = async (...a) => { if (fails-- > 0) throw lost(); return finalizeTx(...a); };
    else
      ark.submitTx = async (...a) => {
        if (fails-- <= 0) return submitTx(...a);
        if (where === "submit") await submitTx(...a);
        throw lost();
      };
    try {
      const pos = await take();
      assert.equal(pos.status, "open", where);
      const m = records("maker")[pos.positionId];
      assert.deepEqual([m.status, m.peerCkB64, m.pendingSince], ["open", undefined, undefined], where);
      assert.equal(records("taker")[pos.positionId].peerCkB64, undefined);
    } finally {
      Object.assign(ark, { submitTx, finalizeTx });
    }
  }
});

test("only who says it is another user can name a second watchtower", async () => {
  const hers = randomEvenKey().pubHex;
  // the order book does not tell users and LPs apart: an LP's quote names no second watchtower
  fresh();
  await post();
  tamper = (m, r) => (m === "quote" ? { ...r, makerType: undefined, quoteId: "q-1", makerWatchtowerPubHex: hers } : r);
  forge = (m, p) => (m === "open/propose" ? { ...p, quoteId: [...wallets.maker._p2pQuotes.keys()].at(-1) } : p);
  await assert.rejects(take(), /wrong watchtower bounty/);
  nothingHappened();
  // a version 4 order: its quote cannot name one, nor its refund pay one
  fresh();
  await post({ longLock: false, termSecs: DAY });
  tamper = (m, r) => {
    if (m === "quote") return { ...r, makerWatchtowerPubHex: hers };
    if (m !== "open/propose") return r;
    const bounty = { ...r.exitSuite.bounty, backup_pubkeys: [hers] };
    const tx = btc.Transaction.fromRaw(hex.decode(r.exitSuite.refund.tx_hex), { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true });
    tx.updateOutput(2, { script: hex.decode(bountyScriptOf(bounty).pkScriptHex) }, true);
    return { ...r, exitSuite: { ...r.exitSuite, bounty, refund: { ...r.exitSuite.refund, tx_hex: hex.encode(tx.unsignedTx) } } };
  };
  await assert.rejects(take(), /watchtowers this wallet did not choose/);
  nothingHappened();
});

test("a bad request holds no coin of the maker", async () => {
  const bad = [
    (p) => ({ ...p, userInput: { ...p.userInput, tapTreeHex: "00" } }),
    (p) => ({ ...p, userInput: { ...p.userInput, leafScriptHex: "51" } }),
    (p) => ({ ...p, userInput: { ...p.userInput, value: 1 } }),
    (p) => ({ ...p, userChangeScriptHex: "zz" }),
    (p) => ({ ...p, watchtowerPubHex: "zz" }),
  ];
  for (const longLock of [true, false]) {
    for (const [i, spoil] of bad.entries()) {
      if (!longLock && i === 4) continue; // version 4 works without a watchtower
      fresh();
      await post({ longLock, termSecs: longLock ? TERM : DAY });
      forge = (m, p) => (m === "open/propose" ? spoil(p) : p);
      await assert.rejects(take());
      assert.equal(wallets.maker._coins.size(), 0, `request ${i}`);
      nothingHappened();
    }
  }
});

test("while Arkade works on an open, the maker's coin stays held and the order cannot be filled twice", async () => {
  fresh();
  await post();
  const coin = [...ark.coins.values()].find((c) => c.owner === "maker");
  const real = wallets.maker.arkProvider;
  let sent = 0;
  let second;
  wallets.maker.arkProvider = Object.assign(Object.create(real), {
    submitTx: async (...args) => {
      sent += 1;
      assert.equal(wallets.maker._coins.isReserved(coin), true);
      await new Promise((r) => setTimeout(r, 20));
      second = await as("maker", (w) => w._handleP2pMakerRpc("open/finalize", other2, nostr.taker.pubHex)).then(() => null, (e) => e);
      assert.equal(wallets.maker._coins.isReserved(coin), true);
      return real.submitTx(...args);
    },
  });
  // a second proposal for the same order, which its taker signed as well
  const other2 = { positionId: "p2p-second" };
  tamper = (m, r) => {
    if (m === "open/propose") wallets.maker._p2pPendingOpens.set(other2.positionId, { ...wallets.maker._p2pPendingOpens.get(r.positionId) });
    return r;
  };
  try {
    const pos = await take();
    assert.equal(pos.status, "open");
  } finally {
    wallets.maker.arkProvider = real;
  }
  assert.equal(sent, 1);
  assert.match(second?.message, /Someone else is taking this order/);
  assert.equal(wallets.maker._coins.isReserved(coin), false);

  // only the user who asked for a proposal can finish it
  fresh();
  await post();
  tamper = (m, r) => {
    if (m === "open/propose") wallets.maker._p2pPendingOpens.get(r.positionId).senderPubkey = randomEvenKey().pubHex;
    return r;
  };
  await assert.rejects(take(), /proposed to someone else/);
  nothingHappened();
});

test("the watchtowers of a contract are released also when the taker's settings changed since", async () => {
  const later = randomEvenKey().pubHex;
  for (const [now, want] of [
    ["", [watchtowers.taker, watchtowers.maker]],
    [later, [watchtowers.taker, later, watchtowers.maker]],
  ]) {
    fresh();
    const { id } = await open();
    await as("taker", (w) => w.closePosition(id));
    wrapped.length = 0;
    stores.taker.set("p2pfiat_watchtower_pubkey", now);
    assert.equal(await as("taker", (w) => w.releaseClosedCoins()), 1);
    assert.deepEqual(wrapped.map(([, to]) => to), want);
    assert.equal(await as("taker", (w) => w.releaseClosedCoins()), 0); // once
  }
});

test("an open fee that the order shows is paid at the start, up to 5%", async () => {
  for (const spreadBps of [0, 40, 51, 100, 500]) {
    fresh();
    const { id, pos } = await open({ side: "long", spreadBps, fundingRateBpsPerDay: 0 });
    assert.equal(pos.status, "open", spreadBps);
    assert.equal(pos.spreadBps, spreadBps);
    // closed at once at the same price, the taker is down by the fee
    const closed = await as("taker", (w) => w.closePosition(id));
    const cost = pos.userCollateralSats - closed.userPayoutSats;
    const fee = ((50 / SPOT) * 1e8 * spreadBps) / 10_000;
    assert.ok(Math.abs(cost - fee) <= fee * 0.06 + 3, `${spreadBps}: ${cost} for a fee of ${fee}`);
  }
});

test("a short who posts a locked order can pay the long who takes it", async () => {
  for (const [side, spreadBps] of [["short", -1], ["short", -88], ["short", -500], ["long", 88]]) {
    fresh();
    const name = `${side} ${spreadBps}`;
    const { id, pos, m } = await open({ side, spreadBps, fundingRateBpsPerDay: 0 });
    assert.equal(pos.spreadBps, spreadBps, name);
    assert.equal(m.totalCollateralSats, pos.totalCollateralSats, name);
    // closed at once at the same price, the short is down by the fee and the long up by the same
    const [closer, short, long] = side === "short" ? ["maker", m, pos] : ["taker", pos, m];
    assert.deepEqual([short.side, long.side], ["short", "long"]);
    const closed = await as(closer, (w) => w.closePosition(id));
    const cost = pos.userCollateralSats - closed.userPayoutSats;
    const fee = ((50 / SPOT) * 1e8 * Math.abs(spreadBps)) / 10_000;
    assert.ok(cost > 0 && Math.abs(cost - fee) <= fee * 0.06 + 3, `${name}: ${cost} for a fee of ${fee}`);
  }
});

test("nothing in the order book says whether a user or an LP made an offer", async () => {
  fresh();
  await post({ displayName: "Ann" });
  const user = published.at(-1);
  const terms = [{ termSecs: TERM, fundingRateBpsPerDay: 2, lockFeeBps: 0 }];
  const { RestArkProvider, RestIndexerProvider } = await import("@arkade-os/sdk");
  const { getInfo } = RestArkProvider.prototype;
  const { getVtxos } = RestIndexerProvider.prototype;
  RestIndexerProvider.prototype.getVtxos = async () => ({ vtxos: [] });
  RestArkProvider.prototype.getInfo = async () => INFO;
  const mocked = globalThis.fetch;
  globalThis.fetch = async (u) => (/coinbase\.com/.test(String(u?.url || u)) ? Response.json({ data: { amount: String(SPOT) } }) : Response.json({ last: String(SPOT) }));
  const lp = await createLpServer({ enableHttp: false, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-same-")), lpName: "LP-Home", lpKeyHex: randomEvenKey().privHex, relays: [], manifestV7: true, manifestV8: true, manifestV9: true, lockedOffers: { current: () => terms, refresh: async () => terms } });
  try {
    const event = (await lp.publishOffer()).events.find((e) => JSON.parse(e.content).lockedOrders);
    const look = (e) => {
      const { lockedOrders, ...c } = JSON.parse(e.content);
      return { content: Object.keys(c), order: Object.keys(lockedOrders[0]), id: /^order-[0-9a-f]{10}$/.test(lockedOrders[0].id), tags: e.tags.map(([k, v]) => (k === "expiration" ? k : [k, v])), life: e.tags.find(([k]) => k === "expiration")[1] - e.created_at, network: c.network, oracles: c.oracleQuorum };
    };
    assert.deepEqual(look(event), look(user));
    assert.doesNotMatch(user.content + event.content, /p2p"|Ann|LP-Home|lpName|makerType/);
  } finally {
    globalThis.fetch = mocked;
    await lp.close?.();
    RestArkProvider.prototype.getInfo = getInfo;
    RestIndexerProvider.prototype.getVtxos = getVtxos;
  }
});

test("an order is only quoted under its own id", async () => {
  fresh();
  await post();
  const ask = (orderId) => as("taker", (w) => w.callLp({ pubkey: nostr.maker.pubHex }, "quote", { side: "short", longLock: true, maxManifestVersion: 9, orderId }));
  assert.equal((await ask(offer().orderId)).notional, 50);
  assert.equal((await ask(undefined)).notional, 50, "an older app names none");
  await assert.rejects(ask("order-0000000000"), /order is gone/);
});

test("nobody is paid an opening fee without the lock", async () => {
  for (const over of [{ side: "short", longLock: false, termSecs: DAY }, { side: "long", longLock: false, termSecs: DAY }, { side: "long" }]) {
    fresh();
    await assert.rejects(post({ ...over, spreadBps: -10 }), /Only a long who is locked/);
  }
  fresh();
  await assert.rejects(post({ side: "short", fundingRateBpsPerDay: 0, spreadBps: 10 }), /from the short side to the long/);
  // nor does an order that shows it get into the order book, or into a quote
  fresh();
  await post({ side: "short", fundingRateBpsPerDay: 0, spreadBps: -100 });
  const o = offer();
  // an app of before January 2027 sent the same order like this
  const older = { makerType: "p2p", makerSide: "short", takerSide: "long", lpName: "Ann (P2P)", spotPrice: SPOT, spreadBps: -100, fundingRateBpsPerDay: 0, minNotionalUsd: 50, maxNotionalUsd: 50, termSecs: TERM, longLock: true, availableLiquiditySats: 200_000 };
  const showing = (over) => verifyOfferEvent(signedOffer(nostr.maker, { ...older, ...over }));
  const same = ({ takerSide, makerSide, lockFeeBps, spreadBps, fundingRateBpsPerDay, minNotionalUsd, maxNotionalUsd, termSecs, longLock, lpName, makerType }) => ({ takerSide, makerSide, lockFeeBps, spreadBps, fundingRateBpsPerDay, minNotionalUsd, maxNotionalUsd, termSecs, longLock, lpName, makerType });
  assert.deepEqual(same(offersPerTerm(showing({}))[0]), same(o));
  assert.deepEqual([o.lockFeeBps, o.lpName, o.makerType], [100, undefined, undefined]);
  const [fromLong] = offersPerTerm(showing({ makerSide: "long", takerSide: "short", spreadBps: 30, fundingRateBpsPerDay: -2 }));
  assert.deepEqual([fromLong.lockFeeBps, fromLong.fundingRateBpsPerDay], [30, 2], "the rate that the short gets");
  for (const bad of [{ longLock: undefined }, { takerSide: "short", makerSide: "long" }, { makerSide: "long" }, { takerSide: undefined, spreadBps: 0 }, { spreadBps: -501 }, { spreadBps: 501 }, { spreadBps: -1.5 }]) {
    assert.equal(showing(bad), null, JSON.stringify(bad));
  }
  await assert.rejects(take({ longLock: false }), /locks the long side/);
  assert.equal(openFeeText(o, 50), null, "the taker gets it: nothing to ask");
  nothingHappened();
  let q;
  tamper = (m, r) => (m === "quote" ? (q = r) : r);
  await take();
  const agreed = { notional: 50, side: "long", currency: "USD", termSecs: TERM, p2pFeeBps: -100 };
  checkQuote(q, { ...agreed, longLock: true });
  assert.throws(() => checkQuote({ ...q, longLock: false }, agreed), /wrong open fee/);
});

test("a quote with another fee than the order shows is refused, however small the difference", async () => {
  const cases = [
    [(q) => ({ ...q, spreadBps: q.spreadBps + 1 }), /open fee: the order shows 1%/],
    [(q) => ({ ...q, spreadBps: 0 }), /open fee/],
    [(q) => ({ ...q, openingFeeBps: 10 }), /open fee/],
    // the fee as shown, but 0.2% more collateral, or less of the maker's
    [(q) => ({ ...q, userCollateralSats: q.userCollateralSats + 100, totalCollateralSats: q.totalCollateralSats + 100 }), /wrong collateral/],
    [(q) => ({ ...q, lpCollateralSats: q.lpCollateralSats - 100, totalCollateralSats: q.totalCollateralSats - 100 }), /wrong LP collateral/],
  ];
  // a promised fee that the quote turns round, forgets or makes smaller
  for (const [cheat, why] of [[(q) => ({ ...q, spreadBps: 100 }), /shows -1%/], [(q) => ({ ...q, spreadBps: 0 }), /open fee/], [(q) => ({ ...q, spreadBps: -99 }), /open fee/], ...cases.slice(3)]) {
    fresh();
    await post({ side: "short", spreadBps: -100, fundingRateBpsPerDay: 0 });
    tamper = (m, r) => (m === "quote" ? cheat(r) : r);
    await assert.rejects(take(), why);
    nothingHappened();
  }
  for (const [cheat, why] of cases) {
    fresh();
    await post({ side: "long", spreadBps: 100, fundingRateBpsPerDay: 0 });
    tamper = (m, r) => (m === "quote" ? cheat(r) : r);
    await assert.rejects(take(), why);
    nothingHappened();
  }
});

/** `q` with an exit reserve of `sats` on each side, as a maker could ask it. */
const withReserve = (q, sats, extra) => ({
  ...q,
  ...extra,
  exitReserveSats: sats,
  userCollateralSats: q.userCollateralSats - (q.exitReserveSats || 0) + sats,
  lpCollateralSats: q.lpCollateralSats - (q.exitReserveSats || 0) + sats,
  totalCollateralSats: q.totalCollateralSats - 2 * (q.exitReserveSats || 0) + 2 * sats,
});

test("no fee hides in the exit reserve of an order between users", async () => {
  const base = (q) => q.userCollateralSats - (q.exitReserveSats || 0);
  const share = (q, bps) => Math.round((base(q) * bps) / 10_000);
  const locked = [
    (q) => withReserve(q, share(q, 500), { exitReserveBps: 500 }),
    (q) => withReserve(q, q.exitReserveSats + 5),
    (q) => withReserve(q, q.exitReserveSats - 5),
    (q) => withReserve(q, 0, { exitReserveBps: 0 }),
    (q) => ({ ...q, oracleFeeSats: 1000 }),
  ];
  for (const side of ["long", "short"]) {
    for (const [i, cheat] of locked.entries()) {
      fresh();
      await post({ side, fundingRateBpsPerDay: 0 });
      tamper = (m, r) => (m === "quote" ? cheat(r) : r);
      await assert.rejects(take(), /wrong exit reserve/, `${side} ${i}`);
      nothingHappened();
    }
  }
});

test("an LP cannot ask a reserve or fee that its contract does not record", async () => {
  // the maker's app plays an LP that quotes 5% on top and then offers a contract of version 4
  for (const extra of [{ exitReserveBps: 500 }, { exitReserveBps: 500, manifestV7: true }, {}]) {
    fresh();
    await post({ longLock: false, termSecs: DAY, fundingRateBpsPerDay: 0 });
    let quoteId;
    tamper = (m, r) => {
      if (m !== "quote") return r;
      quoteId = r.quoteId;
      const asked = withReserve(r, Math.round(r.userCollateralSats * 0.05), extra);
      wallets.maker._p2pQuotes.set(quoteId, { ...asked, exitReserveSats: undefined }); // and its contract keeps quiet about it
      return { ...asked, makerType: undefined, quoteId: "q-1" };
    };
    forge = (m, p) => (m === "open/propose" ? { ...p, quoteId } : p);
    await assert.rejects(take(), extra.manifestV7 ? /older|does not record/ : /does not record/);
    nothingHappened();
  }
  const quote = { openingFeeBps: 10, exitReserveSats: 500, oracleFeeSats: 1000, feePayerRole: "user", wipeoutThresholdBps: 1000 };
  for (const v of [undefined, 4, 5, 6]) {
    assert.deepEqual(quoteFeesExpected({}, { manifest_version: v }), {});
    for (const k of ["openingFeeBps", "exitReserveSats", "oracleFeeSats"]) {
      assert.throws(() => quoteFeesExpected({ [k]: quote[k] }, { manifest_version: v }), /does not record/, `${v} ${k}`);
    }
  }
  // from version 7 on the manifest must say what the quote said, also when the quote said nothing
  assert.deepEqual(quoteFeesExpected(quote, { manifest_version: 7 }), quote);
  assert.deepEqual(quoteFeesExpected({}, { manifest_version: 7, opening_fee_bps: 50, exit_reserve_sats: 9, wipeout_threshold_bps: 800 }), {
    openingFeeBps: 0, feePayerRole: "user", exitReserveSats: 0, oracleFeeSats: 0, wipeoutThresholdBps: 800,
  });
});

test("the amount of an order fits the amount field: sats for a long, else fiat", async () => {
  for (const [side, notional] of [["long", 50], ["short", 50], ["long", 7.5], ["short", 1.01]]) {
    fresh();
    await post({ side, notional, longLock: false, termSecs: DAY });
    const o = offer();
    const input = orderAmountInput(o, notional);
    assert.equal(input, side === "long" ? String(notional) : String(Math.round((notional / SPOT) * 1e8)));
    if (side === "short") assert.equal(Number(((Number(input) / 1e8) * SPOT).toFixed(2)), notional);
    assert.equal(orderAmountInput({ ...o, takerSide: undefined }, notional), null);
    assert.equal(orderAmountInput(o, 0), null);
    for (const spotPrice of [undefined, 0, -1, NaN, Infinity]) {
      assert.equal(orderAmountInput({ ...o, spotPrice }, notional), side === "short" ? null : input, String(spotPrice));
    }
  }
  assert.equal(orderAmountInput(null, 5), null);
});

test("the user is asked before an open fee above 0.5%", async () => {
  fresh();
  await post({ spreadBps: 100 });
  const o = offer();
  assert.match(openFeeText(o, 50), /1\.00% \(about \$0\.50\)/);
  assert.equal(openFeeText({ ...o, lockFeeBps: 50 }, 50), null);
  assert.equal(openFeeText(undefined, 50), null);
  // an order can only show a whole number of basis points up to 5%
  const event = published.findLast((e) => e.kind === 38384);
  const content = JSON.parse(event.content);
  const showing = (lockFeeBps) => signedOffer(nostr.maker, { ...content, lockedOrders: [{ ...content.lockedOrders[0], lockFeeBps }] });
  assert.equal(inBook(showing(500)).lockFeeBps, 500);
  for (const bad of [501, 1000, 50.4, -1]) assert.equal(verifyOfferEvent(showing(bad)), null, String(bad));
});

test("an order without a lock still makes the contract it made before", async () => {
  fresh();
  const { pos, m } = await open({ longLock: false, termSecs: DAY });
  assert.equal(m.disputeManifest.manifest_version, 4);
  assert.deepEqual(m.disputeManifest, pos.disputeManifest);
  assert.equal(ownLockedUntil(m), 0);
  assert.equal(m.termSecs, DAY);
  assert.deepEqual(m.exitSuite.bounty.backup_pubkeys, []);
  for (const f of CONTRACT_FIELDS) assert.equal(pos[f], m[f], f);
  assert.ok(pos.disputeScriptHex && pos.disputeControlBlockHex);
});

test("the maker's watchtower comes first among the backups, once, and never replaces the paid one", () => {
  const [p, a, b, mine] = Array.from({ length: 4 }, () => randomEvenKey().pubHex);
  assert.deepEqual(p2pBackupWatchtowers(p, [a, b], mine), [mine, a]);
  assert.deepEqual(p2pBackupWatchtowers(p, [a, mine], mine), [mine, a]);
  assert.deepEqual(p2pBackupWatchtowers(p, [a, b], p), [a, b]);
  assert.deepEqual(p2pBackupWatchtowers(p, [a], null), [a]);
  assert.deepEqual(p2pBackupWatchtowers(p, [a], "zz"), [a]);
  assert.deepEqual(p2pBackupWatchtowers("", [a], mine), []);
});

test("this app makes no contract that leaves the long free, as the short or the long, as the maker or the taker", async () => {
  const text = /does not lock the long side until the end of its term/;
  for (const side of ["long", "short"]) {
    for (const longLock of [false, null, "true", 1]) {
      fresh();
      await assert.rejects(as("maker", (w) => w.postP2pOrder({ side, notional: 50, spotPrice: SPOT, termSecs: TERM, longLock })), text);
      assert.equal(published.length, 0);
    }
    // an order or an LP offer without the lock: not even a quote is asked
    fresh();
    await post({ side, longLock: false, termSecs: DAY, fundingRateBpsPerDay: 0 });
    delete wallets.taker._refuseUnlocked;
    let asked = 0;
    forge = (_m, p) => (asked++, p);
    const o = offer();
    for (const lp of [o, { ...o, takerSide: undefined }]) {
      const target = { pubkey: o.pubkey, preferNip17: true, offer: lp, termSecs: DAY };
      await assert.rejects(as("taker", (w) => w.checkedQuote(50, target, "USD", o.takerSide)), text);
      await assert.rejects(as("taker", (w) => w.openPosition(50, target, "x", "USD", o.takerSide, { openMode: "fast" })), text);
      await assert.rejects(as("taker", (w) => w.openPosition(50, target, "x", "USD", o.takerSide, { openMode: "fast", minNotional: 40 })), text);
    }
    assert.equal(asked, 0);
    nothingHappened();
  }
});

test("the maker's app signs nothing without a lock either, whatever order or quote it still has", async () => {
  const text = /does not lock the long side until the end of its term/;
  for (const side of ["long", "short"]) {
    fresh();
    await post({ side, longLock: false, termSecs: DAY, fundingRateBpsPerDay: 0 }); // turns the rule off for both
    delete wallets.maker._refuseUnlocked;
    const asked = [];
    forge = (m, p) => (asked.push(m), p);
    await assert.rejects(take(), text, "no quote");
    assert.ok(!asked.includes("open/propose"));
    nothingHappened();
    // a quote from before
    withoutTheRule();
    forge = (m, p) => {
      if (m === "open/propose") delete wallets.maker._refuseUnlocked;
      return p;
    };
    await assert.rejects(take(), text, "no contract");
    assert.equal(wallets.maker._p2pPendingOpens.size, 0);
    nothingHappened();
  }
});

test("an order without a lock that the browser kept from before is dropped at the next start", async () => {
  fresh();
  await post({ longLock: false, termSecs: DAY, expirySecs: DAY });
  const key = [...stores.maker.keys()].find((k) => /my_p2p_order/.test(k) && !/fills/.test(k));
  assert.ok(stores.maker.get(key));
  delete wallets.maker._refuseUnlocked;
  assert.equal(await reload(), null);
  assert.equal(stores.maker.get(key) ?? null, null);
});
