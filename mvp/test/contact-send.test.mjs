import test from "node:test";
import assert from "node:assert/strict";
import {
  computeCombinedBalance,
  convertContactAmount,
  planCombinedContactSend,
  computeCombinedLnDebit,
} from "../web/src/contact-send.js";

const pos = (id, notional, currency = "USD", extra = {}) => ({
  positionId: id,
  status: "open",
  side: "short",
  notional,
  currency,
  lpPubkey: "lp1",
  ...extra,
});

test("computeCombinedBalance sums Spending + closeable Stable (P2P included) and ignores non-closeable positions", () => {
  const spots = { USD: 60_000, EUR: 50_000 };
  const positions = [
    pos("p1", 10, "USD"),
    pos("p2", 5, "EUR"), // 5 * (60k/50k) = $6.00 USD
    pos("p-closed", 20, "USD", { status: "closed" }),
    pos("p-onchain", 15, "USD", { onchain: true }),
    pos("p-p2p", 12, "USD", { p2p: true }), // closeable with an online P2P peer (cooperative close)
    pos("p-long", 8, "USD", { side: "long" }),
    pos("p-dispute", 9, "USD", { pendingDispute: true }),
  ];

  const bal = computeCombinedBalance({
    availSats: 5_000, // $3.00 at $60k
    positions,
    currency: "USD",
    spots,
  });

  assert.equal(bal.availSats, 5_000);
  assert.equal(bal.stableNotionalFiat, 28);
  // $10 -> floor(16666.66) = 16666; $6 -> 10000; P2P $12 -> 20000 => 46666 sats
  assert.equal(bal.stableSats, 46_666);
  assert.equal(bal.stableFiat, 27.99);
  assert.equal(bal.maxSats, 51_666);
  assert.equal(bal.maxFiat, 30.99);
});

test("computeCombinedBalance respects userEquitySats when lower or higher than notional", () => {
  const spots = { USD: 60_000 };
  const positions = [pos("p1", 10, "USD")];

  const lower = computeCombinedBalance({
    availSats: 2_000,
    positions,
    currency: "USD",
    spots,
    userEquitySats: () => 15_000, // $9.00 worth of equity
  });
  assert.equal(lower.stableSats, 15_000);
  assert.equal(lower.stableFiat, 9);
  assert.equal(lower.maxSats, 17_000);
  assert.equal(lower.maxFiat, 10.2);

  const higher = computeCombinedBalance({
    availSats: 2_000,
    positions,
    currency: "USD",
    spots,
    userEquitySats: () => 20_000, // $12.00 worth of equity, capped to notional $10.00 for stableFiat
  });
  assert.equal(higher.stableSats, 20_000);
  assert.equal(higher.stableFiat, 10);
  assert.equal(higher.maxSats, 22_000);
  assert.equal(higher.maxFiat, 13.2);
});

test("convertContactAmount converts fiat <-> sats accurately", () => {
  assert.equal(convertContactAmount({ amount: "6.00", fromDenom: "fiat", spot: 60_000 }), "10000");
  assert.equal(convertContactAmount({ amount: 10_000, fromDenom: "sats", spot: 60_000 }), "6.00");
  assert.equal(convertContactAmount({ amount: "", fromDenom: "fiat", spot: 60_000 }), "");
  assert.equal(convertContactAmount({ amount: 1000, fromDenom: "sats", spot: 0 }), "");
});

test("planCombinedContactSend uses Spending only when Spending covers amount", () => {
  const spots = { USD: 60_000 };
  const positions = [pos("p1", 10, "USD")];

  const bySats = planCombinedContactSend({
    rawAmount: "4000",
    denom: "sats",
    availSats: 5_000,
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(bySats.ok, true);
  assert.equal(bySats.source, "spending");
  assert.equal(bySats.payingSats, 4_000);
  assert.equal(bySats.spendingSats, 4_000);
  assert.equal(bySats.stableDebitFiat, 0);
  assert.equal(bySats.fiatPlan, null);

  const byFiat = planCombinedContactSend({
    rawAmount: "2.40",
    denom: "fiat",
    availSats: 5_000, // $3.00
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(byFiat.ok, true);
  assert.equal(byFiat.source, "spending");
  assert.equal(byFiat.payingSats, 4_000);
  assert.equal(byFiat.totalFiat, 2.4);
});

test("planCombinedContactSend handles Stable-only (availSats = 0) in fiat and sats", () => {
  const spots = { USD: 60_000 };
  const positions = [pos("p1", 10, "USD")];

  const res = planCombinedContactSend({
    rawAmount: "6.00",
    denom: "fiat",
    availSats: 0,
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, "combined");
  assert.equal(res.payingSats, 10_000);
  assert.equal(res.spendingSats, 0);
  assert.equal(res.stableDebitFiat, 6);
  assert.deepEqual(res.fiatPlan.close.map((x) => x.positionId), ["p1"]);

  const bySats = planCombinedContactSend({
    rawAmount: "10000",
    denom: "sats",
    availSats: 0,
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(bySats.ok, true);
  assert.equal(bySats.source, "combined");
  assert.equal(bySats.stableDebitFiat, 6);
});

test("planCombinedContactSend combines Spending + Stable when amount exceeds Spending", () => {
  const spots = { USD: 60_000 };
  const positions = [pos("p1", 10, "USD")];
  // Spending = 6,667 sats (~$4.00). Send $10.00 (16,667 sats) => shortfall $6.00 from Stable.
  const res = planCombinedContactSend({
    rawAmount: "10.00",
    denom: "fiat",
    availSats: 6_667,
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, "combined");
  assert.equal(res.payingSats, 16_667);
  assert.equal(res.stableDebitFiat, 6);
  assert.equal(res.spendingSats, 6_667);
  assert.deepEqual(res.fiatPlan.close.map((x) => x.positionId), ["p1"]);
});

test("planCombinedContactSend uses smart MIN_REST fallback to close cleanly when Spending absorbs remainder", () => {
  const spots = { USD: 60_000 };
  const positions = [pos("p1", 10, "USD")];
  // Spending = 6,667 sats ($4.00) + Stable = $10.00. Send $13.50 (22,500 sats).
  // Shortfall = $9.50 leaves $0.50 < MIN_REST (1.05), so naive planFiatSend(9.50) fails,
  // while closing p1 for $10.00 (rest=0) + $3.50 from Spending succeeds cleanly!
  const res = planCombinedContactSend({
    rawAmount: "13.50",
    denom: "fiat",
    availSats: 6_667,
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, "combined");
  assert.equal(res.payingSats, 22_500);
  assert.equal(res.stableDebitFiat, 10);
  assert.equal(res.spendingSats, 5_834);
  assert.deepEqual(res.fiatPlan.close.map((x) => x.positionId), ["p1"]);
});

test("planCombinedContactSend supports isMax across Spending + Stable", () => {
  const spots = { USD: 60_000 };
  const positions = [pos("p1", 10, "USD")];
  const res = planCombinedContactSend({
    isMax: true,
    denom: "fiat",
    availSats: 5_000,
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, "combined");
  assert.equal(res.payingSats, 21_666);
  assert.equal(res.stableDebitFiat, 10);
  assert.equal(res.spendingSats, 5_000);
});

test("planCombinedContactSend rejects zero, negative, dust, over-max, and un-reopenable remainder", () => {
  const spots = { USD: 60_000 };
  const positions = [pos("p1", 10, "USD")];

  for (const bad of ["", "0", "-5", "abc"]) {
    const r = planCombinedContactSend({ rawAmount: bad, denom: "sats", availSats: 5_000, positions, currency: "USD", spots });
    assert.equal(r.ok, false);
  }

  const dust = planCombinedContactSend({ rawAmount: "300", denom: "sats", availSats: 5_000, positions, currency: "USD", spots });
  assert.equal(dust.ok, false);
  assert.match(dust.error, /350/);

  // LN allows amounts below 350 sats if valid
  const lnSmall = planCombinedContactSend({ rawAmount: "100", denom: "sats", availSats: 5_000, positions, currency: "USD", spots, mode: "ln" });
  assert.equal(lnSmall.ok, true);

  const overMax = planCombinedContactSend({ rawAmount: "999999", denom: "sats", availSats: 5_000, positions, currency: "USD", spots });
  assert.equal(overMax.ok, false);
  assert.match(overMax.error, /combined balance/i);

  // $0.20 in Spending + $10 Stable, send $9.50 => shortfall $9.30, maxDebit = $9.50 < $10 => cannot reopen $0.50 < $1.05
  const unreopenable = planCombinedContactSend({
    rawAmount: "9.50",
    denom: "fiat",
    availSats: 333,
    positions,
    currency: "USD",
    spots,
  });
  assert.equal(unreopenable.ok, false);
});

test("computeCombinedLnDebit subtracts Spending sats and clamps to [0.01, maxClosedFiat]", () => {
  assert.equal(
    computeCombinedLnDebit({
      actualPaidSats: 15_000,
      availSats: 5_000,
      spot: 60_000,
      maxClosedFiat: 10,
      fallbackDebit: 6,
    }),
    6
  );
  assert.equal(
    computeCombinedLnDebit({
      actualPaidSats: 30_000,
      availSats: 5_000,
      spot: 60_000,
      maxClosedFiat: 10,
      fallbackDebit: 6,
    }),
    10
  );
  assert.equal(
    computeCombinedLnDebit({
      actualPaidSats: 4_000,
      availSats: 5_000,
      spot: 60_000,
      maxClosedFiat: 10,
      fallbackDebit: 2.5,
    }),
    2.5
  );
});
