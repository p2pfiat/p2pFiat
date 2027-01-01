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
  slackOf,
  withFiatSendLock,
  RUNNING_MS,
  UNPAID_AFTER_MS,
} from "../web/src/fiat-send.js";

const pos = (positionId, notional, extra = {}) => ({
  positionId, notional, status: "open", side: "short", currency: "USD", lpPubkey: "lp", termSecs: 86_400, autoRoll: true, ...extra,
});
const plan = (positions, debit, extra = {}) => planFiatSend({ positions, debit, currency: "USD", id: "s", ...extra });
const ids = (p) => p.close.map((x) => x.positionId);

test("only open fiat positions that can be closed cooperatively pay for a send", () => {
  assert.equal(canFundSend(pos("a", 5)), true);
  assert.equal(canFundSend(pos("a", 5, { lpName: "P2P Match", p2p: true })), true);
  for (const extra of [{ status: "pending" }, { status: "closed" }, { side: "long" }, { onchain: true }, { pendingDispute: true }, { disputeBroadcastTxid: "x" }]) {
    assert.equal(canFundSend(pos("a", 5, extra)), false, JSON.stringify(extra));
  }
});

test("the rest of a locked position is locked for about the time that was left", () => {
  const lock = (ends_at) => ({ termSecs: 91 * 86_400, disputeManifest: { manifest_version: 9, side: "short", ends_at, long_exit_delay_secs: 1, user_pubkey_hex: "a", lp_pubkey_hex: "b" } });
  const from = (extra) => plan([pos("a", 20, extra)], 5, { nowSecs: 1_000 }).from;
  assert.equal(from(lock(1_000 + 20 * 86_400)).lockSecs, 20 * 86_400);
  for (const none of [lock(1_000), lock(1), {}]) assert.ok(!("lockSecs" in from(none)), "nothing left, or never locked: the app chooses");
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
  assert.deepEqual(restToOpen(p, p.debit), [6.5]);
  const big = plan([pos("a", 90), pos("b", 80)], 5, { first: "a" });
  assert.deepEqual(restToOpen(big, 5, [{ value: 170 }]), [82.5, 82.5]); // no more than the LPs' 100 each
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
  assert.throws(() => plan([pos("a", 5)], 3.99), /must stay/); // 1.01 leaves no room for the spread
  assert.deepEqual(ids(plan([pos("a", 5)], 3.95)), ["a"]);
  assert.throws(() => plan([pos("a", 5)], 3.95, { margin: 0.05 }), /must stay/); // an uncertain swap fee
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
    record: () => loadFiatSend("me", storage),
    coins: async () => [{ txid: "c", vout: 0 }],
    balance: () => Math.round(Object.values(map).filter((p) => p.status === "open").reduce((s, p) => s + p.notional, 0) * 100) / 100,
    positions: () => map,
    save: (r) => saveFiatSend("me", r, storage),
    close: async (id) => {
      if (fail.close?.includes(id)) throw new Error("LP silent");
      log.push(`close ${id}`);
      map[id].status = "closed";
    },
    open: async ({ notional, minNotional, tag, from }) => {
      if (fail.open) throw new Error("no offer");
      const got = fail.less ? Math.max(minNotional, notional - fail.less) : notional;
      log.push(`open ${got}`);
      return (map[`n${++n}`] = pos(`n${n}`, got, { fiatSendTag: tag, autoRoll: from.autoRoll }));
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
  const boom = async () => { throw Object.assign(new Error("rejected"), { notSent: true }); };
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
  // once it is open, it is the one
  w.map.n.status = "open";
  await settleFiatSend(record, w);
  assert.deepEqual(w.log, []);
});

test("a payment that fails without certainty is never taken as unpaid", async () => {
  for (const spendingCovers of [true, false]) {
    const w = fakeWallet([pos("a", 20)]);
    const err = await sendFromFiat({
      plan: plan([pos("a", 20)], 5), spendingCovers, wallet: w, now: () => 1_000, send: async () => { throw new Error("finalize timed out"); },
    }).catch((e) => e);
    assert.match(err.message, /finalize timed out.*not certain/);
    assert.equal(err.unsure, true);
    const record = w.record();
    assert.deepEqual([record.state, record.coins], ["unsure", [{ txid: "c", vout: 0 }]]);
    assert.deepEqual(w.log, spendingCovers ? [] : ["close a"]); // nothing locked again yet
    assert.equal(pendingKind(record, 1_000), "ask");
    assert.equal(pendingKind(record, 1_000 + UNPAID_AFTER_MS), "check");
    // it had left
    const paid = resolveInterrupted(record, true, w.map);
    await settleFiatSend(paid, w);
    assert.equal(w.balance(), 15);
  }
});

test("not certain which coins can be spent: nothing is paid", async () => {
  const w = { ...fakeWallet([pos("a", 20)]), coins: async () => { throw new Error("not in Spending yet"); } };
  await assert.rejects(
    sendFromFiat({ plan: plan([pos("a", 20)], 5), spendingCovers: false, wallet: w, send: async () => assert.fail("must not pay") }),
    /not in Spending yet/
  );
  assert.deepEqual([w.balance(), w.record()], [20, null]);
});

test("an interrupted send: running, put back, checked or asked", () => {
  const list = [pos("a", 20)];
  const record = { ...plan(list, 5), at: 1_000, coins: [{ txid: "c", vout: 0 }] };
  const kind = (state, age, extra = {}) => pendingKind({ ...record, state, ...extra }, 1_000 + age);
  assert.equal(kind("sending", RUNNING_MS - 1), "running");
  assert.equal(kind("sending", RUNNING_MS), "ask");
  assert.equal(kind("sending", UNPAID_AFTER_MS), "check");
  assert.equal(kind("sending", UNPAID_AFTER_MS, { coins: undefined }), "ask");
  assert.equal(kind("funding", RUNNING_MS - 1), "running");
  assert.equal(kind("funding", RUNNING_MS), "putback"); // the payment had not begun: no question
  assert.equal(kind("sent", 0), "settle");
  assert.equal(pendingKind(null), null);
  assert.deepEqual(resolveInterrupted(record, true, { a: list[0] }).parts, [15]);
  // not paid and nothing closed, or not this wallet's: nothing to do
  assert.equal(resolveInterrupted(record, false, { a: list[0] }), null);
  assert.equal(resolveInterrupted(record, false, {}), null);
  // not paid but already closed: lock it all again
  const again = resolveInterrupted(record, false, { a: { ...list[0], status: "closed" } });
  assert.deepEqual([again.state, again.debit, again.parts], ["sent", 0, [20]]);
});

test("a record belongs to one wallet", async () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  saveFiatSend("me", { ...plan([pos("a", 20)], 5), state: "sent", parts: [15] }, storage);
  assert.equal(loadFiatSend("you", storage), null);
  assert.equal(loadFiatSend(null, storage), null);
  assert.throws(() => saveFiatSend(null, null, storage), /no wallet/);
  // and even then: a position that is not here is not closed, so nothing is opened for it
  const other = fakeWallet([]);
  await assert.rejects(settleFiatSend(loadFiatSend("me", storage), other), /not in this wallet/);
  assert.deepEqual(other.log, []);
});

test("a position in a forced exit, or not settled, is waited for", async () => {
  const record = { ...plan([pos("a", 20)], 5), state: "sent", parts: [15] };
  for (const [extra, why] of [[{ onchain: true }, /forced exit/], [{ pendingDispute: {} }, /forced exit/], [{ status: "pending" }, /is pending/]]) {
    const w = fakeWallet([pos("a", 20, extra)]);
    await assert.rejects(settleFiatSend(structuredClone(record), w), why);
    assert.deepEqual(w.log, []);
  }
});

test("one tab at a time", async () => {
  let held = false;
  const locks = {
    request: async (_name, _opts, cb) => {
      if (held) return cb(null);
      held = true;
      try { return await cb({}); } finally { held = false; }
    },
  };
  const w = fakeWallet([pos("a", 20, { status: "closed" })]);
  const slow = { ...w, open: async (o) => (await new Promise((r) => setTimeout(r, 30)), w.open(o)) };
  const tab = () => withFiatSendLock(() => {
    const record = w.record();
    return record && settleFiatSend(record, slow);
  }, locks);
  w.save({ ...plan([pos("a", 20)], 5), state: "sent", parts: [15] });
  const r = await Promise.allSettled([tab(), tab()]);
  await tab(); // later: already done
  assert.deepEqual(w.log, ["open 15"]);
  assert.match(r[1].reason.message, /Another tab/);
  assert.equal(await withFiatSendLock(() => 7, undefined), 7); // a browser without locks
});

test("too few sats for the spread: a little less is locked, and it is said", async () => {
  assert.deepEqual([slackOf(1.05), slackOf(12.65), slackOf(100)], [0.01, 0.07, 0.5]);
  const w = fakeWallet([pos("a", 20)], { less: 0.02 });
  const r = await sendFromFiat({ plan: plan([pos("a", 20)], 7.35), spendingCovers: false, wallet: w, send: async () => "ok" });
  assert.deepEqual([r.settled, r.short, w.balance()], [true, 0.02, 12.63]);
  const never = fakeWallet([pos("a", 20)], { less: 5 });
  const n = await sendFromFiat({ plan: plan([pos("a", 20)], 7.35), spendingCovers: false, wallet: never, send: async () => "ok" });
  assert.deepEqual([n.short, never.balance()], [0.07, 12.58]);
});

test("a rest too small for a position is reported, not lost in silence", async () => {
  const w = fakeWallet([pos("a", 6)]);
  const r = await sendFromFiat({ plan: plan([pos("a", 6)], 4.9), spendingCovers: true, wallet: w, send: async () => ({}), debitOf: () => 5.01 });
  assert.deepEqual([r.settled, r.inSpending, w.balance()], [true, 0.99, 0]);
});
