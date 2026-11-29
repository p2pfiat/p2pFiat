/**
 * Unit tests for:
 * 1. LP Nostr kind:1 lifecycle status notes (createSignedStatusNote + verifyLpStatusNote)
 * 2. Rollover status hints (formatRollReason): 1h term display, relative warning window,
 *    same-term yield comparison, and preserving remaining time alongside higher-yield hints.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomEvenKey } from "../src/crypto.mjs";
import { createSignedStatusNote } from "../src/offerbook.mjs";
import { verifyLpStatusNote } from "../web/src/offerbook.js";
import { formatRollReason } from "../web/src/autoroll.js";

test("createSignedStatusNote & verifyLpStatusNote verify authentic kind:1 status notes and reject tampering", () => {
  const lpKey = randomEvenKey();
  const otherKey = randomEvenKey();
  const now = 1_800_000_000;

  const note = createSignedStatusNote(lpKey, "🟠 LP-Home shutting down for maintenance #p2pfiat", {
    status: "maintenance",
    createdAt: now,
  });
  assert.equal(note.kind, 1);
  const verified = verifyLpStatusNote(note, lpKey.pubHex);
  assert.ok(verified);
  assert.equal(verified.status, "maintenance");
  assert.equal(verified.createdAt, now);
  assert.match(verified.content, /maintenance/);

  // Wrong expected author rejected
  assert.equal(verifyLpStatusNote(note, otherKey.pubHex), null);
  // Tampered content rejected
  assert.equal(verifyLpStatusNote({ ...note, content: "tampered" }, lpKey.pubHex), null);
});

test("formatRollReason displays 1h term accurately and uses 25% (15m) warning threshold", () => {
  const lpPk = "aa".repeat(32);
  const now = 1_800_000_000;
  const pos1h = {
    side: "short",
    currency: "USD",
    termSecs: 3600,
    openedAt: now - 600, // 50m left
    fundingRateBpsPerDay: 0.27,
    lpPubkey: lpPk,
  };
  const liveOffers = [
    { pubkey: lpPk, termSecs: 86_400, fundingRateBpsPerDay: 3 }, // 24h tier
    { pubkey: lpPk, termSecs: 3600, fundingRateBpsPerDay: 0.27 }, // matching 1h tier
  ];

  // With 50m left on a 1h position: NOT urgent, shows "extends 1h" (not 24h), and does NOT falsely
  // show "Higher yield available" from the 24h tier.
  const normal = formatRollReason(pos1h, liveOffers, now);
  assert.equal(normal.urgent, false);
  assert.equal(normal.good, false);
  assert.match(normal.text, /Expires in 50m/);
  assert.match(normal.text, /extends 1h/);
  assert.doesNotMatch(normal.text, /24h/);

  // With 10m left (< 15m = 25% of 1h): urgent and says "extend 1h"
  const soon = formatRollReason({ ...pos1h, openedAt: now - 3000 }, liveOffers, now);
  assert.equal(soon.urgent, true);
  assert.match(soon.text, /Expiry approaching \(10m left\) — Roll to extend 1h/);
});

test("formatRollReason preserves remaining time when higher yield / lower funding is available", () => {
  const lpPk = "aa".repeat(32);
  const now = 1_800_000_000;
  const pos24h = {
    side: "short",
    currency: "USD",
    termSecs: 86_400,
    openedAt: now - 4 * 3600, // 20h left
    fundingRateBpsPerDay: 1,
    lpPubkey: lpPk,
  };
  const liveOffers = [{ pubkey: lpPk, termSecs: 86_400, fundingRateBpsPerDay: 3 }];

  const upgrade = formatRollReason(pos24h, liveOffers, now);
  assert.equal(upgrade.good, true);
  assert.equal(upgrade.urgent, false);
  assert.match(upgrade.text, /Expires in 20h 0m/, "remaining time must never be overwritten by yield hint");
  assert.match(upgrade.text, /Higher yield available/);
});
