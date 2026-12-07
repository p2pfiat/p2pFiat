/**
 * The kormir wire format as a live Nostracle publishes it (rust-dlc: TLV-wrapped oracle event,
 * BigSize-prefixed strings). The fixture is a real kind 88 + kind 89 pair for slot
 * 2026-12-07 16:50 UTC (btcusd-1796662200), captured from relay.primal.net.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseKormirAnnouncement,
  parseKormirAttestation,
  verifySlotAttestationProof,
} from "../web/src/nostracle-client.js";
import { parseKormirAttestationBrowser } from "../web/src/live-spot.js";
import { parseKormirAnnouncement as lpParseAnnouncement } from "../src/nostracle-client.mjs";

const fx = JSON.parse(readFileSync(new URL("./fixtures/nostracle-slot-1796662200.json", import.meta.url), "utf8"));
const ORACLE = "32bf77878296c74d4ec5740a572b748c0a758d875aaf4429ccd268c1339b9e2a";

test("a live Nostracle announcement parses", () => {
  const ann = parseKormirAnnouncement(fx.announcement.content);
  assert.equal(ann.eventId, "btcusd-1796662200");
  assert.equal(ann.maturityEpoch, 1796662200);
  assert.equal(ann.oraclePubkeyHex, ORACLE);
  assert.equal(ann.unit, "USD");
  assert.equal(ann.base, 2);
  assert.equal(ann.numDigits, 20);
  assert.equal(ann.noncesHex.length, 20);
  assert.deepEqual(lpParseAnnouncement(fx.announcement.content), ann);
});

test("a live Nostracle attestation parses in the app and the spot feed", () => {
  const att = parseKormirAttestation(fx.attestation.content);
  assert.equal(att.eventId, "btcusd-1796662200");
  assert.equal(att.oraclePubkeyHex, ORACLE);
  assert.equal(att.signaturesHex.length, 20);
  assert.equal(att.outcomes.length, 20);
  assert.ok(att.outcomes.every((b) => b === "0" || b === "1"));
  assert.deepEqual(parseKormirAttestationBrowser(fx.attestation.content), att);
});

test("a live Nostracle slot proof verifies and yields a plausible price", () => {
  const v = verifySlotAttestationProof({
    announcementEvent: fx.announcement,
    attestationEvent: fx.attestation,
    expectedEventId: "btcusd-1796662200",
    expectedSlotEpoch: 1796662200,
    allowedOracles: new Set([ORACLE]),
  });
  assert.equal(v.oraclePubkeyHex, ORACLE);
  assert.ok(v.price > 10_000 && v.price < 1_000_000, `price ${v.price}`);
});

test("a tampered attestation outcome is refused", () => {
  const bytes = Buffer.from(fx.attestation.content, "base64");
  bytes[bytes.length - 1] ^= 1; // flip the last outcome digit
  const att = { ...fx.attestation, content: bytes.toString("base64") };
  assert.throws(() =>
    verifySlotAttestationProof({
      announcementEvent: fx.announcement,
      attestationEvent: att,
      expectedEventId: "btcusd-1796662200",
      expectedSlotEpoch: 1796662200,
    })
  );
});
