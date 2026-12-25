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
import { createLpServer } from "../src/lp.mjs";
import { OPEN_TTL_MS } from "../src/proposals.mjs";
import { CONFIRM_SECS, confirmingKind } from "../web/src/confirming.js";
import { CLOSE_PREPARED_MAX_AGE_MS, OPEN_PREPARED_MAX_AGE_MS, createPreparer } from "../web/src/prepared.js";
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
const arkade = {
  getInfo: async () => INFO,
  submitTx: async (tx, cks) => {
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
    return { arkTxid: parsed.id, finalArkTx: base64.encode(parsed.toPSBT()), signedCheckpointTxs: signed };
  },
  finalizeTx: async (txid) => {
    onFinalize(txid);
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
const wallet = Object.create(W.BrowserP2pFiatWallet.prototype);
const target = { pubkey: lpKey.pubHex, preferNip17: true, termSecs: DAY };
test("start the LP", async () => {
  lp = await createLpServer({
    enableHttp: false, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-prepared-")), lpName: "t", lpKeyHex: lpKey.privHex, relays: [],
    manifestV7: true, manifestV8: true,
  });
  const lpScript = hex.encode(buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, 2048n).pkScript);
  for (const c of "1234") addCoin(c.repeat(64), 0, 400_000, lpScript);
  lp.wallet.getVtxos = async () => [..."1234"].map((c) => coins.get(`${c.repeat(64)}:0`)).filter((c) => !c.isSpent);
  for (const c of "def") addCoin(c.repeat(64), 0, 60_000, hex.encode(userScript.pkScript));
  const { oracleQuorum } = await lp.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: DAY });
  W.setWatchtowerPubkey(randomEvenKey().pubHex);
  Object.assign(wallet, {
    userKey: W.keyFromHex(user.privHex), serverXOnly: server.pubXOnly, exitDelaySecs: 2048n, info: INFO, userArkScript: userScript,
    arkProvider: arkade, indexerProvider: indexer, _coins: createCoinReservations(), _spotGuard: async () => PRICE,
    _approvedOracles: () => oracleQuorum.oracles.map((o) => ({ pubkey: o.pubkey })),
    checkpointStepRetryMs: [5], cachePositionUnroll: async () => {}, registerWithWatchtower: async () => {},
    wallet: { getVtxos: async () => [...coins.values()].filter((c) => !c.isSpent && c.script === hex.encode(userScript.pkScript)) },
    callLp: async (_t, method, params) => {
      sent.push(method);
      return JSON.parse(JSON.stringify(await lp.handleRpc(method, JSON.parse(JSON.stringify(params)))));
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

// ------------------------------------------------------------------ coins combined before the click
const inDays = (d) => new Date(Date.now() + d * DAY * 1000);
/** The wallet with these coins; a send makes one coin of the amount and one of the rest. */
async function withCoins(list, fn) {
  const real = wallet.wallet;
  const script = hex.encode(userScript.pkScript);
  let mine = list.map(([value, days = 6], i) => ({
    txid: `${i + 1}`.repeat(64), vout: 0, value, script, isSpent: false, virtualStatus: { state: "settled" }, expiresAt: inDays(days),
  }));
  const sends = [];
  let heldDuringSend = 0;
  wallet.wallet = {
    getAddress: async () => "tark1me",
    getVtxos: async () => mine,
    send: async ({ address, amount }) => {
      heldDuringSend = wallet._coins.size();
      sends.push([address, amount]);
      const rest = mine.reduce((s, c) => s + c.value, 0) - amount;
      mine = [amount, rest].filter(Boolean).map((value, vout) => ({ ...mine[0], txid: "9".repeat(64), vout, value }));
    },
  };
  try {
    await fn({ sends, held: () => heldDuringSend });
  } finally {
    wallet.wallet = real;
  }
}

test("an open that needs coins combined says so, and they are combined before the click", async () => {
  await withCoins([[9_000], [8_000], [7_000]], async ({ sends, held }) => {
    const asked = [];
    const prepare = () => wallet.prepareOpen(10, target, "USD", "short", { onSplit: (s) => asked.push(s) });
    assert.equal(await prepare(), null);
    assert.equal(asked.length, 1);
    assert.ok(asked[0].need > 16_000 && asked[0].need < 18_000, `${asked[0].need}`);
    assert.equal(sends.length, 0, "looking at an offer alone sends nothing");
    assert.equal(await wallet.combineAhead(asked[0]), true);
    assert.deepEqual(sends, [["tark1me", Math.ceil(asked[0].need * 1.003)]], "only to oneself");
    assert.equal(held(), 3, "nothing else can pick the coins meanwhile");
    assert.equal(wallet._coins.size(), 0);
    assert.ok(await prepare(), "now it can be prepared");
    assert.equal(asked.length, 1);
    assert.equal(await wallet.combineAhead(asked[0]), false, "nothing left to do");
    assert.equal(sends.length, 1);
  });
});

test("coins are not combined ahead when it does not help or something else uses them", async () => {
  const need = 17_000;
  const termSecs = DAY;
  await withCoins([[9_000], [1_000]], async ({ sends }) => {
    assert.equal(await wallet.combineAhead({ need, termSecs }), false, "not enough in all");
    assert.equal(sends.length, 0);
  });
  await withCoins([[9_000], [9_000, 0.5]], async ({ sends }) => {
    assert.equal(await wallet.combineAhead({ need, termSecs }), false, "the combined coin would expire too soon");
    assert.equal(sends.length, 0);
  });
  await withCoins([[9_000], [9_000]], async ({ sends }) => {
    const other = { txid: "ab".repeat(32), vout: 0 };
    wallet._coins.reserve(other);
    assert.equal(await wallet.combineAhead({ need, termSecs }), false, "another transaction is running");
    wallet._coins.release(other);
    assert.equal(sends.length, 0);
    wallet.wallet.send = async () => {
      throw new Error("Arkade is offline");
    };
    await assert.rejects(wallet.combineAhead({ need, termSecs }), /offline/);
    assert.equal(wallet._coins.size(), 0, "a failure holds no coins");
  });
});
