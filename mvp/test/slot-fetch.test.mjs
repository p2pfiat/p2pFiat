/**
 * `fetchSlotAttestationProofs` against a fake relay that honours REQ filters like a real one
 * (newest first, `limit`). The slot's announcement is buried under newer announcements, as on a
 * live relay where Nostracles announce days ahead.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fetchSlotAttestationProofs } from "../web/src/nostracle-client.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/nostracle-slot-1796662200.json", import.meta.url), "utf8"));
const ORACLE = fx.announcement.pubkey;
const SLOT = 1796662200;

function matches(ev, f) {
  if (f.ids && !f.ids.includes(ev.id)) return false;
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.since != null && ev.created_at < f.since) return false;
  if (f.until != null && ev.created_at > f.until) return false;
  return true;
}

function installFakeRelay(events) {
  const prev = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const [, sub, f] = JSON.parse(raw);
      const hits = events
        .filter((e) => matches(e, f))
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, f.limit ?? Infinity);
      setTimeout(() => {
        for (const e of hits) this.onmessage?.({ data: JSON.stringify(["EVENT", sub, e]) });
        this.onmessage?.({ data: JSON.stringify(["EOSE", sub]) });
      }, 0);
    }
    close() {}
  };
  return () => {
    globalThis.WebSocket = prev;
  };
}

// Newer announcements from the same oracle (content does not matter: they are never asked for).
const decoys = Array.from({ length: 300 }, (_, i) => ({
  id: (i + 1).toString(16).padStart(64, "0"),
  pubkey: ORACLE,
  kind: 88,
  created_at: fx.announcement.created_at + 60 + i,
  tags: [],
  content: "",
  sig: "00",
}));

test("a slot's price is found even when its announcement is older than the newest announcements", async () => {
  const restore = installFakeRelay([fx.announcement, fx.attestation, ...decoys]);
  try {
    const r = await fetchSlotAttestationProofs({
      oraclePubsHex: [ORACLE],
      currency: "USD",
      slotEpoch: SLOT,
      relays: ["wss://fake.relay"],
      timeoutMs: 1000,
    });
    assert.equal(r.proofs.length, 1);
    assert.ok(r.pricesByOracle.get(ORACLE) > 10_000);
  } finally {
    restore();
  }
});

test("an attestation for another slot or another oracle is not counted", async () => {
  const restore = installFakeRelay([fx.announcement, fx.attestation]);
  try {
    const other = await fetchSlotAttestationProofs({
      oraclePubsHex: [ORACLE],
      currency: "USD",
      slotEpoch: SLOT + 600,
      relays: ["wss://fake.relay"],
      timeoutMs: 1000,
    });
    assert.equal(other.proofs.length, 0);
    const stranger = await fetchSlotAttestationProofs({
      oraclePubsHex: ["11".repeat(32)],
      currency: "USD",
      slotEpoch: SLOT,
      relays: ["wss://fake.relay"],
      timeoutMs: 1000,
    });
    assert.equal(stranger.proofs.length, 0);
  } finally {
    restore();
  }
});
