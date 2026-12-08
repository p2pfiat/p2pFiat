import { test } from "node:test";
import assert from "node:assert/strict";
import { describeV7Fees } from "../web/src/v7-fees.js";

const fmtFiat = (v) => `$${v.toFixed(2)}`;

test("v6 quote shows no contract fee lines", () => {
  assert.deepEqual(describeV7Fees({ spreadBps: 30 }, { notionalFiat: 100, fmtFiat }), []);
  assert.deepEqual(
    describeV7Fees({ openingFeeBps: 0, exitReserveSats: 0, oracleFeeSats: 0 }, { notionalFiat: 100, fmtFiat }),
    [],
  );
});

test("v7 quote lists opening fee, exit reserve and oracle fee", () => {
  const lines = describeV7Fees(
    {
      openingFeeBps: 10,
      openingFeeSats: 111,
      feePayerRole: "user",
      exitReserveBps: 200,
      exitReserveSats: 2_222,
      oracleFeeSats: 500,
      oracleQuorum: { threshold: 2 },
    },
    { notionalFiat: 100, fmtFiat },
  );
  assert.deepEqual(
    lines.map((l) => l.label),
    ["Opening fee", "Exit reserve", "Oracle fee"],
  );
  assert.equal(lines[0].value, "$0.10 (0.10%) · 111 sats");
  assert.match(lines[0].note, /^Paid by you/);
  assert.equal(lines[1].value, "2,222 sats each side (2.00%)");
  assert.equal(lines[2].value, "500 sats × 2 oracles = 1,000 sats");
});

test("LP-paid opening fee says the LP pays", () => {
  const [line] = describeV7Fees({ openingFeeBps: 20, feePayerRole: "lp" }, { notionalFiat: 50, fmtFiat });
  assert.equal(line.value, "$0.10 (0.20%)");
  assert.match(line.note, /^Paid by the LP/);
});
