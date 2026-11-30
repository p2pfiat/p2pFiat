/** Sending from the USD/EUR wallet (`web/src/fiat-send.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canFundSend,
  loadFiatSend,
  pendingKind,
  planFiatSend,
  resolveInterrupted,
  restToOpen,
  saveFiatSend,
  sendFromFiat,
  settleFiatSend,
} from "../web/src/fiat-send.js";

const pos = (positionId, notional, extra = {}) => ({
  positionId, notional, status: "open", side: "short", currency: "USD", lpPubkey: "lp", termSecs: 86_400, autoRoll: true, ...extra,
});
const plan = (positions, debit, extra = {}) => planFiatSend({ positions, debit, currency: "USD", id: "s", ...extra });
const ids = (p) => p.close.map((x) => x.positionId);

test("only open fiat positions an LP can close pay for a send", () => {
  assert.equal(canFundSend(pos("a", 5)), true);
  for (const extra of [{ status: "pending" }, { status: "closed" }, { side: "long" }, { onchain: true }, { disputeBroadcastTxid: "x" }, { lpName: "P2P Match" }]) {
    assert.equal(canFundSend(pos("a", 5, extra)), false, JSON.stringify(extra));
  }
});

test("an exact position is preferred: nothing to open again", () => {
  const p = plan([pos("a", 20), pos("b", 7.5), pos("c", 5)], 7.5);
  assert.deepEqual(ids(p), ["b"]);
  assert.deepEqual(restToOpen(p, p.debit), []);
});

test("else the most preferred single position that covers it", () => {
  const p = plan([pos("small", 3), pos("low-yield", 20), pos("other", 10)], 8);
  assert.deepEqual(ids(p), ["low-yield"]);
  assert.deepEqual(restToOpen(p, p.debit), [12]);
});

test("else as few positions as possible", () => {
  const p = plan([pos("a", 2), pos("b", 3), pos("c", 10), pos("d", 9)], 15);
  assert.deepEqual(ids(p), ["c", "d"]);
  assert.deepEqual(restToOpen(p, p.debit), [4]);
});

test("a rest too small for a position takes one more along", () => {
  const p = plan([pos("a", 10), pos("b", 6)], 9.5);
  assert.deepEqual(ids(p).sort(), ["a", "b"]);
  // 6.50 stays, in one position no larger than the largest one closed
  assert.deepEqual(restToOpen(p, p.debit), [6.5]);
  const two = plan([pos("a", 10), pos("b", 10)], 9.5);
  assert.deepEqual(restToOpen(two, two.debit), [5.25, 5.25]);
});

test("what stays is exactly the balance minus what was sent, to the cent", () => {
  for (const [notionals, debit] of [[[5.37], 1.01], [[3.33, 3.33, 3.34], 7.77], [[100, 99.99], 0.01], [[2.5, 2.5], 5]]) {
    const list = notionals.map((n, i) => pos(`p${i}`, n));
    const p = plan(list, debit);
    const untouched = list.filter((x) => !ids(p).includes(x.positionId)).reduce((s, x) => s + x.notional, 0);
    const after = untouched + restToOpen(p, p.debit).reduce((s, n) => s + n, 0);
    const before = notionals.reduce((s, n) => s + n, 0);
    assert.equal(Math.round(after * 100), Math.round((before - debit) * 100), JSON.stringify([notionals, debit]));
  }
});

test("refused: more than the wallet holds, or a rest no position can hold", () => {
  assert.throws(() => plan([pos("a", 5)], 5.01), /holds 5.00 USD/);
  assert.throws(() => plan([pos("a", 5)], 4.5), /must stay/);
  assert.throws(() => plan([], 1), /holds 0.00 USD/);
  assert.throws(() => plan([pos("a", 5)], 0), /Enter an amount/);
});

test("the picked position is always used, others only if needed", () => {
  const list = [pos("a", 20), pos("b", 4), pos("c", 10)];
  assert.deepEqual(ids(plan(list, 3, { first: "c" })), ["c"]);
  assert.deepEqual(ids(plan(list, 12, { first: "b" })), ["b", "a"]);
  assert.throws(() => plan(list, 3, { first: "gone" }), /no longer be used/);
});

test("the wallet's own currency goes first; another only when needed", () => {
  const list = [pos("eur", 50, { currency: "EUR" }), pos("usd", 10)];
  const rate = () => 1.1;
  assert.deepEqual(ids(plan(list, 4, { rate })), ["usd"]);
  const p = plan(list, 21, { rate });
  assert.deepEqual(ids(p), ["eur"]);
  assert.equal(p.from.currency, "EUR");
  assert.deepEqual(restToOpen(p, p.debit), [30.91]); // (55 - 21) / 1.1
});

/** A wallet that keeps positions in memory and notes what happened. */
function fakeWallet(list, fail = {}) {
  const map = Object.fromEntries(list.map((p) => [p.positionId, { ...p }]));
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const log = [];
  let n = 0;
  return {
    log, map,
    record: () => loadFiatSend(storage),
    balance: () => Math.round(Object.values(map).filter((p) => p.status === "open").reduce((s, p) => s + p.notional, 0) * 100) / 100,
    positions: () => map,
    save: (r) => saveFiatSend(r, storage),
    close: async (id) => {
      if (fail.close?.includes(id)) throw new Error("LP silent");
      log.push(`close ${id}`);
      map[id].status = "closed";
    },
    open: async ({ notional, tag, from }) => {
      if (fail.open) throw new Error("no offer");
      log.push(`open ${notional}`);
      map[`n${++n}`] = pos(`n${n}`, notional, { fiatSendTag: tag, autoRoll: from.autoRoll });
    },
  };
}

test("paid from Spending first, then closed and locked again", async () => {
  const w = fakeWallet([pos("a", 20)]);
  const r = await sendFromFiat({
    plan: plan([pos("a", 20)], 7.25), spendingCovers: true, wallet: w,
    send: async () => (w.log.push("send"), assert.equal(w.record().state, "sending"), "ok"),
  });
  assert.deepEqual(w.log, ["send", "close a", "open 12.75"]);
  assert.deepEqual([r.settled, r.sent, w.balance(), w.record()], [true, "ok", 12.75, null]);
});

test("without enough Spending the position is closed first", async () => {
  const w = fakeWallet([pos("a", 20)]);
  await sendFromFiat({ plan: plan([pos("a", 20)], 5), spendingCovers: false, wallet: w, send: async () => w.log.push("send") });
  assert.deepEqual(w.log, ["close a", "send", "open 15"]);
  assert.equal(w.balance(), 15);
});

test("what really left decides the new balance (a swap fee)", async () => {
  const w = fakeWallet([pos("a", 20)]);
  const r = await sendFromFiat({
    plan: plan([pos("a", 20)], 5), spendingCovers: true, wallet: w, send: async () => ({ amount: 1 }), debitOf: () => 5.04,
  });
  assert.deepEqual([r.debit, w.balance()], [5.04, 14.96]);
});

test("a payment that fails leaves the balance as it was", async () => {
  const boom = async () => { throw new Error("rejected"); };
  const first = fakeWallet([pos("a", 20)]);
  await assert.rejects(sendFromFiat({ plan: plan([pos("a", 20)], 5), spendingCovers: true, wallet: first, send: boom }), /rejected/);
  assert.deepEqual([first.log, first.balance(), first.record()], [[], 20, null]);
  const funded = fakeWallet([pos("a", 20)]);
  await assert.rejects(sendFromFiat({ plan: plan([pos("a", 20)], 5), spendingCovers: false, wallet: funded, send: boom }), /rejected/);
  assert.deepEqual([funded.log, funded.balance(), funded.record()], [["close a", "open 20"], 20, null]);
});

test("a second close that fails before paying puts the first back", async () => {
  const list = [pos("a", 10), pos("b", 10)];
  const w = fakeWallet(list, { close: ["b"] });
  await assert.rejects(
    sendFromFiat({ plan: plan(list, 15), spendingCovers: false, wallet: w, send: async () => assert.fail("must not pay") }),
    /LP silent/
  );
  assert.deepEqual([w.log, w.balance(), w.record()], [["close a", "open 10"], 20, null]);
});

test("paid but the LP fails: kept, finished later, never twice", async () => {
  const list = [pos("a", 20)];
  const w = fakeWallet(list, { open: true });
  const r = await sendFromFiat({ plan: plan(list, 5), spendingCovers: true, wallet: w, send: async () => "ok" });
  assert.deepEqual([r.settled, r.sent, r.error.message], [false, "ok", "no offer"]);
  const record = w.record();
  assert.deepEqual([pendingKind(record), record.parts], ["settle", [15]]);
  // later it works
  const later = { ...w, open: async ({ notional, tag }) => (w.log.push(`open ${notional}`), (w.map.n = pos("n", notional, { fiatSendTag: tag }))) };
  await settleFiatSend(w.record(), later);
  await settleFiatSend(record, later);
  assert.deepEqual(w.log, ["close a", "open 15"]);
  assert.deepEqual([w.balance(), w.record()], [15, null]);
});

test("a new position still waiting for Arkade is not opened a second time", async () => {
  const w = fakeWallet([pos("a", 20, { status: "closed" }), pos("n", 15, { status: "pending", fiatSendTag: "s:0" })]);
  const record = { ...plan([pos("a", 20)], 5), state: "sent", parts: [15] };
  await assert.rejects(settleFiatSend(record, w), /waits for Arkade/);
  assert.deepEqual(w.log, []);
});

test("an interrupted send asks whether the money left", () => {
  const list = [pos("a", 20)];
  const record = { ...plan(list, 5), state: "sending", parts: [15] };
  assert.equal(pendingKind(record), "ask");
  assert.deepEqual(resolveInterrupted(record, true, { a: list[0] }).parts, [15]);
  // not paid and nothing closed: nothing to do
  assert.equal(resolveInterrupted(record, false, { a: list[0] }), null);
  // not paid but already closed: lock it all again
  const again = resolveInterrupted(record, false, { a: { ...list[0], status: "closed" } });
  assert.deepEqual([again.state, again.debit, again.parts], ["sent", 0, [20]]);
});
