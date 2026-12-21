// The open modes (strict, next batch, fast): settings, fee split and when to anchor.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_OPEN_MODE,
  anchorNow,
  manualAnchorOffer,
  fastAnchorDue,
  getOpenMode,
  lpOpenModes,
  normalizeOpenMode,
  openModeRefusal,
  pickAnchorFeeCoin,
  pickStrictUserCoin,
  taprootScriptHex,
  openChange,
  planStrictOpen,
  planUserPaidAnchor,
  setOpenMode,
  strictOpenFees,
  strictOpenNeed,
} from "../web/src/open-modes.js";

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const at = (days) => new Date((NOW + days * DAY) * 1000);
const INFO = { fees: { intentFee: { offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0", offchainOutput: "" } } };
const fresh = (value) => ({ value, expiresAt: at(6.9) });
const old = (value) => ({ value, expiresAt: at(3) });
const S = (b) => "5120" + b.repeat(32);

test("the open mode setting: fast by default, unknown values fall back", () => {
  assert.equal(DEFAULT_OPEN_MODE, "fast");
  assert.equal(normalizeOpenMode("FAST"), "fast");
  assert.equal(normalizeOpenMode("bogus"), "fast");
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(getOpenMode(storage), "fast");
  setOpenMode("next-batch", storage);
  assert.equal(getOpenMode(storage), "next-batch");
  assert.equal(getOpenMode({ getItem: () => { throw new Error("blocked"); } }), "fast");
});

test("which modes an LP offers, and the refusal for one it does not", () => {
  assert.deepEqual(lpOpenModes({}), ["fast"]);
  assert.deepEqual(lpOpenModes({ batchAtOpen: true }), ["next-batch", "fast"]);
  assert.deepEqual(lpOpenModes({ openModes: ["fast", "strict", "x"] }), ["strict", "fast"]);
  assert.equal(openModeRefusal("fast", {}), null);
  assert.equal(openModeRefusal("strict", { openModes: ["strict", "next-batch", "fast"] }), null);
  assert.match(openModeRefusal("strict", {}), /does not offer/);
  assert.match(openModeRefusal("next-batch", { openModes: ["strict"] }), /does not offer/);
  assert.match(openModeRefusal("strict", null, { p2p: true }), /P2P maker/);
  assert.equal(openModeRefusal("fast", null, { p2p: true }), null);
});

test("a strict open: the user pays the fee on its coin and on the LP's collateral", () => {
  // both coins fresh: 0.2% of each
  let f = strictOpenFees(INFO, fresh(30_000), fresh(50_000), 11_111);
  assert.equal(f.totalFee, 60 + 100);
  assert.equal(f.userFee, 60 + 23);
  assert.equal(f.lpFee, 160 - 83);
  // the LP spends a coin that is free: its part costs nothing, nor does the user's share of it
  f = strictOpenFees(INFO, fresh(30_000), old(50_000), 11_111);
  assert.deepEqual(f, { totalFee: 60, userFee: 60, lpFee: 0 });
  const plan = planStrictOpen({
    info: INFO, userCoin: fresh(30_000), lpCoin: old(50_000), userCollateralSats: 11_111, lpCollateralSats: 11_111,
    contractScriptHex: S("AA"), userChangeScriptHex: S("bb"), lpChangeScriptHex: S("cc"),
  });
  assert.deepEqual(plan.outputs, [
    { scriptHex: S("aa"), amount: 22_222 },
    { scriptHex: S("bb"), amount: 30_000 - 11_111 - 60 },
    { scriptHex: S("cc"), amount: 50_000 - 11_111 },
  ]);
  assert.equal(plan.feeSats, 60);
  assert.equal(plan.userFeeSats, 60);
});

test("a strict open: change below dust goes to the fee, a short coin is refused", () => {
  const base = { info: INFO, lpCoin: old(11_111), userCollateralSats: 11_111, lpCollateralSats: 11_111, contractScriptHex: S("aa"), userChangeScriptHex: S("bb"), lpChangeScriptHex: S("cc") };
  const plan = planStrictOpen({ ...base, userCoin: old(11_400) });
  assert.deepEqual(plan.outputs, [{ scriptHex: S("aa"), amount: 22_222 }]);
  assert.equal(plan.feeSats, 289);
  assert.equal(plan.userFeeSats, 289);
  assert.throws(() => planStrictOpen({ ...base, userCoin: fresh(11_111) }), /does not cover/);
  assert.throws(() => planStrictOpen({ ...base, userCoin: old(20_000), lpCoin: old(11_000) }), /LP's coin/);
});

test("the coin a strict open needs covers the collateral and its fee", () => {
  const need = strictOpenNeed(INFO, 11_111, 11_111);
  const plan = planStrictOpen({
    info: INFO, userCoin: fresh(need), lpCoin: fresh(50_000), userCollateralSats: 11_111, lpCollateralSats: 11_111,
    contractScriptHex: S("aa"), userChangeScriptHex: S("bb"), lpChangeScriptHex: S("cc"),
  });
  assert.ok(plan.userFeeSats >= 0 && need < 11_111 * 1.01);
  assert.equal(strictOpenNeed({}, 11_111, 11_111), 11_113, "no fee rule: the collateral, and a margin");
});

test("next batch, user-paid: the fee coin pays the fee on the contract coin", () => {
  const contract = fresh(22_222);
  const out = { scriptHex: S("aa"), amount: 22_222 };
  const plan = planUserPaidAnchor(INFO, contract, old(2_000), out, S("BB"));
  assert.equal(plan.feeSats, 45);
  assert.deepEqual(plan.outputs, [out, { scriptHex: S("bb"), amount: 1_955 }]);
  assert.throws(() => planUserPaidAnchor(INFO, contract, old(40), out, S("bb")), /does not cover/);
  // a fresh fee coin costs its own fee too; one free to renew is picked first, then the one that
  // loses least to dust, then the smallest
  const coins = [fresh(5_000), old(10_000), old(3_000), old(100)];
  assert.equal(pickAnchorFeeCoin(INFO, contract, coins, out, S("bb"), NOW).coin.value, 3_000);
  assert.equal(pickAnchorFeeCoin(INFO, contract, [fresh(5_000)], out, S("bb"), NOW).plan.feeSats, 45 + 10);
  assert.equal(pickAnchorFeeCoin(INFO, contract, [old(100)], out, S("bb"), NOW).plan.feeSats, 100, "dust change goes to the fee");
  assert.equal(pickAnchorFeeCoin(INFO, contract, [old(40)], out, S("bb"), NOW), null);
});

test("when a preconfirmed contract coin is anchored, and who pays", () => {
  const pre = (days) => ({ isPreconfirmed: true, expiresAt: at(days) });
  assert.equal(fastAnchorDue(pre(6.9), NOW), false, "not free yet");
  assert.equal(fastAnchorDue(pre(5.9), NOW), true);
  assert.equal(fastAnchorDue(pre(-0.1), NOW), false);
  assert.equal(fastAnchorDue({ expiresAt: at(3) }, NOW), false, "already in a batch");
  const pos = { openMode: "next-batch" };
  assert.deepEqual(anchorNow(pos, pre(6.9), { lpSponsors: true }, NOW), { allowPaid: true, userPays: false, reason: "batch-at-open" });
  assert.deepEqual(anchorNow(pos, pre(6.9), { lpUserPaid: true }, NOW), { allowPaid: true, userPays: true, reason: "batch-at-open" });
  assert.equal(anchorNow(pos, pre(6.9), {}, NOW), null, "an LP that takes no fee coin: wait until free");
  assert.equal(anchorNow({ openMode: "fast" }, pre(6.9), { lpUserPaid: true }, NOW), null);
  assert.deepEqual(anchorNow({ openMode: "fast" }, pre(5.9), {}, NOW), { allowPaid: false, userPays: false, reason: "batch-at-open" });
  // a rolled coin is not a fresh open: anchored only once it is free
  assert.equal(anchorNow({ openMode: "next-batch", rollCount: 1 }, pre(6.9), { lpUserPaid: true }, NOW), null);
  assert.equal(anchorNow(pos, { expiresAt: at(6.9) }, { lpUserPaid: true }, NOW), null);
  // too deep for the watchtower: at once, also after a roll, when the user can pay and the LP takes it
  const deep = (days, steps = 4) => ({ ...pre(days), steps });
  const paid = { allowPaid: true, userPays: true, reason: "batch-at-open" };
  const can = { lpUserPaid: true, protect: true };
  assert.deepEqual(anchorNow({ openMode: "fast" }, deep(6.9), can, NOW), paid);
  assert.deepEqual(anchorNow({ openMode: "fast", rollCount: 2 }, deep(6.9), can, NOW), paid);
  assert.equal(anchorNow({ openMode: "fast" }, deep(6.9, 3), can, NOW), null, "the watchtower can do three steps");
  assert.equal(anchorNow({ openMode: "fast" }, deep(6.9, 0), can, NOW), null, "not known yet");
  assert.equal(anchorNow({ openMode: "fast" }, deep(6.9), { ...can, protect: false }, NOW), null);
  assert.equal(anchorNow({ openMode: "fast" }, deep(6.9), { ...can, lpUserPaid: false }, NOW), null);
  assert.equal(anchorNow({ openMode: "fast" }, deep(-0.1), can, NOW), null);
  assert.equal(anchorNow({ openMode: "fast" }, deep(5.9), can, NOW).allowPaid, false, "free when it can be");
});

test("change goes only to a taproot script", () => {
  assert.equal(taprootScriptHex(S("AB")), S("ab"));
  for (const bad of ["", "51", "0014" + "11".repeat(20), S("ab") + "00"]) assert.throws(() => taprootScriptHex(bad), /taproot/);
  const base = { info: INFO, userCoin: old(30_000), lpCoin: old(50_000), userCollateralSats: 11_111, lpCollateralSats: 11_111, contractScriptHex: S("aa"), userChangeScriptHex: S("bb") };
  assert.throws(() => planStrictOpen({ ...base, lpChangeScriptHex: "" }), /LP's change script/);
  assert.throws(() => planUserPaidAnchor(INFO, fresh(22_222), old(2_000), { scriptHex: S("aa"), amount: 22_222 }, ""), /change script/);
});

test("a strict open spends the user's coin that costs the least fee", () => {
  // a coin free to renew costs nothing, however big; among fresh ones the smallest that covers it
  assert.equal(pickStrictUserCoin(INFO, [fresh(1_000_000), old(500_000), fresh(12_000)], 11_111, 11_111, NOW).value, 500_000);
  assert.equal(pickStrictUserCoin(INFO, [fresh(1_000_000), fresh(12_000)], 11_111, 11_111, NOW).value, 12_000);
  // the coin covers the LP's share of the fee too, whatever coin the LP picks
  assert.equal(pickStrictUserCoin(INFO, [fresh(11_150)], 11_111, 11_111, NOW), null);
  assert.equal(pickStrictUserCoin(INFO, [{ ...old(50_000), isSpent: true }], 11_111, 11_111, NOW), null);
});

test("an instant open never leaves 330 sats or more in the anchor", () => {
  for (const u of [0, 1, 165, 329, 330, 340, 349, 350, 5000])
    for (const l of [0, 1, 165, 329, 330, 340, 349, 350, 5000]) {
      const c = openChange(BigInt(u), BigInt(l));
      const left = BigInt(u + l) - c.user - c.lp;
      assert.ok(left >= 0n && left < 330n, `${u}/${l} leaves ${left}`);
      for (const out of [c.user, c.lp]) assert.ok(out === 0n || out >= 330n);
      if (u >= 330) assert.equal(c.user, BigInt(u)); // the wallet checks this exact amount
    }
  assert.deepEqual(openChange(0n, 340n), { user: 0n, lp: 340n });
  assert.deepEqual(openChange(170n, 170n), { user: 340n, lp: 0n });
});

test("a button to anchor a coin that is too deep for the watchtower, before that is free", () => {
  const deep = (days, steps = 8) => ({ isPreconfirmed: true, expiresAt: at(days), steps });
  const lp = { lpUserPaid: true };
  assert.equal(manualAnchorOffer(deep(6.7), lp, NOW), true);
  assert.equal(manualAnchorOffer(deep(5.9), lp, NOW), false, "free now: the usual renew button shows");
  assert.equal(manualAnchorOffer(deep(6.7, 3), lp, NOW), false, "the watchtower can do three steps");
  assert.equal(manualAnchorOffer(deep(6.7), {}, NOW), false, "the LP takes no fee coin");
  assert.equal(manualAnchorOffer({ ...deep(6.7), isPreconfirmed: false }, lp, NOW), false, "already in a batch");
  assert.equal(manualAnchorOffer({ isPreconfirmed: true, steps: 8 }, lp, NOW), false, "expiry not known");
});
