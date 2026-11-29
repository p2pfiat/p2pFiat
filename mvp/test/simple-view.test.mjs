/** The simple wallet view (`web/src/simple-view.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { positionsNeedingAttention, showToFiat, simpleViewHint } from "../web/src/simple-view.js";

test("To USD appears only with Advanced open and bitcoin to lock", () => {
  assert.equal(showToFiat({ advanced: false, spendingSats: 5, vaultSats: 5 }), false);
  assert.equal(showToFiat({ advanced: true, spendingSats: 0, vaultSats: 0 }), false);
  assert.equal(showToFiat({ advanced: true, spendingSats: 1, vaultSats: 0 }), true);
  assert.equal(showToFiat({ advanced: true, spendingSats: 0, vaultSats: 1 }), true);
});

test("positions that need the user are counted", () => {
  const now = 1_795_000_000;
  const open = (extra) => ({ status: "open", openedAt: now - 100, termSecs: 3_600, ...extra });
  const map = {
    ok: open({ positionId: "ok" }),
    expired: open({ positionId: "expired", openedAt: now - 3_600 }),
    rolled: open({ positionId: "rolled", openedAt: now - 9_999, lastRolledAt: now - 10 }),
    blocked: open({ positionId: "blocked" }),
    stuck: { status: "pending", awaitingFinalize: true },
    fresh: { status: "pending" },
    closed: { status: "closed", openedAt: 1 },
  };
  assert.equal(positionsNeedingAttention(map, { nowSecs: now }), 2);
  assert.equal(positionsNeedingAttention(map, { nowSecs: now, blockedIds: ["blocked"], stuckTxs: 1 }), 4);
  assert.equal(positionsNeedingAttention({}, { nowSecs: now }), 0);
  assert.equal(positionsNeedingAttention(undefined, { nowSecs: now }), 0);
});

test("the hint names hidden money and trouble, and is silent otherwise", () => {
  assert.equal(simpleViewHint({}), null);
  assert.deepEqual(simpleViewHint({ spendingSats: 20_000 }), { text: "Spending 20,000 sats", warn: false });
  assert.deepEqual(simpleViewHint({ attention: 1, vaultSats: 5, longs: 2, p2pOrder: true }), {
    text: "⚠ 1 position needs attention · Vault 5 sats · 2 × 2× Long BTC · P2P order live",
    warn: true,
  });
});
