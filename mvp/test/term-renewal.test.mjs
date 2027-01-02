/** Renewing a stable position before its term ends (`web/src/term-renewal.js`), at the moment the user chose. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RENEW_LEFT, RENEW_LEFT_STEPS, TERM_RETRY, lastRenewLeft, mayRenewTerm, renewLeftNewPositions, renewLeftOf, renewMomentText, setRenewLeftNewPositions,
  termEndOf, termNeedsUser, termOver, termRenewAt, termRenewalDue, termRenewalText, yieldAfterFees, yieldAfterFeesText,
} from "../web/src/term-renewal.js";
import { RENEW_COVER_LIMITS, TERM_LIMITS, coverConfirmText, coverRecord, dearerCoverText, limitsFor, pickCoverOffer, pickDearerOffer, quotedTermLimits } from "../web/src/renew-cover.js";
import { planFiatSend } from "../web/src/fiat-send.js";

const DAY = 86_400;
const START = 1_800_000_000;
const END = START + 30 * DAY;
const pos = (extra = {}) => ({
  positionId: "a", status: "open", side: "short", currency: "USD", notional: 100, openedAt: START, openSpotPrice: 60_000, termSecs: 30 * DAY, fundingRateBpsPerDay: 1.1,
  userCollateralSats: 166_667, lpCollateralSats: 166_667, totalCollateralSats: 333_334, lpPubkey: "lp",
  disputeManifest: { manifest_version: 9, side: "short", opened_at: START, ends_at: END, user_pubkey_hex: "u", lp_pubkey_hex: "l" }, renewLeftPct: 10, ...extra,
});
const pk = (c) => c.repeat(64);
const quorum = { threshold: 2, oracles: [{ pubkey: pk("a") }, { pubkey: pk("b") }] };
/** 30 days at 1.1 bps a day earn 33 bps. */
const offer = (offerKey, extra = {}) => ({
  offerKey, makerType: "lp", canFill: true, pofVerified: true, spreadBps: 16, fundingRateBpsPerDay: 1.1, oracleQuorum: quorum, termSecs: 30 * DAY, longLock: true, ...extra,
});

test("the choice for new positions is kept, from 50% to 1% of the term, or never", () => {
  const map = new Map();
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  assert.equal(renewLeftNewPositions(storage), DEFAULT_RENEW_LEFT);
  assert.deepEqual([RENEW_LEFT_STEPS[0], RENEW_LEFT_STEPS.at(-1)], [50, 1]);
  for (const pct of RENEW_LEFT_STEPS) {
    setRenewLeftNewPositions(pct, storage);
    assert.equal(renewLeftNewPositions(storage), pct);
  }
  setRenewLeftNewPositions(40, storage);
  setRenewLeftNewPositions(0, storage);
  assert.deepEqual([renewLeftNewPositions(storage), lastRenewLeft(storage)], [0, 40], "switched on again it is where it was");
  setRenewLeftNewPositions(99, storage);
  assert.equal(renewLeftNewPositions(storage), 0, "no step of the slider");
  assert.equal(renewLeftNewPositions({ getItem() { throw new Error("blocked"); } }), DEFAULT_RENEW_LEFT);
});

test("a position is due at the chosen part of its term, and stays due after the end", () => {
  const due = (p, at) => termRenewalDue(p, at);
  assert.equal(termRenewAt(pos()), END - 3 * DAY);
  assert.deepEqual([END - 3 * DAY - 1, END - 3 * DAY, END + 9 * DAY].map((t) => due(pos(), t)), [false, true, true]);
  assert.equal(termRenewAt(pos({ renewLeftPct: 50 })), START + 15 * DAY);
  assert.equal(termRenewAt(pos({ renewLeftPct: 1 })), END - 0.3 * DAY);
  assert.deepEqual([END - 1, END].map((t) => termOver(pos(), t)), [false, true]);
});

test("never without the user's choice, for a long, or for a contract that cannot be closed together", () => {
  for (const extra of [{ renewLeftPct: 0 }, { renewLeftPct: undefined }, { renewLeftPct: 99 }, { side: "long" }, { status: "closed" }, { status: "pending" }, { onchain: true }, { pendingDispute: {} }, { disputeManifest: null }]) {
    assert.equal(termRenewalDue(pos(extra), END + DAY), false, JSON.stringify(extra));
  }
  assert.equal(termRenewalDue(null, END), false);
  assert.deepEqual([renewLeftOf(pos({ side: "long" })), termEndOf({}), termOver(pos({ side: "long" }), END)], [0, 0, false]);
});

test("after a try that failed the app waits, longer when the other side refused", () => {
  const at = (kind, ms) => mayRenewTerm({ triedAt: 0, problem: { kind } }, ms);
  assert.equal(mayRenewTerm(undefined, 0), true);
  assert.deepEqual([at("wait", TERM_RETRY.waitMs - 1), at("wait", TERM_RETRY.waitMs)], [false, true]);
  assert.deepEqual([at("refused", TERM_RETRY.waitMs), at("refused", TERM_RETRY.refusedMs)], [false, true]);
});

test("without a tap only an offer whose yield pays its opening fee back", () => {
  const approved = quorum.oracles;
  const pick = (offers, limits = TERM_LIMITS) => pickCoverOffer(offers, { pos: pos(), approved, limits })?.offerKey ?? null;
  assert.equal(pick([offer("good")]), "good");
  assert.equal(pick([offer("even", { spreadBps: 33, fundingRateBpsPerDay: 1.1 })]), "even");
  assert.equal(pick([offer("dear", { spreadBps: 34 })]), null);
  assert.equal(pick([offer("dear", { spreadBps: 34 })], RENEW_COVER_LIMITS), "dear", "after a fall it may cost more than it earns");
  assert.equal(pick([offer("added", { spreadBps: 20, openingFeeBps: 14, feePayerRole: "user" })]), null, "all that opening costs counts");
  // a long term may cost more than 0.5%, when it earns that
  const long = offer("long", { termSecs: 182 * DAY, spreadBps: 100 });
  assert.equal(pick([long]), "long");
  // but never more than 2%, whatever a long term earns
  const year = { termSecs: 365 * DAY, fundingRateBpsPerDay: 1.4 };
  assert.deepEqual([pick([offer("most", { ...year, spreadBps: 200 })]), pick([offer("above", { ...year, spreadBps: 201 })])], ["most", null]);
  assert.equal(pick([offer("pays", { fundingRateBpsPerDay: -0.1, spreadBps: 0 })]), null);
  assert.equal(pick([offer("open", { longLock: false })]), null, "never without the lock");
  // what the user can still accept on a tap
  assert.equal(pickDearerOffer([offer("good"), offer("dear", { spreadBps: 34 })], { pos: pos(), approved, limits: TERM_LIMITS }).offerKey, "dear");
});

test("the limits for the quote of the LP are numbers, and its rate is one of them", () => {
  const { maxFeeBps, minRateBps } = limitsFor(offer("x"), TERM_LIMITS);
  assert.ok(Math.abs(maxFeeBps - 33) < 1e-9 && Math.abs(minRateBps - 1.1) < 1e-5);
  assert.deepEqual(limitsFor(offer("x", { fundingRateBpsPerDay: 0 }), TERM_LIMITS), { maxFeeBps: 0, minRateBps: 0 });
  assert.equal(limitsFor(offer("x"), RENEW_COVER_LIMITS), RENEW_COVER_LIMITS);
  // and they survive a restart of the app
  const record = JSON.parse(JSON.stringify(coverRecord(pos(), { limits: TERM_LIMITS })));
  assert.deepEqual(limitsFor(offer("x"), record.from.limits), limitsFor(offer("x"), TERM_LIMITS));
});

test("when the offer is gone after the close, another may not cost much more than the quote", () => {
  const longer = (spreadBps) => offer("longer", { termSecs: 182 * DAY, spreadBps });
  const pick = (o, limits) => pickCoverOffer([o], { pos: pos(), approved: quorum.oracles, limits })?.offerKey ?? null;
  const after = quotedTermLimits({ spreadBps: 16, fundingRateBpsPerDay: 1.1 }, offer("x"));
  assert.deepEqual([pick(longer(100), TERM_LIMITS), pick(longer(100), after), pick(longer(50), after)], ["longer", null, "longer"]);
  assert.equal(pick(offer("dear", { spreadBps: 34 }), after), null, "its yield must still pay it back");
  assert.equal(quotedTermLimits({ spreadBps: 120 }, longer(120)).maxFeeBps, 120);
  assert.equal(quotedTermLimits({ spreadBps: 400 }, longer(400)).maxFeeBps, 200);
});

test("the choice goes along to the position that is opened again", () => {
  assert.equal(coverRecord(pos({ renewLeftPct: 25 })).from.renewLeftPct, 25);
  assert.equal(coverRecord(pos({ renewLeftPct: 0 })).from.renewLeftPct, 0, "never stays never");
  assert.equal(coverRecord(pos({ renewLeftPct: undefined })).from.renewLeftPct, null, "the choice for new positions");
  assert.equal(planFiatSend({ positions: [pos({ renewLeftPct: 25 })], debit: 10, currency: "USD" }).from.renewLeftPct, 25);
});

test("what is left of the yield follows from the offer and the moment", () => {
  // 33 bps a term for 16 bps: renewed halfway, each half term earns 16.5
  assert.ok(Math.abs(yieldAfterFees(offer("x"), 50) - (0.5 / 15) * 3.65) < 1e-9);
  assert.ok(yieldAfterFees(offer("x"), 1) > yieldAfterFees(offer("x"), 10) && yieldAfterFees(offer("x"), 10) > yieldAfterFees(offer("x"), 50));
  assert.ok(Math.abs(yieldAfterFees(offer("free", { spreadBps: 0 }), 50) - 4.015) < 1e-9, "without a fee the moment does not matter");
  assert.match(yieldAfterFeesText(offer("x"), 10), /30 days, opening fee 0\.16%\) you keep about 1\.9% a year.*changes with the market/);
  assert.match(yieldAfterFeesText(offer("x", { spreadBps: 17 }), 50), /the opening fees cost about 0\.1% a year more than the yield\. That/, "also when it costs money");
  assert.equal(yieldAfterFeesText(null, 10), "");
});

test("the moment in words", () => {
  assert.equal(renewMomentText(10, 30 * DAY), "about 3 days before the end");
  assert.equal(renewMomentText(1, 30 * DAY), "about 7 hours before the end");
  assert.equal(renewMomentText(50, 273 * DAY), "about 137 days before the end");
});

test("the card: silent until it is time, then what the app does and what the user can do", () => {
  const text = (extra, state, at) => termRenewalText(pos(extra), state, at);
  const at = (kind) => ({ triedAt: 0, problem: { kind, text: "LP timeout" } });
  assert.equal(text({}, null, END - 4 * DAY), "");
  assert.equal(text({ renewLeftPct: 0 }, null, END - 1), "");
  assert.match(text({}, null, END - 2 * DAY), /^The app renews this position in a few minutes.*Keep it open/);
  assert.match(text({}, null, END + 1), /^The term has ended: no more yield.*The app renews/);
  assert.match(text({ renewLeftPct: 0 }, null, END + 1), /^The term has ended.*Renew it to lock the other side for a new term\.$/);
  assert.match(text({}, at("wait"), END - DAY), /^Not renewed yet: LP timeout\. The app tries again every 15 minutes/);
  assert.match(text({}, at("refused"), END - DAY), /did not sign along \(LP timeout\), so nothing was closed\. The app tries again every 60 minutes/);
  // a tap before it is time: the app does not try again by itself until then
  for (const [extra, when] of [[{ renewLeftPct: 0 }, END - DAY], [{}, END - 9 * DAY]]) {
    for (const kind of ["refused", "wait", "dearer"]) assert.doesNotMatch(text(extra, at(kind), when), /tries again|keeps looking/, kind);
    assert.match(text(extra, at("refused"), when), /so nothing was closed\.$/);
  }
  assert.match(text({}, at("dearer"), END - DAY), /only when you tap the button; it keeps looking/);
  assert.deepEqual(["wait", "refused", "smaller", "dearer"].map((k) => termNeedsUser(at(k))), [false, true, true, true]);
});

test("a tap shows what a new term comes to before anything happens", () => {
  const args = { pos: pos(), offer: offer("x"), quote: { spreadBps: 16, fundingRateBpsPerDay: 1.1 }, spot: 60_000, fmt: (v) => `$${v}`, rate: (r) => `${r} bps`, term: true };
  assert.match(coverConfirmText(args), /^Lock \$100 for a new term\?[\s\S]*Cost of opening: about \$0\.16 \(0\.16%\)[\s\S]*locked for 30 days/);
  const dear = (quote) => coverConfirmText({ ...args, dearer: true, quote });
  assert.match(dear({ spreadBps: 40, fundingRateBpsPerDay: 1.1 }), /⚠ The best offer now costs more than it yields: opening 0\.4%, yield over its 30 days 0\.33%\. If you do not take it, nothing changes/);
  assert.match(dear({ spreadBps: 250, fundingRateBpsPerDay: 20 }), /costs more than the 2% that the app accepts by itself: opening 2\.5%, yield over its 30 days 6%/);
  // a quote better than its offer
  assert.match(dear({ spreadBps: 10, fundingRateBpsPerDay: 1.1 }), /costs more than the app accepts by itself: opening 0\.1%/);
});

test("the card says why an offer for a new term is too dear", () => {
  const show = { amount: 100, fmt: (v) => `$${v}`, rate: (r) => `${r} bps`, limits: TERM_LIMITS };
  const text = (extra, more = {}) => dearerCoverText({ ...show, offer: offer("x", extra), ...more });
  assert.equal(text({ termSecs: 7 * DAY, spreadBps: 30, fundingRateBpsPerDay: 1.12 }), "The best offer now costs more than it yields: opening 0.3%, yield over its 7 days 0.08% (1.12 bps)");
  assert.equal(text({ termSecs: 7 * DAY, spreadBps: 250, fundingRateBpsPerDay: 50 }), "The best offer now costs more than the 2% that the app accepts by itself: opening 2.5%, yield over its 7 days 3.5% (50 bps)");
  assert.match(text({ spreadBps: 0, fundingRateBpsPerDay: -1 }), /more than it yields: opening 0%, yield over its 30 days -0\.3%/);
  // opening again after the close: held against the quote of before
  const limits = quotedTermLimits({ spreadBps: 16, fundingRateBpsPerDay: 3 }, offer("x"));
  assert.match(text({ spreadBps: 60, fundingRateBpsPerDay: 3 }, { limits }), /more than the 0\.5% that the app accepts by itself: opening 0\.6%/);
  // limits that are not about the yield: as after a fall
  assert.match(text({ spreadBps: 60 }, { limits: RENEW_COVER_LIMITS }), /^The best offer now costs more than the app accepts by itself: opening about/);
  // the card cuts a text after 160 characters
  assert.ok(text({ termSecs: 180 * DAY, spreadBps: 250, fundingRateBpsPerDay: 50.25 }).length <= 160);
});
