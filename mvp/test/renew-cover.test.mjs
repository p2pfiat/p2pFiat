/** Renewing the protection of a stable position after a fall of BTC (`web/src/renew-cover.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEARER_COVER_LIMITS, RENEW_COVER_LIMITS, agreedCoverLimits, canTopUp, confirmedCoverLimits, coverConfirmText, coverCostBps, coverFallPct, coverRecord, coverRenewalDue, coverRenewalText, coverAmount, coverMaxSats, dearerCoverText, firstQuote, pickCoverOffer, pickDearerOffer, renewCover, resumeCover, topUpFirst,
} from "../web/src/renew-cover.js";
import { loadFiatSend, pendingKind, saveFiatSend } from "../web/src/fiat-send.js";
import { userEquitySats } from "../web/src/settle-check.js";

const SATS = Math.round((100 / 60_000) * 1e8);
const pos = (extra = {}) => ({
  positionId: "a", status: "open", side: "short", currency: "USD", notional: 100, openSpotPrice: 60_000, openedAt: 0,
  userCollateralSats: SATS, lpCollateralSats: SATS, totalCollateralSats: 2 * SATS, fundingRateBpsPerDay: 1, termSecs: 86_400, lpPubkey: "lp", ...extra,
});

test("due at 25% below the price at which both sides had the same reserve", () => {
  assert.ok(Math.abs(coverFallPct(pos(), 60_000)) < 0.2);
  assert.equal(coverRenewalDue(pos(), 45_200), false);
  assert.equal(coverRenewalDue(pos(), 44_900), true);
  // a roll at 48,000 sets a new opening price but adds no collateral: still counted from 60,000
  assert.equal(coverRenewalDue(pos({ openSpotPrice: 48_000 }), 44_900), true);
  // a small position too: the 350 sats that Arkade needs at least do not count as a fall
  const small = pos({ notional: 1, userCollateralSats: 1000, lpCollateralSats: 1000, totalCollateralSats: 2000, openSpotPrice: 100_000 });
  assert.ok(Math.abs(coverFallPct(small, 100_000)) < 0.01);
  // opened again at 45,000 with full reserves: not due until 33,750
  const fresh = Math.round((100 / 45_000) * 1e8);
  const renewed = pos({ openSpotPrice: 45_000, userCollateralSats: fresh, lpCollateralSats: fresh, totalCollateralSats: 2 * fresh });
  assert.equal(coverRenewalDue(renewed, 44_900), false);
  assert.equal(coverRenewalDue(renewed, 33_600), true);
});

test("only an open stable position that can be closed together", () => {
  for (const extra of [{ side: "long" }, { status: "closed" }, { status: "pending" }, { onchain: true }, { pendingDispute: {} }, { totalCollateralSats: 0 }]) {
    assert.equal(coverRenewalDue(pos(extra), 40_000), false, JSON.stringify(extra));
  }
  assert.equal(coverRenewalDue(pos(), 0), false);
});

test("the text and the reserve that comes back", () => {
  assert.match(coverRenewalText(pos(), 45_000), /fell 2[45]%.*down to \$30,0\d\d \(33% below now\)/);
  assert.match(coverRenewalText(pos(), 29_000), /no longer covers your full amount/);
  // closing at 45,000 releases what the new position needs, to a few sats
  const released = userEquitySats(pos(), 45_000, 0);
  assert.ok(Math.abs(released - Math.round((100 / 45_000) * 1e8)) <= 2);
});

const pk = (c) => c.repeat(64);
const quorum = (a, b) => ({ threshold: 2, oracles: [{ pubkey: pk(a) }, { pubkey: pk(b) }] });
const approved = [{ pubkey: pk("a") }, { pubkey: pk("b") }];
const offer = (offerKey, extra = {}) => ({
  offerKey, makerType: "lp", canFill: true, pofVerified: true, spreadBps: 1, fundingRateBpsPerDay: 1, oracleQuorum: quorum("a", "b"), termSecs: 30 * 86_400, longLock: true, ...extra,
});

test("the offer: the best LP within the limits, with known oracles and proven funds", () => {
  const pick = (offers, opts = {}) => pickCoverOffer(offers, { pos: pos(), approved, ...opts })?.offerKey ?? null;
  const bad = [
    offer("user", { makerType: "p2p" }), offer("empty", { canFill: false }), offer("unproven", { pofVerified: false }),
    offer("dear", { spreadBps: 51 }), offer("negative", { fundingRateBpsPerDay: -0.1 }), offer("oracles", { oracleQuorum: quorum("a", "c") }),
  ];
  assert.equal(pick(bad), null);
  assert.equal(pick([...bad, offer("x"), offer("y")]), "x");
  assert.equal(pick([offer("x"), offer("y")], { offerKey: "y" }), "y", "the one the user saw");
  assert.equal(pick([offer("x"), offer("y", { canFill: false })], { offerKey: "y" }), "x", "unless it is gone");
  assert.equal(pick([offer("x"), offer("y")], { offerKey: "x", failed: new Set(["x"]) }), "y", "or just failed");
  assert.equal(pick([offer("x")], { offerKey: "x", failed: new Set(["x"]) }), "x", "unless it is the only one");
  // a renewal left half done before every long was locked can still name an offer without a lock
  const free = offer("free", { longLock: undefined });
  assert.equal(pick([free, offer("x")], { offerKey: "free" }), "x");
  assert.equal(pick([free], { offerKey: "free" }), null, "then it waits for one that locks");
});

test("the offer: always one that locks the long side, for the nearest term", () => {
  const days = (d, extra = {}) => offer(`${d}`, { termSecs: d * 86_400, ...extra });
  const pick = (p, offers = [days(270), days(90), days(30), days(7)]) => pickCoverOffer(offers, { pos: p, approved })?.offerKey ?? null;
  const locked = (d) => pos({ termSecs: d * 86_400, disputeManifest: { manifest_version: 9, side: "short" } });
  assert.equal(pick(pos()), "30", "one that was never locked gets about a month, whatever its term was");
  assert.equal(pick({ currency: "USD" }), "30", "so does a new one");
  assert.equal(pick(locked(90)), "90");
  assert.equal(pick({ ...pos(), lockSecs: 12 * 86_400 }), "7", "the rest of a payment: about what was left");
  for (const p of [pos(), locked(90)]) {
    for (const longLock of [undefined, false, 1]) assert.equal(pick(p, [days(30, { longLock })]), null, "no lock, no position");
  }
  assert.equal(pick(locked(30), [days(30, { longLock: false }), days(270)]), "270");
});

test("an LP that gives no quote: the next one is asked, and each only once", async () => {
  const ask = async (offers, bad, extra = {}) => {
    const failed = new Set();
    const asked = [];
    const run = firstQuote({
      failed, keyOf: (o) => o.offerKey,
      find: async () => pickCoverOffer(offers, { pos: pos(), approved, failed }),
      quote: async (o) => {
        asked.push(o.offerKey);
        if (bad.includes(o.offerKey)) throw Object.assign(new Error(`${o.offerKey} is off`), extra);
        return `quote ${o.offerKey}`;
      },
    });
    const got = await run.then((r) => r && [r.target.offerKey, r.quote], (e) => e.message);
    return [got, asked];
  };
  const own = offer("own", { pubkey: "lp" });
  assert.deepEqual(await ask([offer("x"), own], []), [["own", "quote own"], ["own"]]);
  assert.deepEqual(await ask([offer("x"), own], ["own"]), [["x", "quote x"], ["own", "x"]]);
  assert.deepEqual(await ask([offer("x"), own], ["own", "x"]), ["x is off", ["own", "x"]]);
  assert.deepEqual(await ask([], []), [null, []]);
  // without a price of our own the next LP would fail as well
  assert.deepEqual(await ask([offer("x"), own], ["own"], { noIndependentSpot: true }), ["own is off", ["own"]]);
});

test("opens the whole amount again, or what is left when the price fell through the cover", () => {
  const amount = (releasedSats, spendingSats = 0) =>
    coverAmount({ notional: 100, quote: { userCollateralSats: 100_000 }, releasedSats, spendingSats });
  assert.equal(amount(99_800), 100);
  assert.equal(amount(99_000, 700), 100, "Spending pays the spread");
  assert.equal(amount(99_000), 98.8);
  assert.equal(amount(80_000), 79.84);
  assert.equal(amount(80_000, 1e6), 80.63, "Spending does not make up a loss");
  assert.equal(coverMaxSats(80_000), 80_800, "nor when opening");
  // that amount never needs more sats than there are
  for (const sats of [99_699, 99_000, 80_000, 40_000]) assert.ok(amount(sats) * 1000 <= sats, sats);
  const record = coverRecord(pos(), { amount: 79.84 });
  assert.deepEqual([record.parts, record.close[0].value], [[79.84], 100]);
  assert.throws(() => coverRecord(pos(), { amount: 0.5 }), /too small/);
  // the new position keeps the switches of the old one
  assert.deepEqual([record.from.autoRoll, record.from.autoCover], [false, false]);
  assert.equal(coverRecord(pos({ autoCover: true })).from.autoCover, true);
});

test("the user reads the price, the cover, the yield and the cost first", () => {
  const quote = { fundingRateBpsPerDay: 0.4, openingFeeBps: 1 };
  const show = { fmt: (v) => `$${v.toFixed(2)}`, rate: (b) => `${b} bps`, spot: 45_000, quote };
  const text = coverConfirmText({ pos: pos(), offer: offer("x", { lpName: "LP X", spreadBps: 10, fundingRateBpsPerDay: 0.5 }), ...show });
  assert.match(text, /about \$45,000, with LP X/);
  assert.match(text, /down to about \$22,500, now \$30,0/);
  // with the numbers of the contract, as for the one there is: what Arkade needs at least counts for a dollar
  const sats = Math.round((1 / 45_000) * 1e8);
  const small = { ...quote, userCollateralSats: sats + 44, lpCollateralSats: sats + 44, totalCollateralSats: 2 * sats + 88, exitReserveSats: 44 };
  const same = pos({ notional: 1, totalCollateralSats: small.totalCollateralSats, exitReserveSats: 44 });
  assert.match(coverConfirmText({ pos: same, offer: offer("x"), ...show, quote: small }), /down to about (\$24,4\d\d), now \1/);
  assert.match(text, /0.4 bps, now 1 bps/);
  assert.match(text, /about \$0.11 \(0.11%\)\./, "what is in the price and the opening fee: the user pays both");
  assert.doesNotMatch(text, /not returned/);
  assert.match(text, /The new other side is locked for 30 days; you can close at any time/);
  assert.match(coverConfirmText({ pos: pos(), offer: offer("x", { spreadBps: 0 }), ...show, quote: {} }), /Cost of opening: nothing\./);
  assert.match(coverConfirmText({ pos: pos(), amount: 79.84, offer: offer("x"), ...show }), /about \$79.84 is opened again, not \$100.00/);
  const locked = pos({ disputeManifest: { manifest_version: 9, side: "short" } });
  assert.match(coverConfirmText({ pos: locked, offer: offer("x"), ...show }), /about \$0.02 \(0.02%\). An opening fee you paid before is not returned/);
});

test("only dearer offers: the best of them, for the user to accept", () => {
  const opts = { pos: pos(), approved };
  const pick = (offers, extra = {}) => pickDearerOffer(offers, { ...opts, ...extra })?.offerKey ?? null;
  // the price and the opening fee count together; a fee that the LP pays does not
  const both = offer("both", { spreadBps: 30, openingFeeBps: 30 });
  assert.equal(coverCostBps(both), 60);
  assert.equal(coverCostBps({ ...both, feePayerRole: "lp" }), 30);
  assert.equal(coverCostBps({ ...both, openingFeeBps: -30 }), 30, "a fee below zero hides nothing");
  assert.equal(pick([{ ...both, openingFeeBps: "x" }]), null);
  assert.equal(pickCoverOffer([both], opts), null);
  assert.equal(pick([both]), "both");
  // best first; an offer within the limits is not one of them, and beyond the last limit there is none
  assert.equal(pick([offer("cheap"), offer("negative", { fundingRateBpsPerDay: -2 }), both]), "negative");
  assert.equal(pick([offer("cheap")]), null);
  assert.equal(pick([offer("fee", { spreadBps: 501 }), offer("rate", { fundingRateBpsPerDay: -31 }), offer("none", { fundingRateBpsPerDay: NaN })]), null);
  // the other checks stay
  for (const extra of [{ makerType: "p2p" }, { canFill: false }, { pofVerified: false }, { oracleQuorum: quorum("a", "c") }]) {
    assert.equal(pick([offer("x", { spreadBps: 80, ...extra })]), null, JSON.stringify(extra));
  }
  // beyond what the user agreed to before
  assert.equal(pick([offer("a", { spreadBps: 80 }), offer("b", { spreadBps: 120 })], { limits: { maxFeeBps: 80, minRateBps: 0 } }), "b");
});

test("what the user agrees to is that offer, and no more", () => {
  assert.deepEqual(agreedCoverLimits(offer("x", { spreadBps: 80, openingFeeBps: 10 })), { maxFeeBps: 90, minRateBps: 0 });
  assert.deepEqual(agreedCoverLimits(offer("x", { fundingRateBpsPerDay: -2 })), { maxFeeBps: RENEW_COVER_LIMITS.maxFeeBps, minRateBps: -2 });
  // the quote the user saw counts, also when the offer is worse; the lock's fee is in the quote's spread
  const worse = offer("x", { spreadBps: 100, fundingRateBpsPerDay: -15 });
  assert.deepEqual(confirmedCoverLimits({ spreadBps: 60, openingFeeBps: 5, fundingRateBpsPerDay: -2 }, worse), { maxFeeBps: 65, minRateBps: -2 });
  assert.deepEqual(confirmedCoverLimits({ spreadBps: 20, fundingRateBpsPerDay: 1 }, worse), RENEW_COVER_LIMITS);
  assert.equal(confirmedCoverLimits({ spreadBps: 120, fundingRateBpsPerDay: 1 }, offer("x", { spreadBps: 0, lockFeeBps: 120 })).maxFeeBps, 120);
  // the record of the renewal keeps it for the opening, which can come later
  const limits = agreedCoverLimits(offer("x", { spreadBps: 80 }));
  const from = coverRecord(pos(), { limits }).from;
  assert.deepEqual(from.limits, limits);
  const pick = (o) => pickCoverOffer([o], { pos: from, approved, limits: from.limits })?.offerKey ?? null;
  assert.equal(pick(offer("same", { spreadBps: 80 })), "same");
  assert.equal(pick(offer("dearer", { spreadBps: 81 })), null);
  assert.equal(pick(offer("negative", { fundingRateBpsPerDay: -0.1 })), null);
  assert.equal("limits" in coverRecord(pos()).from, false);
  assert.ok(DEARER_COVER_LIMITS.maxFeeBps > RENEW_COVER_LIMITS.maxFeeBps && DEARER_COVER_LIMITS.minRateBps < 0);
});

test("the user sees what a dearer offer costs, in money and in percent", () => {
  const show = { fmt: (v) => `$${v.toFixed(2)}`, rate: (b) => `${((b * 365) / 100).toFixed(1)}% APR` };
  const dear = offer("x", { spreadBps: 70, openingFeeBps: 10, fundingRateBpsPerDay: -1 });
  assert.equal(
    dearerCoverText({ offer: dear, amount: 100, ...show }),
    "The best offer now costs more than the app accepts by itself: opening about $0.80 (0.8%), yield -3.6% APR (you pay about $0.30 a month)"
  );
  const quote = { spreadBps: 70, openingFeeBps: 10, fundingRateBpsPerDay: -1 };
  const text = coverConfirmText({ pos: pos(), offer: dear, quote, spot: 45_000, dearer: true, ...show });
  assert.match(text, /costs more than usual: there is no offer now with an opening fee of at most 0.5% and a yield of 0% or more.*nothing changes/);
  assert.match(text, /yield: -3.6% APR \(you pay about \$0.30 a month\), now 3.6% APR/);
  assert.match(text, /about \$0.80 \(0.8%\)/);
  assert.doesNotMatch(coverConfirmText({ pos: pos(), offer: dear, quote, spot: 45_000, ...show }), /more than usual/);
});

/** A wallet in memory that notes what happened. */
function fakeWallet(p, fail = {}) {
  const map = { [p.positionId]: { ...p } };
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const log = [];
  return {
    log, map, fail,
    record: () => loadFiatSend("me", storage),
    positions: () => map,
    save: (r) => saveFiatSend("me", r, storage),
    confirmClosed: async (id) => {
      log.push("look");
      if (fail.look) throw new Error("no answer");
      if (fail.wentThrough) map[id].status = "closed";
    },
    close: async (id) => {
      if (fail.close) throw new Error("refused");
      log.push("close");
      if (fail.reply) {
        map[id].pendingClose = { closeTxid: "t" };
        throw new Error("no reply");
      }
      map[id].status = "closed";
    },
    open: async ({ notional, minNotional, tag, from }) => {
      assert.equal(minNotional, 1, "what is left is opened, however much the price moved");
      if (fail.open) throw new Error("no offer");
      log.push(`open ${notional} ${from.offerKey}`);
      return (map.n = pos({ positionId: "n", notional, fiatSendTag: tag }));
    },
  };
}

test("closes, opens the same amount again, and leaves no record", async () => {
  const w = fakeWallet(pos());
  assert.equal(await renewCover(coverRecord(pos(), { offerKey: "x" }), w), 0);
  assert.deepEqual([w.log, w.record(), w.map.a.status, w.map.n.status], [["close", "open 100 x"], null, "closed", "open"]);
});

test("a refused close changes nothing and is not tried again by itself", async () => {
  const w = fakeWallet(pos(), { close: true });
  await assert.rejects(renewCover(coverRecord(pos()), w), /refused/);
  assert.deepEqual([w.log, w.record(), w.map.a.status], [[], null, "open"]);
});

test("closed but not opened: kept and finished later, once", async () => {
  const w = fakeWallet(pos(), { open: true });
  await assert.rejects(renewCover(coverRecord(pos()), w), /no offer/);
  assert.equal(pendingKind(w.record()), "settle");
  w.fail.open = false;
  assert.equal(await resumeCover(w.record(), w), 0);
  assert.deepEqual([w.log, w.record()], [["close", "open 100 null"], null]);
});

/** A renewal whose close was signed and sent, without an answer. */
async function unanswered() {
  const w = fakeWallet(pos(), { reply: true });
  await assert.rejects(renewCover(coverRecord(pos()), w), /no reply/);
  assert.ok(w.record());
  w.fail.reply = false;
  w.log.length = 0;
  return w;
}

test("a close whose reply was lost, and that went through: opened again", async () => {
  const w = await unanswered();
  w.fail.look = true;
  await assert.rejects(resumeCover(w.record(), w), /no answer/);
  assert.ok(w.record(), "not known yet: kept");
  w.fail.look = false;
  w.fail.wentThrough = true;
  await resumeCover(w.record(), w);
  assert.deepEqual([w.log, w.map.n.status, w.record()], [["look", "look", "open 100 null"], "open", null]);
});

test("a later try never closes the position by itself", async () => {
  // the close did not go through after all
  let w = await unanswered();
  assert.equal(await resumeCover(w.record(), w), null);
  assert.deepEqual([w.log, w.record(), w.map.a.status], [["look"], null, "open"]);
  // half done: the check of half-done steps finishes it, or finds that it never happened
  w = await unanswered();
  w.map.a.checkpointInFlight = { arkTxid: "t" };
  await assert.rejects(resumeCover(w.record(), w), /not finished yet/);
  assert.deepEqual([w.log, w.map.a.status, Boolean(w.record())], [[], "open", true]);
  w.map.a = pos();
  assert.equal(await resumeCover(w.record(), w), null);
  assert.deepEqual([w.log, w.record()], [[], null]);
});

test("a position that left through Bitcoin is not opened again with other sats", async () => {
  for (const extra of [{ onchain: true }, { pendingDispute: {} }, { status: "closed", settledOnchain: true }]) {
    const w = await unanswered();
    Object.assign(w.map.a, extra);
    assert.equal(await resumeCover(w.record(), w), null);
    assert.deepEqual([w.log, w.record()], [[], null]);
  }
});

test("the app stopped before the close: nothing happens later without the user", async () => {
  const w = fakeWallet(pos());
  w.save(coverRecord(pos()));
  assert.equal(await resumeCover(w.record(), w), null);
  assert.deepEqual([w.log, w.record(), w.map.a.status], [[], null, "open"]);
});

test("one transaction only with the same long, for the whole amount and without a lock", () => {
  const own = offer("own", { pubkey: "LP", longLock: false });
  assert.equal(canTopUp(pos(), own, 100), true);
  assert.equal(canTopUp(pos(), own, 80), false, "a smaller position is a new one");
  assert.equal(canTopUp(pos(), offer("other", { pubkey: "x", longLock: false }), 100), false);
  assert.equal(canTopUp(pos(), offer("unknown", { longLock: false }), 100), false);
  assert.equal(canTopUp(pos({ lpPubkey: undefined, lpPubHex: "lp" }), own, 100), true);
  assert.equal(canTopUp(pos({ p2p: true }), own, 100), false);
  const locked = pos({ disputeManifest: { manifest_version: 9, side: "short", lp_pubkey_hex: pk("1"), user_pubkey_hex: pk("2"), long_exit_delay_secs: 9, ends_at: 9 } });
  assert.equal(canTopUp(locked, own, 100), false, "the lock would go");
  assert.equal(canTopUp(pos(), offer("own", { pubkey: "lp" }), 100), false, "a lock is a new contract");
  assert.equal(canTopUp(locked, offer("own", { pubkey: "lp", longLock: true }), 100), false, "nor does a locked one get another term");
});

test("at the same terms the long there is comes first, at worse ones not", () => {
  const pick = (own) => pickCoverOffer([offer("best", { pubkey: "x" }), offer("own", { pubkey: "lp", ...own })], { pos: pos(), approved })?.offerKey;
  assert.equal(pick({}), "own");
  assert.equal(pick({ fundingRateBpsPerDay: 0.9 }), "best");
  assert.equal(pick({ spreadBps: 2 }), "best");
  assert.equal(pick({ termSecs: 60 * 86_400 }), "best", "for another term it is another offer");
});

test("without the other side's signature two steps follow, but never on top of a half-done one", async () => {
  const at = (p) => () => ({ a: p });
  const refused = [];
  const topUp = async () => {
    throw new Error("no");
  };
  const fails = (p) => topUpFirst("a", { topUp, positions: at(p), onRefused: (e) => refused.push(e.message) });
  assert.equal(await topUpFirst("a", { topUp: async () => "renewed", positions: at(pos()) }), "renewed");
  assert.equal(await fails(pos()), null);
  assert.deepEqual(refused, ["no"]);
  await assert.rejects(fails(pos({ checkpointInFlight: { arkTxid: "t" } })), /no/);
  await assert.rejects(fails(pos({ status: "closed" })), /no/);
  assert.equal(refused.length, 1);
});

test("the confirmation says that one transaction is tried first, and what happens otherwise", () => {
  const show = { pos: pos(), offer: offer("own"), quote: {}, spot: 45_000, fmt: (v) => `$${v.toFixed(2)}`, rate: (b) => `${b}` };
  assert.match(coverConfirmText({ ...show, oneStep: true }), /First tried in one transaction.*in two steps:\n• Between closing and opening/s);
  assert.doesNotMatch(coverConfirmText(show), /one transaction/);
});
