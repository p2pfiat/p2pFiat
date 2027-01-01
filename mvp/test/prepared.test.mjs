// Preparing an open or close before the click, and telling the app when it is only waiting for
// Arkade. The timers are simulated; the opens and closes run the real wallet code against the real
// LP, with Arkade simulated.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

import * as sdk from "@arkade-os/sdk";
import { hex, base64 } from "@scure/base";
import { attachTapscriptSig, randomEvenKey, schnorrSign, tapLeafHash, tapscriptSighash } from "../src/crypto.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { createLpServer, queuePendingFinalize } from "../src/lp.mjs";
import { OPEN_TTL_MS } from "../src/proposals.mjs";
import { CONFIRM_SECS, confirmingKind, stuckStep } from "../web/src/confirming.js";
import { loadSignedCoins, rememberSignedCoin } from "../web/src/signed-coins.js";
import { positionsToResume } from "../web/src/close-recovery.js";
import { CLOSE_PREPARED_MAX_AGE_MS, COMBINE_DELAY_MS, OPEN_PREPARED_MAX_AGE_MS, createCombineAhead, createPreparer } from "../web/src/prepared.js";
import { isProposalGone } from "../web/src/open-recovery.js";
import { positionSummary } from "../web/src/simple-view.js";
import { collectRecoveryTargets } from "../web/src/auto-recover.js";
import { createCoinReservations } from "../web/src/tx-queue.js";
import { PROPOSAL_TTL_MS } from "../src/proposals.mjs";
const W = await import("../web/src/wallet.js");

// ------------------------------------------------------------------------------ the preparer
function clock() {
  let t = 1_000;
  const timers = new Map();
  let id = 0;
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    now: () => t,
    setTimer: (fn, ms) => (timers.set(++id, { at: t + ms, fn }), id),
    clearTimer: (i) => timers.delete(i),
    async tick(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
        await flush();
      }
      t = end;
      await flush();
    },
  };
}
function setup(opts = {}) {
  const c = clock();
  const calls = [];
  const p = createPreparer({
    prepare: async (args) => (calls.push(args), { args }),
    maxAgeMs: 20_000,
    now: c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
    ...opts,
  });
  return { c, calls, p };
}

test("typing an amount asks once, for the last amount, and it is used once", async () => {
  const { c, calls, p } = setup();
  for (const a of ["1", "10", "100"]) {
    p.want(a, a);
    await c.tick(100);
  }
  assert.deepEqual(calls, []);
  await c.tick(400);
  assert.deepEqual(calls, ["100"]);
  p.want("100", "100"); // the same again: already there
  await c.tick(500);
  assert.equal(calls.length, 1);
  assert.deepEqual(await p.take("100"), { args: "100" });
  assert.equal(await p.take("100"), null);
});

test("another amount, an old one, a failed one or none gives null", async () => {
  const { c, p } = setup();
  p.want("a", "a");
  await c.tick(500);
  assert.equal(await p.take("b"), null);
  p.want("a", "a");
  await c.tick(400 + 20_000);
  assert.equal(await p.take("a"), null);
  const bad = setup({ prepare: async () => { throw new Error("LP offline"); } });
  bad.p.want("a", "a");
  await bad.c.tick(500);
  assert.equal(await bad.p.take("a"), null);
});

test("a click while it is still being prepared waits for it", async () => {
  let done;
  const { c, p } = setup({ prepare: () => new Promise((r) => (done = r)) });
  p.want("a", "a");
  await c.tick(500);
  const taken = p.take("a");
  done("ready");
  assert.equal(await taken, "ready");
});

test("an app left open stops asking the LP; a touch starts it again", async () => {
  const { c, calls, p } = setup({ renewals: 2 });
  p.want("a", "a");
  await c.tick(600_000);
  assert.equal(calls.length, 3);
  p.want("a", "a");
  await c.tick(500);
  assert.equal(calls.length, 4);
});

test("nothing is asked while it is not allowed, or after clear", async () => {
  let ok = false;
  const { c, calls, p } = setup({ allowed: () => ok, renewals: 5 });
  p.want("a", "a");
  await c.tick(1_000);
  assert.equal(calls.length, 0);
  ok = true;
  p.want("a", "a");
  p.clear();
  await c.tick(60_000);
  assert.equal(calls.length, 0);
});

test("a preparation is dropped well before the LP forgets the proposal", () => {
  assert.ok(OPEN_PREPARED_MAX_AGE_MS <= OPEN_TTL_MS - 10_000);
  assert.ok(CLOSE_PREPARED_MAX_AGE_MS <= PROPOSAL_TTL_MS - 10_000);
});

// ------------------------------------------------------------ when coins are combined ahead
function combineSetup() {
  const c = clock();
  const ran = [];
  const state = { key: "", allowed: true };
  const k = createCombineAhead({
    run: (s) => ran.push(s), currentKey: () => state.key, allowed: () => state.allowed, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  const choose = (key) => k.chose((state.key = key));
  return { c, ran, state, k, choose };
}

test("coins are combined for the amount the user settles on, not for half-typed ones", async () => {
  const { c, ran, k, choose } = combineSetup();
  for (const key of ["1", "10", "100"]) {
    choose(key);
    k.split(key, key);
    await c.tick(1_500);
  }
  assert.deepEqual(ran, []);
  await c.tick(COMBINE_DELAY_MS);
  assert.deepEqual(ran, ["100"]);
});

test("coins are combined once, until the user opens a position", async () => {
  const { c, ran, k, choose } = combineSetup();
  const pick = async (key) => {
    choose(key);
    k.split(key, key);
    await c.tick(COMBINE_DELAY_MS);
  };
  await pick("5");
  await pick("50");
  assert.deepEqual(ran, ["5"]);
  k.reset();
  k.split("50", "50"); // still on the screen, but nobody chose it again
  await c.tick(60_000);
  assert.deepEqual(ran, ["5"]);
  await pick("50");
  assert.deepEqual(ran, ["5", "50"]);
});

test("nothing is combined for a form that is only looked at, changed or no longer shown", async () => {
  const { c, ran, state, k, choose } = combineSetup();
  k.split("2", "2"); // the amount the form starts with
  await c.tick(60_000);
  choose("5");
  k.split("5", "5");
  state.key = "6"; // the price check chose another LP, for example
  await c.tick(COMBINE_DELAY_MS);
  choose("7");
  k.split("7", "7");
  state.allowed = false;
  await c.tick(COMBINE_DELAY_MS);
  assert.deepEqual(ran, []);
});

// ------------------------------------------------------------------------- being confirmed
test("only a fresh open or close counts as being confirmed", () => {
  const now = 1_800_000_000;
  const open = { positionId: "p", vtxoTxid: "aa", status: "pending", awaitingFinalize: true, pendingSince: now - 20 };
  assert.equal(confirmingKind(open, now), "open");
  assert.equal(confirmingKind({ ...open, pendingSince: now - CONFIRM_SECS }, now), null);
  assert.equal(confirmingKind({ ...open, openRefused: true }, now), null);
  assert.equal(confirmingKind({ ...open, openMode: "strict" }, now), null);
  const close = { status: "open", checkpointInFlight: { kind: "close", startedAt: now - 20 } };
  assert.equal(confirmingKind(close, now), "close");
  assert.equal(confirmingKind({ ...close, checkpointInFlight: { kind: "roll", startedAt: now } }, now), null);
  assert.equal(confirmingKind({ status: "open" }, now), null);
  // no warning and no recovery while Arkade is simply working on it, both when it takes too long
  assert.equal(positionSummary({ p: open }, { nowSecs: now }).attention, 0);
  assert.equal(positionSummary({ p: open }, { nowSecs: now + CONFIRM_SECS }).attention, 1);
  assert.equal(collectRecoveryTargets({ positions: [open], nowSecs: now }).length, 0);
  assert.equal(collectRecoveryTargets({ positions: [open], nowSecs: now + CONFIRM_SECS }).length, 1);
  // its transaction is not shown as a separate stuck one meanwhile either
  assert.equal(collectRecoveryTargets({ positions: [open], stuckTxs: [{ arkTxid: "aa" }], nowSecs: now }).length, 0);
});

test("only the LP's own words mean that the proposal is gone", () => {
  for (const m of ["open proposal expired; request a new quote", "unknown pending positionId", "close proposal expired; request a new one", "unknown pending close"]) {
    assert.ok(isProposalGone(new Error(m)), m);
  }
  for (const m of ["NIP-17 RPC timeout", "Arkade finalize pending for ab", "position changed since the close proposal"]) {
    assert.ok(!isProposalGone(new Error(m)), m);
  }
});

// ------------------------------------------------------------- the real wallet and the real LP
const DAY = 86_400;
const server = randomEvenKey();
const sweeper = randomEvenKey();
const user = randomEvenKey();
const lpKey = randomEvenKey();
const INFO = {
  signerPubkey: `02${server.pubHex}`,
  forfeitPubkey: `02${sweeper.pubHex}`,
  forfeitAddress: "tb1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqzct90v",
  checkpointTapscript: hex.encode(sdk.CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 4_096n }, pubkeys: [sweeper.pubXOnly] }).script),
  network: "mutinynet", unilateralExitDelay: "2048", boardingExitDelay: "604672", dust: "330", fees: { intentFee: {}, txFeeRate: "0" },
};
const decode = (b64) => sdk.Transaction.fromPSBT(base64.decode(b64));
const userScript = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, 2048n);
const coins = new Map();
const addCoin = (txid, vout, value, script) =>
  coins.set(`${txid}:${vout}`, {
    txid, vout, value, script, isSpent: false, isSwept: false, isUnrolled: false, virtualStatus: { state: "settled" }, status: { confirmed: true },
    createdAt: new Date(), expiresAt: new Date(Date.now() + 6 * DAY * 1000),
  });
const submitted = new Map();
let onFinalize = () => {};
// "lost": Arkade never gets it and nothing answers; "taken": it takes it and the answer is lost;
// an Error: it refuses; a function: it takes it and answers when the function's argument is called
let onSubmit = () => null;
const pendingAtArkade = new Map();
const arkade = {
  getInfo: async () => INFO,
  getPendingTxs: async () => [...pendingAtArkade.values()],
  submitTx: async (tx, cks) => {
    const fault = onSubmit();
    if (fault instanceof Error) throw fault;
    if (fault === "lost") return new Promise(() => {});
    const parsed = decode(tx);
    const prev = Array.from({ length: parsed.inputsLength }, (_, i) => parsed.getInput(i).witnessUtxo);
    for (let i = 0; i < parsed.inputsLength; i++) {
      const leaf = parsed.getInput(i).tapLeafScript[0][1].slice(0, -1);
      const sh = tapscriptSighash(parsed, i, prev.map((w) => w.script), prev.map((w) => w.amount), leaf);
      attachTapscriptSig(parsed, i, server.pubXOnly, tapLeafHash(leaf), schnorrSign(server, sh));
    }
    const signed = cks.map((b64) => {
      const ck = decode(b64);
      const input = ck.getInput(0);
      const spent = coins.get(`${hex.encode(input.txid)}:${input.index}`);
      if (spent) Object.assign(spent, { isSpent: true, arkTxId: parsed.id });
      const leaf = input.tapLeafScript[0][1].slice(0, -1);
      const sh = tapscriptSighash(ck, 0, [input.witnessUtxo.script], [input.witnessUtxo.amount], leaf);
      attachTapscriptSig(ck, 0, server.pubXOnly, tapLeafHash(leaf), schnorrSign(server, sh));
      return base64.encode(ck.toPSBT());
    });
    submitted.set(parsed.id, parsed);
    const reply = { arkTxid: parsed.id, finalArkTx: base64.encode(parsed.toPSBT()), signedCheckpointTxs: signed };
    pendingAtArkade.set(parsed.id, reply);
    if (typeof fault === "function") return new Promise((resolve) => fault(() => resolve(reply)));
    return fault === "taken" ? new Promise(() => {}) : reply;
  },
  finalizeTx: async (txid) => {
    onFinalize(txid);
    if (!pendingAtArkade.delete(txid)) throw new Error("already finalized");
    const tx = submitted.get(txid);
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      if (o.amount > 0n) addCoin(txid, i, Number(o.amount), hex.encode(o.script));
    }
  },
};
for (const m of Object.keys(arkade)) sdk.RestArkProvider.prototype[m] = (...a) => arkade[m](...a);
const indexer = {
  getVtxos: async ({ outpoints } = {}) => ({ vtxos: (outpoints || []).map((o) => coins.get(`${o.txid}:${o.vout}`)).filter(Boolean) }),
  getVtxoChain: async () => ({ chain: [] }),
};
for (const m of Object.keys(indexer)) sdk.RestIndexerProvider.prototype[m] = (...a) => indexer[m](...a);
const PRICE = 60_000;
globalThis.fetch = async (u) => {
  const url = String(u?.url || u);
  if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: String(PRICE) } });
  if (/bitstamp/.test(url)) return Response.json({ last: String(PRICE) });
  return new Response("{}", { status: 503 });
};

let lp;
let sent = [];
let lastParams = null;
let dataDir = "";
const startLp = () =>
  createLpServer({
    enableHttp: false, dataDir, lpName: "t", lpKeyHex: lpKey.privHex, relays: [],
    manifestV7: true, manifestV8: true,
  });
const wallet = Object.create(W.BrowserP2pFiatWallet.prototype);
// contracts from before every long was locked: they still have to close, renew and finish
wallet._refuseUnlocked = () => {};
const target = { pubkey: lpKey.pubHex, preferNip17: true, termSecs: DAY };
test("start the LP", async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-prepared-"));
  lp = await startLp();
  const lpScript = hex.encode(buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, 2048n).pkScript);
  for (const c of "123456789") addCoin(c.repeat(64), 0, 400_000, lpScript);
  lp.wallet.getVtxos = async () => [..."123456789"].map((c) => coins.get(`${c.repeat(64)}:0`)).filter((c) => c && !c.isSpent);
  for (const c of "def") addCoin(c.repeat(64), 0, 60_000, hex.encode(userScript.pkScript));
  const { oracleQuorum } = await lp.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: DAY });
  W.setWatchtowerPubkey(randomEvenKey().pubHex);
  Object.assign(wallet, {
    userKey: W.keyFromHex(user.privHex), serverXOnly: server.pubXOnly, exitDelaySecs: 2048n, info: INFO, userArkScript: userScript,
    arkProvider: arkade, indexerProvider: indexer, _coins: createCoinReservations(), _spotGuard: async () => PRICE,
    _approvedOracles: () => oracleQuorum.oracles.map((o) => ({ pubkey: o.pubkey })),
    checkpointStepRetryMs: [5], cachePositionUnroll: async () => {}, registerWithWatchtower: async () => {},
    wallet: {
      getVtxos: async () => [...coins.values()].filter((c) => !c.isSpent && c.script === hex.encode(userScript.pkScript)),
      makeGetPendingTxIntentSignature: async () => ({}),
    },
    callLp: async (_t, method, params, { onCommitted } = {}) => {
      sent.push(method);
      lastParams = params;
      const progress = onCommitted ? (stage) => stage === "committed" && onCommitted() : null;
      return JSON.parse(JSON.stringify(await lp.handleRpc(method, JSON.parse(JSON.stringify(params)), "", { progress })));
    },
  });
});
test.after(() => {
  lp?.close?.().catch?.(() => {});
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});
const open = (prepared, extra = {}) =>
  wallet.openPosition(10, target, "t", "USD", "short", { prepared, nowSpot: PRICE, ...extra });

test("a prepared open only sends the signed contract, and is told before Arkade is done", async () => {
  const prepared = await wallet.prepareOpen(10, target, "USD", "short");
  assert.ok(prepared, "prepared");
  assert.equal(prepared.prop.disputeManifest.manifest_version, 8);
  assert.ok(prepared.coinExpiresAt?.at, "the expiry of both coins was looked up too");
  assert.equal(wallet._coins.size(), 0, "no coin is held before the click");
  sent = [];
  const events = [];
  onFinalize = () => events.push("final");
  const pos = await open(Promise.resolve(prepared), {
    onSent: (p) => events.push(`sent:${confirmingKind(W.loadPositions()[p.positionId], Date.now() / 1000)}`),
  });
  onFinalize = () => {};
  assert.deepEqual(events, ["sent:open", "final"]);
  assert.deepEqual(sent, ["open/finalize"]);
  assert.equal(pos.status, "open");
  assert.equal(pos.positionId, prepared.prop.positionId);
  assert.equal(W.loadPositions()[pos.positionId].status, "open");
  assert.equal(W.loadPositions()[pos.positionId].autoCover, true, "renews its protection by itself, unless switched off");
  assert.equal(wallet._coins.size(), 0);
});

test("a preparation that no longer fits is left alone and the open asks anew", async () => {
  const normal = ["quote", "open/propose", "open/finalize"];
  for (const [why, change, extra] of [
    ["another amount", {}, { notional: 10.05 }],
    ["another side", { side: "long" }, {}],
    ["another LP", { lp: "ab".repeat(32) }, {}],
    ["another account", { userPubHex: "ab".repeat(32) }, {}],
    ["the price moved", {}, { nowSpot: PRICE * 1.05 }],
    ["no price of its own", {}, { nowSpot: 0 }],
  ]) {
    const prepared = await wallet.prepareOpen(10, target, "USD", "short");
    const fits = wallet._fittingOpen({ ...prepared, ...change }, { notional: 10, t: wallet._normalizeTarget(target), cur: "USD", posSide: "short", openMode: "fast", nowSpot: PRICE, ...extra });
    assert.equal(fits, null, why);
  }
  const prepared = await wallet.prepareOpen(10, target, "USD", "short");
  const now = { t: wallet._normalizeTarget(target), cur: "USD", openMode: "fast", nowSpot: PRICE };
  assert.ok(wallet._fittingOpen(prepared, { ...now, notional: 10, posSide: "short" }));
  // a 2x long is entered in sats, so its amount in fiat follows the price a little
  const long = { ...prepared, side: "long" };
  assert.ok(wallet._fittingOpen(long, { ...now, notional: 10.05, posSide: "long" }));
  assert.equal(wallet._fittingOpen(long, { ...now, notional: 10.2, posSide: "long" }), null);
  // someone else's P2P request used the coin meanwhile, and may have spent it
  wallet._coins.reserve(prepared.coin, Date.now() + 1);
  wallet._coins.release(prepared.coin);
  assert.equal(wallet._fittingOpen(prepared, { ...now, notional: 10, posSide: "short" }), null);
  sent = [];
  const pos = await open(prepared, { nowSpot: PRICE * 1.05 });
  assert.deepEqual(sent, normal);
  assert.notEqual(pos.positionId, prepared.prop.positionId);
});

test("an open whose proposal the LP forgot starts over and leaves nothing behind", async () => {
  const prepared = await wallet.prepareOpen(10, target, "USD", "short");
  const real = lp.handleRpc;
  let gone = 1;
  const call = wallet.callLp;
  wallet.callLp = async (t, method, params) => {
    if (method === "open/finalize" && gone-- > 0) {
      sent.push(method);
      throw new Error("open proposal expired; request a new quote");
    }
    return call(t, method, params);
  };
  sent = [];
  const events = [];
  try {
    const pos = await open(prepared, {
      onSent: (p) => events.push(`sent ${p.positionId === prepared.prop.positionId ? "prepared" : "new"}`),
      onRestart: () => events.push(`restart, ${W.loadPositions()[prepared.prop.positionId] ? "still" : "no longer"} shown`),
    });
    assert.deepEqual(events, ["sent prepared", "restart, no longer shown", "sent new"]);
    assert.deepEqual(sent, ["open/finalize", "quote", "open/propose", "open/finalize"]);
    assert.equal(pos.status, "open");
    assert.equal(W.loadPositions()[prepared.prop.positionId], undefined);
  } finally {
    wallet.callLp = call;
    assert.equal(lp.handleRpc, real);
  }
});

test("a refused open is not shown as being confirmed", async () => {
  const prepared = await wallet.prepareOpen(10, target, "USD", "short");
  const call = wallet.callLp;
  wallet.callLp = async (t, method, params) => {
    if (method === "open/finalize") throw new Error("the user's signature is missing or invalid");
    if (method === "positions") return { positions: [] };
    return call(t, method, params);
  };
  try {
    await assert.rejects(open(prepared), /missing or invalid/);
  } finally {
    wallet.callLp = call;
  }
  const rec = W.loadPositions()[prepared.prop.positionId];
  assert.equal(rec.status, "pending");
  assert.equal(confirmingKind(rec, Date.now() / 1000), null);
  assert.equal(wallet._coins.size(), 0);
});

test("a prepared close only signs, and is told before Arkade is done", async () => {
  const pos = Object.values(W.loadPositions()).find((p) => p.status === "open");
  const prepared = await wallet.prepareClose(pos.positionId);
  sent = [];
  const events = [];
  onFinalize = () => events.push("final");
  const closed = await wallet.closePosition(pos.positionId, {
    prepared: Promise.resolve(prepared),
    nowSpot: PRICE,
    onSent: (p) => events.push(`sent:${confirmingKind(p, Date.now() / 1000)}`),
  });
  onFinalize = () => {};
  assert.deepEqual(events, ["sent:close", "final"]);
  assert.deepEqual(sent, ["close/finalize", "close/finalize"]);
  assert.equal(closed.status, "closed");
  assert.equal(confirmingKind(closed, Date.now() / 1000), null);
  assert.equal(await wallet.prepareClose(pos.positionId), null, "a closed position is not prepared");
});

test("a close that never reached Arkade leaves nothing behind", async () => {
  const pos = Object.values(W.loadPositions()).find((p) => p.status === "open");
  assert.ok(pos, "an open position to close");
  const call = wallet.callLp;
  wallet.callLp = async (t, method, params) => {
    if (method === "close/finalize") throw new Error("refused");
    return call(t, method, params);
  };
  try {
    await assert.rejects(wallet.closePosition(pos.positionId), /refused/);
  } finally {
    wallet.callLp = call;
  }
  const left = W.loadPositions()[pos.positionId];
  assert.deepEqual([left.status, left.pendingClose, left.checkpointInFlight], ["open", undefined, undefined]);
});

test("a close with an old price, or whose proposal is gone, asks the LP again", async () => {
  const [one, two] = Object.values(W.loadPositions()).filter((p) => p.status === "open");
  let prepared = await wallet.prepareClose(one.positionId);
  sent = [];
  assert.equal((await wallet.closePosition(one.positionId, { prepared, nowSpot: PRICE * 0.95 })).status, "closed");
  assert.equal(sent[0], "close/propose");
  prepared = await wallet.prepareClose(two.positionId);
  const call = wallet.callLp;
  let gone = 2; // the first try and its repeat
  wallet.callLp = async (t, method, params) => {
    if (method === "close/finalize" && gone-- > 0) throw new Error("unknown pending close");
    return call(t, method, params);
  };
  sent = [];
  const events = [];
  const steps = {
    onSent: () => events.push("sent"),
    onRestart: () => {
      const { pendingClose, checkpointInFlight } = W.loadPositions()[two.positionId];
      events.push(pendingClose || checkpointInFlight ? "restart, closing" : "restart, clean");
    },
  };
  try {
    assert.equal((await wallet.closePosition(two.positionId, { prepared, nowSpot: PRICE, ...steps })).status, "closed");
    assert.deepEqual(events, ["sent", "restart, clean", "sent"]);
    // straight to a new proposal: no search for the close that never was
    assert.equal(sent[0], "close/propose");
  } finally {
    wallet.callLp = call;
  }
});

test("opening again takes what the close released, not more, and gets smaller when BTC fell", async () => {
  const quoteFor = (price, coins) => ({
    checkedQuote: async (n) => ({ userCollateralSats: Math.round((n / price) * 1e8) }),
    freeCoins: async () => coins.map((value) => ({ value })),
    wallet: { getAddress: async () => "a", send: async () => assert.fail("no coins are merged") },
  });
  const run = (price, coins, max) => wallet._quoteForCoins.call(quoteFor(price, coins), 100, 1, {}, "USD", "short", max);
  // 100 at 50,000 released 200,000 sats
  assert.equal((await run(50_000, [200_000], 202_000)).notional, 100);
  // 5% lower, nothing else in Spending: smaller, not stuck
  const fell = await run(47_500, [200_000], 202_000);
  assert.ok(fell.notional > 94.9 && fell.notional <= 95, String(fell.notional));
  // the same with a lot in Spending: 1% of it at most
  const rich = await run(47_500, [200_000, 5_000_000], 202_000);
  assert.ok(rich.notional > 95.8 && rich.notional <= 95.95, String(rich.notional));
  assert.ok(Number(rich.q.userCollateralSats) <= 202_000);
  await assert.rejects(run(50_000, [1_000], 202_000), /too little to open again/);
});

// ------------------------------------------------------------------ coins combined before the click
const inDays = (d) => new Date(Date.now() + d * DAY * 1000);
/** The wallet with these coins (value, days left); a send makes one coin of those it was given. */
async function withCoins(list, fn) {
  const real = wallet.wallet;
  const script = hex.encode(userScript.pkScript);
  let mine = list.map(([value, days = 6, extra = {}], i) => ({
    txid: `${i + 1}`.repeat(64), vout: 0, value, script, isSpent: false, virtualStatus: { state: "settled" }, expiresAt: inDays(days), ...extra,
  }));
  const sends = [];
  wallet.wallet = {
    getAddress: async () => "tark1me",
    getVtxos: async () => mine,
    send: async ({ recipients, selectedVtxos, maxChangeFee }) => {
      sends.push({ to: recipients, from: selectedVtxos.map((c) => c.value), held: wallet._coins.size(), maxChangeFee });
      const value = selectedVtxos.reduce((s, c) => s + c.value, 0);
      assert.equal(recipients[0].amount, value, "no change that could be lost");
      mine = [...mine.filter((c) => !selectedVtxos.includes(c)), { ...mine[0], txid: "9".repeat(64), value }];
    },
  };
  try {
    await fn({ sends });
  } finally {
    wallet.wallet = real;
  }
}
const prepareSplit = async () => {
  const asked = [];
  const prepared = await wallet.prepareOpen(10, target, "USD", "short", { onSplit: (s) => asked.push(s) });
  return { asked, prepared };
};

test("an open that needs coins combined says so, and they are combined before the click", async () => {
  await withCoins([[2_000], [9_000], [1_500], [8_500]], async ({ sends }) => {
    const { asked, prepared } = await prepareSplit();
    assert.equal(prepared, null);
    assert.equal(asked.length, 1);
    assert.ok(asked[0].need > 16_000 && asked[0].need < 17_400, `${asked[0].need}`);
    assert.equal(sends.length, 0, "looking at an offer alone sends nothing");
    let told = 0;
    assert.equal(await wallet.combineAhead(asked[0], { onSend: () => told++ }), true);
    assert.equal(told, 1);
    // to oneself, as few coins as possible, only those held, nothing kept by the operator
    assert.deepEqual(sends, [{ to: [{ address: "tark1me", amount: 17_500 }], from: [9_000, 8_500], held: 2, maxChangeFee: 0 }]);
    assert.equal(wallet._coins.size(), 0);
    const again = await prepareSplit();
    assert.ok(again.prepared, "now it can be prepared");
    assert.equal(again.asked.length, 0);
    assert.equal(await wallet.combineAhead(asked[0]), false, "nothing left to do");
    assert.equal(sends.length, 1);
  });
});

test("the app is not told when combining would not help", async () => {
  for (const [why, list, during] of [
    ["not enough in all", [[9_000], [1_000]]],
    ["the combined coin would expire too soon", [[9_000], [9_000, 0.5]]],
    ["a coin carries something else", [[9_000], [9_000, 6, { assets: [{ assetId: "a", amount: 1n }] }]]],
    ["it takes too many coins, each a step more to exit", [[4_000], [4_000], [4_000], [4_000], [4_000]]],
    ["another transaction is running", [[9_000], [9_000]], async (go) => {
      const other = { txid: "ab".repeat(32), vout: 0 };
      wallet._coins.reserve(other);
      await go();
      wallet._coins.release(other);
    }],
    ["the operator takes a fee", [[9_000], [9_000]], async (go) => {
      wallet.info = { ...INFO, fees: { ...INFO.fees, txFeeRate: "1" } };
      await go();
      wallet.info = INFO;
    }],
  ]) {
    await withCoins(list, async ({ sends }) => {
      await (during || ((go) => go()))(async () => {
        assert.deepEqual((await prepareSplit()).asked, [], why);
        assert.equal(await wallet.combineAhead({ need: 17_000, termSecs: DAY }), false, why);
        assert.equal(sends.length, 0, why);
      });
    });
  }
});

test("while this user's own order is out, its coins are not combined for something else", async () => {
  // live 2026-12-30: whoever took the order was refused, "Maker lacks sufficient spendable Arkade VTXO"
  await withCoins([[9_000], [9_000]], async ({ sends }) => {
    const split = { need: 17_000, termSecs: DAY };
    try {
      wallet.activeP2pOrder = { expiresAt: Math.floor(Date.now() / 1000) + 60 };
      assert.deepEqual((await prepareSplit()).asked, []);
      assert.equal(await wallet.combineAhead(split), false);
      assert.equal(sends.length, 0);
      wallet.activeP2pOrder.expiresAt -= 120; // the order has run out
      assert.equal(await wallet.combineAhead(split), true);
    } finally {
      wallet.activeP2pOrder = null;
    }
  });
});

test("a coin that a P2P request takes meanwhile is neither spent nor given back", async () => {
  for (const keep of [true, false]) {
    await withCoins([[9_000], [9_000]], async ({ sends }) => {
      const list = await wallet.wallet.getVtxos();
      wallet.wallet.getAddress = async () => {
        // the request comes in while the coins are being looked up
        wallet._coins.reserve(list[0]);
        if (!keep) wallet._coins.release(list[0]); // done already, so the coin may be spent
        return "tark1me";
      };
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(await wallet.combineAhead({ need: 17_000, termSecs: DAY }), false);
      assert.equal(sends.length, 0);
      assert.equal(wallet._coins.isReserved(list[0]), keep, "the request still holds its coin");
      wallet._coins.release(list[0]);
    });
  }
});

test("a failed combination holds no coins", async () => {
  await new Promise((r) => setTimeout(r, 5));
  await withCoins([[9_000], [9_000]], async () => {
    wallet.wallet.send = async () => {
      throw new Error("Arkade is offline");
    };
    await assert.rejects(wallet.combineAhead({ need: 17_000, termSecs: DAY }), /offline/);
    assert.equal(wallet._coins.size(), 0);
  });
});

test("the app hears that it may be closed once the LP can finish alone, before Arkade is done", async () => {
  const events = [];
  onFinalize = () => events.push("final");
  const onSafeToClose = () => events.push("safe");
  try {
    let lostReply = null;
    onSubmit = () => void events.push("submit");
    const pos = await open(null, {
      onSafeToClose: (opening) => {
        // what the wallet keeps if the app is closed right now
        lostReply = W.loadPositions()[opening.positionId];
        onSafeToClose();
      },
    });
    onSubmit = () => null;
    // an open needs nothing from the app after its one message: safe before Arkade even has it
    assert.deepEqual(events, ["safe", "submit", "final"]);
    assert.equal(lostReply.status, "pending");
    assert.ok(lostReply.exitSuite.refund.user_sig && lostReply.exitSuite.refund.lp_sig, "the signed refund is kept already");
    // the signatures themselves differ each time they are made
    assert.equal(lostReply.exitSuite.refund.tx_hex, pos.exitSuite.refund.tx_hex);

    events.length = 0;
    const steps = [];
    const rolled = await wallet.commitRoll(await wallet.prepareRoll(pos.positionId), {
      onStatus: (text) => steps.push(text),
      onSafeToClose,
    });
    assert.deepEqual(events, ["safe", "final"]);
    assert.equal(rolled.rollCount, 1);
    assert.equal(steps.length, 2);
    for (const text of steps) assert.match(text, /Keep the app open\.$/);

    events.length = 0;
    await wallet.closePosition(pos.positionId, { nowSpot: PRICE, onSafeToClose });
    assert.deepEqual(events, ["safe", "final"]);
  } finally {
    onFinalize = () => {};
  }
});

// The LP stops while submitTx is out, and another instance starts on the same data.
async function openOverRestart(fault) {
  addCoin(crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"), 0, 60_000, hex.encode(userScript.pkScript));
  let faults = 1;
  onSubmit = () => (faults-- > 0 ? fault : null);
  const stored = () => lp.store.read();
  let positionId = null;
  const opening = open(null, { onSafeToClose: (p) => (positionId = p.positionId) });
  while (!positionId) await new Promise((r) => setTimeout(r, 5));
  onSubmit = () => null;
  assert.equal(stored().pendingOpens[positionId].position.positionId, positionId, "written down before Arkade answered");
  assert.equal(stored().positions[positionId], undefined);
  const restarted = await startLp();
  return { positionId, opening, restarted, params: lastParams };
}

for (const [fault, what] of [["lost", "Arkade never got"], ["taken", "Arkade holds as pending"]]) {
  test(`a restarted LP finishes an open that ${what}`, async () => {
    const { positionId, opening, restarted, params } = await openOverRestart(fault);
    try {
      // sent again meanwhile: not "unknown proposal", which would make the app open a second time
      await assert.rejects(restarted.handleRpc("open/finalize", params), /finalize pending/);
      await restarted.retryPendingFinalizes();
      const after = restarted.store.read();
      assert.equal(after.positions[positionId].status, "open");
      assert.deepEqual(after.pendingOpens, {});
      // the app, still waiting for a reply, finds the contract on Arkade
      assert.equal((await opening).status, "open");
    } finally {
      await restarted.close();
    }
  });
}

test("an open that Arkade refuses is not submitted again, and is dropped later", async () => {
  addCoin("ab".repeat(32), 0, 60_000, hex.encode(userScript.pkScript));
  let submits = 0;
  onSubmit = () => (submits++, new Error("VTXO_RECOVERABLE: refused"));
  let positionId = null;
  try {
    await assert.rejects(open(null, { onSafeToClose: (p) => (positionId = p.positionId) }), /refused/);
    const tries = submits;
    assert.match(lp.store.read().pendingOpens[positionId].submitError, /refused/);
    await lp.retryPendingFinalizes();
    assert.equal(submits, tries);
    lp.store.update((d) => void (d.pendingOpens[positionId].at -= 600));
    // does nothing while the LP's own retry of every 30 s runs, which may have read the old time
    for (let i = 0; i < 50 && lp.store.read().pendingOpens[positionId]; i++) {
      await lp.retryPendingFinalizes();
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(submits, tries);
    assert.equal(lp.store.read().pendingOpens[positionId], undefined);
    assert.equal(lp.store.read().positions[positionId], undefined);
  } finally {
    onSubmit = () => null;
  }
});

/** An open whose submit Arkade has taken but not answered yet; `answer()` lets the answer through. */
async function openWithSubmitHeld(coinTxid) {
  addCoin(coinTxid, 0, 60_000, hex.encode(userScript.pkScript));
  let answer = null;
  let held = 1;
  onSubmit = () => (held-- > 0 ? (release) => (answer = release) : null);
  let positionId = null;
  const opening = open(null, { onSafeToClose: (p) => (positionId = p.positionId) });
  while (!answer) await new Promise((r) => setTimeout(r, 5));
  onSubmit = () => null;
  return { positionId, opening, answer };
}

test("an open the app finishes itself while the LP waits for Arkade stays open", async () => {
  const { positionId, opening, answer } = await openWithSubmitHeld("cd".repeat(32));
  assert.equal((await wallet.recoverStuckLock(positionId)).status, "recovered");
  assert.equal(lp.store.read().positions[positionId].status, "open");
  answer();
  assert.equal((await opening).status, "open");
  await new Promise((r) => setTimeout(r, 50));
  const after = lp.store.read();
  assert.equal(after.positions[positionId].status, "open");
  assert.equal(after.pendingOpens[positionId], undefined);
  assert.equal(after.pendingFinalizes[after.positions[positionId].vtxoTxid], undefined);
});

test("finalize/recover of a queued finalize without a position record does not fail", async () => {
  const { positionId, opening } = await openWithSubmitHeld("ef".repeat(32));
  const { arkTxid } = lp.store.read().pendingOpens[positionId];
  lp.store.update((d) => {
    delete d.pendingOpens[positionId];
    queuePendingFinalize(d, arkTxid, { kind: "refund", positionId: undefined, checkpoints: [], patch: {} });
  });
  assert.equal((await wallet.recoverStuckLock(positionId)).status, "recovered");
  assert.equal(lp.store.read().pendingFinalizes[arkTxid], undefined);
  await opening;
});

// ------------------------------------------------------------------------ an LP that does not play fair
const ownCoin = () => addCoin(crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"), 0, 60_000, hex.encode(userScript.pkScript));
/** The wallet with a send that spends the coins given, and what was sent. */
async function withSend(fn) {
  const sends = [];
  const real = wallet.wallet;
  wallet.wallet = {
    ...real,
    getAddress: async () => "tark1me",
    send: async ({ selectedVtxos }) => {
      for (const c of selectedVtxos) Object.assign(c, { isSpent: true, arkTxId: "77".repeat(32) });
      sends.push(...selectedVtxos.map((c) => `${c.txid}:${c.vout}`));
    },
  };
  try {
    await fn(sends);
  } finally {
    wallet.wallet = real;
  }
}
/** `answer(method, params, pass)` stands in for the LP. */
async function withLp(answer, fn) {
  const call = wallet.callLp;
  wallet.callLp = async (t, method, params, opts) => answer(method, params, () => call(t, method, params, opts));
  try {
    await fn();
  } finally {
    wallet.callLp = call;
  }
}
const key = (o) => `${o.txid}:${o.vout}`;
const signed = () => loadSignedCoins().map(key);

test("the coin of a refused open is moved, so the signature the LP kept is worthless", async () => {
  ownCoin();
  let positionId = null;
  await withLp(
    (method, params, pass) => {
      if (method === "open/finalize") {
        positionId = params.positionId;
        throw new Error("no, thank you");
      }
      if (method === "positions") return { positions: [] };
      return pass();
    },
    () => assert.rejects(open(null), /no, thank you/)
  );
  const coin = key(W.loadPositions()[positionId].inputOutpoint);
  assert.ok(signed().includes(coin));
  await withSend(async (sends) => {
    await wallet.voidSignedCoins();
    assert.ok(sends.includes(coin), "sent to itself");
    assert.ok(!signed().includes(coin), "and done with");
  });
});

test("an open that may still finish keeps its coin for ten minutes", async () => {
  ownCoin();
  const coin = { txid: "5".repeat(64), vout: 0 };
  addCoin(coin.txid, 0, 60_000, hex.encode(userScript.pkScript));
  const now = Math.floor(Date.now() / 1000);
  const m = W.loadPositions();
  m.waiting = { positionId: "waiting", status: "pending", pendingSince: now, vtxoTxid: "66".repeat(32), inputOutpoint: coin };
  W.savePositions(m);
  const mine = { ...coin, positionId: "waiting", at: now, owner: wallet.userKey.pubHex, ark: W.getArkUrl() };
  // another account's or server's coin is not this wallet's to move
  for (const other of [{ owner: "ab".repeat(32) }, { ark: "https://elsewhere.example" }]) {
    rememberSignedCoin({ ...mine, ...other });
    assert.ok(!wallet.signedCoinsDue(now + 601).some((c) => c.positionId === "waiting"));
    assert.ok(signed().includes(key(coin)), "and it is kept for its owner");
  }
  rememberSignedCoin(mine);
  await withSend(async (sends) => {
    await wallet.voidSignedCoins(now + 60);
    assert.ok(!sends.includes(key(coin)));
    await wallet.voidSignedCoins(now + 601);
    assert.ok(sends.includes(key(coin)));
  });
  const after = W.loadPositions();
  delete after.waiting;
  W.savePositions(after);
});

test("an LP cannot call an open that Arkade does not have", async () => {
  ownCoin();
  let pos = null;
  await withLp(
    (method, params, pass) => (method === "open/finalize" ? { positionId: params.positionId, status: "open" } : pass()),
    async () => (pos = await open(null))
  );
  assert.equal(pos.status, "pending");
  assert.ok(signed().includes(key(pos.inputOutpoint)), "its coin will be moved");
});

test("a close the LP says it finished is not closed until Arkade shows it", async () => {
  ownCoin();
  const pos = await open(null);
  assert.ok(!wallet.signedCoinsDue().some((c) => c.positionId === pos.positionId), "an open that happened leaves nothing to move");
  wallet.closeConfirmIntervalMs = 1;
  try {
    await withLp(
      // step 2 is answered without finalizing anything
      (method, params, pass) => (method === "close/finalize" && params.signedCkB64 ? {} : pass()),
      () => assert.rejects(wallet.closePosition(pos.positionId, { nowSpot: PRICE }), (e) => e.code === "CHECKPOINT_IN_FLIGHT" && /has not happened/.test(e.message))
    );
  } finally {
    delete wallet.closeConfirmIntervalMs;
  }
  const rec = W.loadPositions()[pos.positionId];
  assert.equal(rec.status, "open");
  assert.equal(rec.checkpointInFlight.kind, "close");
  const soon = rec.checkpointInFlight.startedAt;
  // it failed, so it is shown at once, not after a minute of "confirming"
  assert.equal(stuckStep(rec, soon + 5), "close");
  assert.equal(confirmingKind(rec, soon + 5), null);
  const slow = { ...rec, checkpointInFlight: { ...rec.checkpointInFlight, failed: undefined } };
  assert.equal(stuckStep(slow, soon + 5), null, "a slow one is only being confirmed at first");
  assert.equal(confirmingKind(slow, soon + 5), "close");
  assert.equal(positionSummary({ a: rec }, { nowSecs: soon + 5 }).attention, 1, "the simple view warns too");
  // once the user leaves through Bitcoin, nothing more is signed for the LP
  sent = [];
  W.savePositions({ ...W.loadPositions(), [pos.positionId]: { ...rec, l1Exit: { stage: "unrolling" } } });
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: PRICE }), null);
  assert.deepEqual(sent, []);
  assert.deepEqual(positionsToResume(W.loadPositions(), soon + 600).filter((p) => p.positionId === pos.positionId), []);
  // already on Bitcoin: a transaction Arkade shows later does not overwrite the position
  W.savePositions({ ...W.loadPositions(), [pos.positionId]: { ...rec, onchain: true } });
  addCoin(rec.checkpointInFlight.arkTxid, 0, 1_000, hex.encode(userScript.pkScript));
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: PRICE }), null);
  assert.equal(W.loadPositions()[pos.positionId].status, "open");
  coins.delete(`${rec.checkpointInFlight.arkTxid}:0`);
});

test("a position only the LP knows needs this wallet's signature and its coin", async () => {
  const before = W.loadPositions();
  const mine = Object.values(before).find((p) => p.status === "open" && p.disputeManifest?.user_manifest_sig_hex && !p.checkpointInFlight);
  const key = `${mine.vtxoTxid}:${Number(mine.vtxoVout || 0)}`;
  assert.ok(coins.get(key), "its coin is on Arkade");
  const forget = () => {
    const map = W.loadPositions();
    delete map[mine.positionId];
    W.savePositions(map);
  };
  const sync = async (record) => {
    forget();
    await withLp(() => ({ positions: [record] }), () => wallet.syncPositionsFromLp(target));
    return W.loadPositions();
  };
  const other = "c1".repeat(32);
  addCoin(other, 0, mine.totalCollateralSats, mine.contractPkScriptHex);
  // another coin of the same script and amount, a made-up amount, no signature, another id
  for (const bad of [
    { vtxoTxid: other },
    { totalCollateralSats: mine.totalCollateralSats + 1 },
    { disputeManifest: { ...mine.disputeManifest, user_manifest_sig_hex: undefined } },
    { positionId: "made-up" },
  ]) {
    const after = await sync({ ...mine, ...bad });
    assert.equal(after[bad.positionId || mine.positionId], undefined, JSON.stringify(Object.keys(bad)));
  }
  coins.delete(`${other}:0`);
  const coin = coins.get(key);
  coins.set(key, { ...coin, isSpent: true });
  assert.equal((await sync(mine))[mine.positionId], undefined, "a spent coin is not a position");
  coins.set(key, { ...coin, isSpent: true, isUnrolled: true });
  assert.equal((await sync(mine))[mine.positionId]?.status, "open", "unrolled to Bitcoin, still this wallet's");
  coins.set(key, coin);
  // a true manifest with made-up terms beside it: a close is checked against the signed ones
  const got = (
    await sync({
      ...mine,
      notional: 0.01, notionalUsd: 0.01, carriedInterestUsd: -99, fundingRateBpsPerDay: -50_000,
      exitReserveSats: 1, side: undefined, lpPubHex: "ab".repeat(32), openedAt: 1, autoRoll: true, onchain: true,
    })
  )[mine.positionId];
  const signed = mine.disputeManifest;
  assert.equal(got?.status, "open");
  assert.equal(got.notional, signed.notional_fiat);
  assert.equal(got.carriedInterestUsd, 0);
  assert.equal(got.fundingRateBpsPerDay, signed.funding_rate_bps_per_day);
  assert.equal(got.exitReserveSats, Number(signed.exit_reserve_sats || 0));
  assert.equal(got.side, signed.side);
  assert.equal(got.lpPubHex, signed.lp_pubkey_hex);
  assert.equal(got.openedAt, signed.opened_at);
  assert.equal(got.autoRoll, undefined);
  assert.equal(got.onchain, undefined);
  W.savePositions(before);
});

test("an LP that wants both signatures at once gets none", async () => {
  // any position still open and not half way
  const pos = Object.values(W.loadPositions()).find((p) => p.status === "open" && !p.checkpointInFlight);
  sent = [];
  await withLp(
    async (method, params, pass) => ({ ...(await pass()), checkpointTwoStep: false }),
    () => assert.rejects(wallet.closePosition(pos.positionId, { nowSpot: PRICE }), /Nothing was signed/)
  );
  assert.deepEqual(sent, ["close/propose"]);
  const rec = W.loadPositions()[pos.positionId];
  assert.equal(rec.pendingClose, undefined);
  assert.equal(rec.checkpointInFlight, undefined);
});
