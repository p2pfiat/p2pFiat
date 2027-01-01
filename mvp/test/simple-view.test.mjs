/** The simple wallet view (`web/src/simple-view.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { positionSummary, positionsNeedingAttention, showToFiat, simpleViewHint } from "../web/src/simple-view.js";

test("To USD appears only with Advanced open and bitcoin to lock", () => {
  assert.equal(showToFiat({ advanced: false, spendingSats: 5, vaultSats: 5 }), false);
  assert.equal(showToFiat({ advanced: true, spendingSats: 0, vaultSats: 0 }), false);
  assert.equal(showToFiat({ advanced: true, spendingSats: 1, vaultSats: 0 }), true);
  assert.equal(showToFiat({ advanced: true, spendingSats: 0, vaultSats: 1 }), true);
});

test("positions that need attention vs routine automatic refresh", () => {
  const now = 1_795_000_000;
  const open = (extra) => ({ status: "open", openedAt: now - 100, termSecs: 3_600, ...extra });
  const map = {
    ok: open({ positionId: "ok" }),
    expiredManual: open({ positionId: "expiredManual", openedAt: now - 3_600 }),
    expiredAuto: open({ positionId: "expiredAuto", openedAt: now - 3_600, renewLeftPct: 10 }),
    expiringCoin: open({ positionId: "expiringCoin" }),
    rolled: open({ positionId: "rolled", openedAt: now - 9_999, lastRolledAt: now - 10 }),
    blocked: open({ positionId: "blocked" }),
    swept: open({ positionId: "swept" }),
    stuck: { status: "pending", awaitingFinalize: true },
    fresh: { status: "pending" },
    closed: { status: "closed", openedAt: 1 },
  };
  assert.deepEqual(
    positionSummary(map, {
      nowSecs: now,
      expiringIds: ["expiringCoin", "blocked"],
      blockedIds: ["blocked"],
      sweptIds: ["swept"],
      stuckTxs: 1,
    }),
    // attention: expiredManual + blocked + swept + stuck + stuckTxs = 5
    // refreshing: expiredAuto + expiringCoin = 2 (blocked is NOT double-counted as refreshing)
    { attention: 5, refreshing: 2 }
  );
  assert.equal(
    positionsNeedingAttention(map, { nowSecs: now, expiringIds: ["expiringCoin"], blockedIds: ["blocked"] }),
    3 // expiredManual + blocked + stuck; expiringCoin + expiredAuto do NOT need attention
  );
  assert.deepEqual(positionSummary({}, { nowSecs: now }), { attention: 0, refreshing: 0 });
  assert.deepEqual(positionSummary(undefined, { nowSecs: now }), { attention: 0, refreshing: 0 });
});

test("the hint separates routine refreshes from problems, and is silent otherwise", () => {
  assert.equal(simpleViewHint({}), null);
  assert.deepEqual(simpleViewHint({ coverFiat: "$10.00" }), { text: "⚠ BTC fell a lot: the protection of $10.00 is halved. Tap here to renew it", warn: true });
  assert.match(simpleViewHint({ coverFiat: "$10.00", coverKind: "auto" }).text, /is halved\. The app renews it; keep it open/);
  assert.match(simpleViewHint({ coverFiat: "$10.00", coverKind: "refused" }).text, /other side does not renew.*Tap here to decide/);
  assert.deepEqual(simpleViewHint({ spendingSats: 20_000, spendingFiat: "$11.89" }), {
    text: "Spending wallet 20,000 sats ≈ $11.89",
    warn: false,
  });
  assert.deepEqual(simpleViewHint({ refreshing: 2 }), {
    text: "↻ 2 positions will refresh",
    warn: false,
  });
  assert.deepEqual(simpleViewHint({ refreshing: 1 }), {
    text: "↻ 1 position will refresh",
    warn: false,
  });
  // without a price there are only sats
  const all = {
    attention: 1,
    refreshing: 2,
    vaultSats: 5,
    longs: 2,
    longSats: 3_000,
    longFiat: "€1.56",
    p2pOrder: true,
  };
  assert.deepEqual(simpleViewHint(all), {
    text: "⚠ 1 position needs attention\n↻ 2 positions will refresh\nVault 5 sats\n2× Long BTC 3,000 sats ≈ €1.56\nP2P order live",
    warn: true,
  });
});
