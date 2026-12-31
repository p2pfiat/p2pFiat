/** An open position whose contract is on Bitcoin: who can close it when, and a close that waits for a block. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { keyFromHex } from "../src/crypto.mjs";
import { csvMaturityStatus, evaluatePositionExitPolicy } from "../web/src/l1-exit.js";
import { l1CloseLabel, l1CloseTimes, l1PositionText, RESEND_CLOSE_MS } from "../web/src/l1-position.js";
import { partyExitDelaySecs } from "../web/src/long-lock.js";
import { isAutoRollDue } from "../web/src/autoroll.js";
import { planFiatSend } from "../web/src/fiat-send.js";
import { positionSummary, simpleViewHint } from "../web/src/simple-view.js";

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
const { BrowserP2pFiatWallet, loadPositions, savePositions } = await import("../web/src/wallet.js");

const DAY = 86_400;
const MADE = 1_795_000_000; // the coin was made here
const ENDS = MADE + 28 * DAY;
const CHAIN = MADE + 6 * DAY; // and put on Bitcoin here
const EXIT = 7 * DAY; // as on mainnet
const LONG_WAIT = 28 * DAY + 512;
const [USER, LP] = ["11", "22"].map((k) => keyFromHex(k.repeat(32)).pubHex);
const fmt = (ms) => `day ${Math.floor((ms / 1000 - MADE) / DAY)}`;

const position = (side, extra = {}) => ({
  positionId: "p", status: "open", onchain: true, side, userPubHex: USER, lpPubHex: LP, exitDelaySecs: EXIT,
  disputeScriptHex: "cd", exitScriptHex: "cd", contractPkScriptHex: "cd",
  disputeManifest: { manifest_version: 9, side, user_pubkey_hex: USER, lp_pubkey_hex: LP, ends_at: ENDS, long_exit_delay_secs: LONG_WAIT },
  ...extra,
});
const csvAt = (pos, now) =>
  csvMaturityStatus({ confirmed: true, blockTime: CHAIN, tipMedianTime: now, exitDelaySecs: partyExitDelaySecs(pos.disputeManifest, USER, EXIT) });
const look = (pos, now) => {
  const csv = csvAt(pos, now);
  const times = l1CloseTimes(pos, csv, now);
  const policy = evaluatePositionExitPolicy({ pos, csvReady: csv.ready, togetherReady: times.together, csvUnlockAt: csv.unlockAt, tipMedianTime: now - 3_600, nowSecs: now, lpState: "offline" });
  return {
    stage: times.stage,
    withLp: policy.canCoopCloseOnL1 && !policy.togetherWait,
    alone: policy.canForceExitDlc && !policy.requiresCsvWait,
    offered: policy.offerForceExit,
    text: l1PositionText(pos, times, { nowSecs: now, fmt }),
    label: l1CloseLabel(times, fmt),
  };
};

test("the short waits the exit delay, then closes with or without the other side, in the term too", () => {
  const wait = look(position("short"), CHAIN + DAY);
  assert.deepEqual([wait.stage, wait.withLp, wait.alone, wait.offered], ["waiting", false, false, false]);
  assert.match(wait.text, /You can close it from day 13\.$/);
  assert.equal(wait.label, "Close at Spot from day 13");
  const open = look(position("short"), CHAIN + EXIT + 700);
  assert.deepEqual([open.stage, open.withLp, open.alone, open.offered], ["open", true, true, true]);
  assert.match(open.text, /You can close it now\.$/);
});

test("the long: locked in the term; after it at once with the other side, alone when its own wait is over", () => {
  const pos = position("long");
  const locked = look(pos, ENDS - 10);
  assert.deepEqual([locked.stage, locked.withLp, locked.alone, locked.offered], ["locked", false, false, false]);
  assert.match(locked.text, /locked: you can close it from day 28, or from day 34 if the other side does not cooperate/);
  assert.equal(locked.label, "Locked until day 28");
  const after = look(pos, ENDS + 10);
  assert.deepEqual([after.stage, after.withLp, after.alone, after.offered], ["open", true, false, false]);
  assert.match(after.text, /now if the other side cooperates, else from day 34\. The term is over: you pay no more interest/);
  const late = look(pos, CHAIN + LONG_WAIT + 700);
  assert.deepEqual([late.withLp, late.alone, late.offered], [true, true, true]);
  assert.match(late.text, /You can close it now\. The term/);
});

test("button and text agree when the term just ended, though Bitcoin's own clock runs an hour behind", () => {
  const just = look(position("long"), ENDS + 60);
  assert.deepEqual([just.label, just.withLp], ["Close at Spot", true]);
});

test("the time shown is not over while the button still waits for Bitcoin's clock", () => {
  const pos = position("short");
  const now = CHAIN + EXIT + 700; // the delay and its margin are over on the wall, not in the last blocks
  const csv = csvAt(pos, now - 3_600);
  const times = l1CloseTimes(pos, csv, now);
  assert.equal(times.stage, "waiting");
  assert.equal(times.togetherAt, CHAIN + EXIT + 600 + 3_600);
});

test("no refund next to a close that is sent", () => {
  const pos = position("short", { exitSuite: { refund: { tx_hex: "zz", user_sig: "1", lp_sig: "1", refund_height: 1 } }, disputeBroadcastTxid: "ee".repeat(32) });
  const policy = evaluatePositionExitPolicy({ pos, csvReady: true, tipMedianTime: ENDS });
  assert.equal(policy.canBroadcastL1Refund, false);
});

test("an older long is not locked and waits as the short does", () => {
  const pos = position("long", { disputeManifest: { ...position("long").disputeManifest, manifest_version: 8 } });
  assert.equal(look(pos, CHAIN + DAY).stage, "waiting");
  assert.equal(look(pos, CHAIN + EXIT + 700).alone, true);
});

test("unknown, unconfirmed and already sent: nothing to press", () => {
  const pos = position("short");
  assert.equal(l1CloseTimes(pos, null).stage, "checking");
  assert.equal(l1CloseTimes(pos, csvMaturityStatus({ confirmed: false })).stage, "unconfirmed");
  for (const csv of [null, csvMaturityStatus({ confirmed: false })]) {
    assert.match(l1CloseLabel(l1CloseTimes(pos, csv), fmt), /Waiting for a Bitcoin block/);
  }
  const sent = look(position("short", { disputeBroadcastTxid: "ee".repeat(32) }), CHAIN + EXIT + 700);
  assert.deepEqual([sent.stage, sent.withLp, sent.alone, sent.offered], ["closing", false, false, false]);
  assert.match(sent.text, /sent and waits for a Bitcoin block/);
});

test("a contract on Bitcoin never rolls by itself, is not 'refreshing', and is named in the simple view", () => {
  // without a lock: a locked position does not roll at all
  const free = { ...position("short").disputeManifest, manifest_version: 8 };
  const pos = { ...position("short"), disputeManifest: free, autoRoll: true, openedAt: MADE, termSecs: 28 * DAY };
  assert.equal(isAutoRollDue({ ...pos, onchain: false }, ENDS + 1), true);
  assert.equal(isAutoRollDue(pos, ENDS + 1), false);
  assert.deepEqual(positionSummary({ p: pos }, { nowSecs: ENDS - 1, expiringIds: ["p"] }), { attention: 0, refreshing: 0 });
  assert.deepEqual(positionSummary({ p: pos }, { nowSecs: ENDS + 1 }), { attention: 1, refreshing: 0 });
  assert.equal(simpleViewHint({ onBitcoinFiat: "$5.00" }).text, "⛓ $5.00 is on Bitcoin: close it to spend it");
});

test("sending more than what is on Arkade says where the rest is", () => {
  const list = [{ positionId: "a", notional: 5, currency: "USD" }];
  assert.throws(() => planFiatSend({ positions: list, debit: 8, currency: "USD", onBitcoin: 10 }), /can send 5\.00 USD now\. Another 10\.00 USD is on Bitcoin/);
  assert.throws(() => planFiatSend({ positions: list, debit: 8, currency: "USD" }), /holds 5\.00 USD\. Send more/);
});

// ---- a close that is sent and waits for a block

const COIN = "11".repeat(32);
const closeTx = new btc.Transaction({ version: 2, allowUnknownOutputs: true });
closeTx.addOutput({ script: hex.decode("5120" + USER), amount: 1_000n });
closeTx.addInput({ txid: COIN, index: 0, finalScriptWitness: [new Uint8Array(64)] });
const CLOSE = { id: closeTx.id, hex: hex.encode(closeTx.toBytes(true, true)) };

/** The wallet against an explorer where `chain.spend` spends the coin and `chain.post` answers a send. */
function wallet(chain) {
  const w = Object.create(BrowserP2pFiatWallet.prototype);
  Object.assign(w, { esploraUrl: "http://x.test", arkOnline: false, userKey: { pubHex: USER }, exitPayment: { script: hex.decode("5120" + USER) } });
  chain.sent = [];
  globalThis.fetch = async (url, opts) => {
    const reply = (status, body) => ({ ok: status === 200, status, json: async () => body, text: async () => String(body) });
    if (opts?.method === "POST") return chain.sent.push(opts.body), reply(...chain.post);
    if (url.endsWith("/status")) return reply(200, { confirmed: true, block_time: CHAIN });
    if (url.includes("/outspend/")) return reply(200, chain.spend || { spent: false });
    return reply(200, { vout: [{ scriptpubkey: "5120" + USER, value: 1_000 }] });
  };
  savePositions({ p: position("short", { vtxoTxid: COIN, vtxoVout: 0, onchainBlockTime: CHAIN, disputeBroadcastTxid: CLOSE.id, lastDisputeTxHex: CLOSE.hex }) });
  return w;
}

test("a close that dropped off the network is sent again, not too often; one refused for good can be redone", async () => {
  const chain = { post: [200, CLOSE.id] };
  const w = wallet(chain);
  await w.checkOnchainContracts();
  await w.checkOnchainContracts();
  assert.deepEqual(chain.sent, [CLOSE.hex], "once");
  assert.equal(loadPositions().p.disputeBroadcastTxid, CLOSE.id);
  const past = () => w._closeSentAt.set(CLOSE.id, Date.now() - RESEND_CLOSE_MS - 1);
  for (const answer of [[429, "slow down"], [503, "down"], [400, "txn-already-in-mempool"]]) {
    past();
    chain.post = answer;
    await w.checkOnchainContracts();
    assert.equal(loadPositions().p.disputeBroadcastTxid, CLOSE.id, `still ours: ${answer[1]}`);
  }
  past();
  chain.post = [400, "min relay fee not met"];
  assert.equal(await w.checkOnchainContracts(), true);
  let p = loadPositions().p;
  assert.deepEqual([p.status, p.disputeBroadcastTxid, p.refusedCloseTxid], ["open", undefined, CLOSE.id], "closing with the LP is possible again");
  // the Nostracles are locked to this transaction: it goes on being sent, and counts once accepted
  await w.checkOnchainContracts();
  past();
  chain.post = [200, CLOSE.id];
  await w.checkOnchainContracts();
  p = loadPositions().p;
  assert.deepEqual([p.disputeBroadcastTxid, p.refusedCloseTxid], [CLOSE.id, undefined]);
});

test("on the network it is left alone; in a block the position is closed with what was paid", async () => {
  const chain = { post: [400, "txn-already-known"], spend: { spent: true, txid: CLOSE.id, status: { confirmed: false } } };
  const w = wallet(chain);
  await w.checkOnchainContracts();
  assert.equal(chain.sent.length, 0);
  assert.equal(loadPositions().p.disputeBroadcastTxid, CLOSE.id);
  chain.spend.status = { confirmed: true, block_time: CHAIN + 9 };
  await w.checkOnchainContracts();
  const p = loadPositions().p;
  assert.deepEqual([p.status, p.closeTxid, p.userPayoutSats, p.closedAt], ["closed", CLOSE.id, 1_000, CHAIN + 9]);
});

test("closing with the LP is refused for a locked long, and when a close is sent already", async () => {
  const w = wallet({});
  await assert.rejects(w.closePositionOnL1("p"), /already sent/);
  const map = loadPositions();
  Object.assign(map.p, { disputeControlBlockHex: "cd", oracleQuorum: { oracles: [{}] } });
  savePositions(map);
  await assert.rejects(w.forceDisputeExit("p"), /already sent/);
  const ends_at = Math.floor(Date.now() / 1000) + DAY;
  const pos = position("long");
  savePositions({ p: { ...pos, disputeManifest: { ...pos.disputeManifest, ends_at } } });
  await assert.rejects(w.closePositionOnL1("p"), /locked until/);
});
