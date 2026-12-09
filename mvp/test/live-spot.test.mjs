/**
 * Unit tests for progressive GUI spot pricing, kormir kind:89 / kind:1 Nostracle
 * event verification, and streaming public feed bootstrap (`mvp/web/src/live-spot.js`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex, base64 } from "@scure/base";
import { computeEventId } from "../web/src/offerbook.js";
import {
  parseKormirAttestationBrowser,
  parseNostraclePriceEvent,
  createLiveSpotTracker,
  spotLight,
  streamPublicSpotFeeds,
  priceTimeOfEventId,
} from "../web/src/live-spot.js";

const enc = new TextEncoder();

function u16be(n) {
  return Uint8Array.from([(n >> 8) & 0xff, n & 0xff]);
}

function concat(...arrs) {
  const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function makeKeypair(seedByte) {
  const priv = Uint8Array.from({ length: 32 }, (_, i) => ((seedByte + i * 7) % 250) + 1);
  const pub = schnorr.getPublicKey(priv);
  return { priv, pub, pubHex: hex.encode(pub) };
}

function signNostrEvent({ priv, pubHex }, { kind, created_at, tags, content }) {
  const unsigned = {
    pubkey: pubHex,
    created_at,
    kind,
    tags,
    content,
  };
  const id = computeEventId(unsigned);
  const sig = hex.encode(schnorr.sign(hex.decode(id), priv));
  return { ...unsigned, id, sig };
}

function encodeKormirAttestation(eventId, oraclePubBytes, priceInt, digits = 20) {
  const evIdBytes = enc.encode(eventId);
  const bits = priceInt.toString(2).padStart(digits, "0");
  const sigs = Array.from({ length: digits }, (_, i) => Uint8Array.from({ length: 64 }, () => (i + 1) & 0xff));
  const outcomeChunks = [...bits].flatMap((b) => {
    const ch = enc.encode(b);
    return [Uint8Array.from([ch.length]), ch];
  });
  return base64.encode(
    concat(
      Uint8Array.from([evIdBytes.length]),
      evIdBytes,
      oraclePubBytes,
      u16be(sigs.length),
      ...sigs,
      u16be(bits.length),
      ...outcomeChunks
    )
  );
}

test("parseKormirAttestationBrowser & parseNostraclePriceEvent verify kind:89 & kind:1 events and reject bad inputs", () => {
  const oracle1 = makeKeypair(11);
  const stranger = makeKeypair(29);
  const nowSecs = 1_765_000_000;

  // 1. Valid kind:89 USD attestation
  const attB64Usd = encodeKormirAttestation("btcusd-1765000000", oracle1.pub, 94_321);
  const decoded = parseKormirAttestationBrowser(attB64Usd);
  assert.equal(decoded.eventId, "btcusd-1765000000");
  assert.equal(decoded.oraclePubkeyHex, oracle1.pubHex);
  assert.equal(decoded.outcomes.join("").length, 20);

  const evUsd = signNostrEvent(oracle1, {
    kind: 89,
    created_at: nowSecs - 60,
    tags: [
      ["e", "aa".repeat(32)],
      ["n", "BTC"],
      ["n", "USD"],
    ],
    content: attB64Usd,
  });
  const parsedUsd = parseNostraclePriceEvent(evUsd, [oracle1.pubHex], { nowSecs });
  assert.deepEqual(parsedUsd, {
    pubkey: oracle1.pubHex,
    currency: "USD",
    price: 94_321,
    createdAt: nowSecs - 60,
    kind: 89,
  });

  // 2. Valid kind:89 EUR attestation (inferred from eventId even without `n` tags)
  const attB64Eur = encodeKormirAttestation("btceur-1765000000", oracle1.pub, 87_150);
  const evEur = signNostrEvent(oracle1, {
    kind: 89,
    created_at: nowSecs - 30,
    tags: [["e", "bb".repeat(32)]],
    content: attB64Eur,
  });
  assert.equal(parseNostraclePriceEvent(evEur, [oracle1.pubHex], { nowSecs })?.currency, "EUR");
  assert.equal(parseNostraclePriceEvent(evEur, [oracle1.pubHex], { nowSecs })?.price, 87_150);

  // 3. Valid kind:1 structured Nostracle note
  const evKind1 = signNostrEvent(oracle1, {
    kind: 1,
    created_at: nowSecs - 10,
    tags: [
      ["t", "btcusd"],
      ["pair", "BTC/USD"],
      ["price", "94500"],
      ["unit", "USD"],
    ],
    content: "BTC/USD: 94500 USD",
  });
  assert.deepEqual(parseNostraclePriceEvent(evKind1, [oracle1.pubHex], { nowSecs }), {
    pubkey: oracle1.pubHex,
    currency: "USD",
    price: 94_500,
    createdAt: nowSecs - 10,
    kind: 1,
  });

  // 4. Reject unapproved pubkey
  assert.equal(parseNostraclePriceEvent(evKind1, [stranger.pubHex], { nowSecs }), null);

  // 5. Reject forged signature / tampered content
  const tampered = { ...evKind1, tags: [["pair", "BTC/USD"], ["price", "999999"], ["unit", "USD"]] };
  assert.equal(parseNostraclePriceEvent(tampered, [oracle1.pubHex], { nowSecs }), null);

  // 6. Reject payload pubkey mismatch inside kind:89
  const mismatchedAtt = signNostrEvent(oracle1, {
    kind: 89,
    created_at: nowSecs - 10,
    tags: [["n", "BTC"], ["n", "USD"]],
    content: encodeKormirAttestation("btcusd-1765000000", stranger.pub, 94_000),
  });
  assert.equal(parseNostraclePriceEvent(mismatchedAtt, [oracle1.pubHex], { nowSecs }), null);

  // 7. Reject expired Nostracle event
  const oldEv = signNostrEvent(oracle1, {
    kind: 1,
    created_at: nowSecs - 10_000,
    tags: [["pair", "BTC/USD"], ["price", "80000"], ["unit", "USD"]],
    content: "old",
  });
  assert.equal(parseNostraclePriceEvent(oldEv, [oracle1.pubHex], { nowSecs, maxAgeSecs: 7_200 }), null);
});

test("createLiveSpotTracker: own median by the Nostracles' rule first, Nostracles only when it cannot be computed", () => {
  const tracker = createLiveSpotTracker({
    nostracleMaxAgeSecs: 3600,
    publicMaxAgeMs: 60_000,
    lpMaxAgeMs: 60_000,
  });
  const t0 = 1_765_000_000_000;
  const nowSecs = Math.floor(t0 / 1000);

  // 0. Empty -> none
  assert.equal(tracker.getSpot("USD", t0).source, "none");

  // 1. Instant cached snapshot on boot
  assert.deepEqual(
    { price: tracker.recordCache({ currency: "USD", price: 90_000 }).price, source: tracker.getSpot("USD", t0).source },
    { price: 90_000, source: "cache" }
  );

  // 2. One exchange: too few for the Nostracles' rule, shown as a public price
  const p1 = tracker.recordPublic({ name: "Coinbase", currency: "USD", price: 94_000 }, t0);
  assert.deepEqual([p1.source, p1.price, p1.count], ["public", 94_000, 1]);

  // 3. Three exchanges within 1%: the own median (94,000, 94,400, 94,100 -> 94,100)
  tracker.recordPublic({ name: "Kraken", currency: "USD", price: 94_400 }, t0 + 100);
  const p3 = tracker.recordPublic({ name: "DIA", currency: "USD", price: 94_100 }, t0 + 200);
  assert.deepEqual([p3.source, p3.price, p3.count], ["own", 94_100, 3]);
  assert.match(p3.tooltip, /Own median of .*Coinbase.*\(the Nostracles' method/);

  // 4. The LP's quote does not override it
  assert.equal(tracker.recordLp({ currency: "USD", price: 91_500 }, t0 + 300).source, "own");

  // 5. A fresh Nostracle does not override it either: Nostracles come second
  const n1 = tracker.recordNostracle({ pubkey: "o1", currency: "USD", price: 94_250, createdAt: nowSecs - 30, kind: 89 }, t0 + 400);
  assert.deepEqual([n1.source, n1.price], ["own", 94_100]);

  // 6. A fourth exchange more than 1% off is dropped, as the Nostracles do
  const p4 = tracker.recordPublic({ name: "Bitstamp", currency: "USD", price: 99_000 }, t0 + 450);
  assert.deepEqual([p4.source, p4.price, p4.count], ["own", 94_100, 3]);

  // 7. Bitvavo is no Nostracle source: it never counts towards the own median
  const t1 = t0 + 61_000; // the four feeds above have expired
  const nonNostracle = tracker.recordPublic({ name: "Bitvavo", currency: "USD", price: 94_000 }, t1);
  assert.notEqual(nonNostracle.source, "own");

  // 8. Own median not computable -> the fresh Nostracles, refined to a 3-oracle median
  tracker.recordNostracle({ pubkey: "o2", currency: "USD", price: 94_350, createdAt: nowSecs - 20, kind: 89 }, t1);
  const n3 = tracker.recordNostracle({ pubkey: "o3", currency: "USD", price: 94_300, createdAt: nowSecs - 10, kind: 89 }, t1);
  assert.deepEqual([n3.source, n3.price, n3.count], ["nostracle", 94_300, 3]);

  // 9. Three exchanges that disagree by more than 1% give no own median: still the Nostracles
  tracker.recordPublic({ name: "Coinbase", currency: "USD", price: 94_000 }, t1);
  tracker.recordPublic({ name: "Kraken", currency: "USD", price: 96_000 }, t1);
  const split = tracker.recordPublic({ name: "DIA", currency: "USD", price: 98_000 }, t1);
  assert.deepEqual([split.source, split.price], ["nostracle", 94_300]);

  // 10. Older reading for existing Nostracle pubkey must not overwrite newer reading
  const nOld = tracker.recordNostracle({ pubkey: "o3", currency: "USD", price: 70_000, createdAt: nowSecs - 120, kind: 89 }, t1);
  assert.equal(nOld.price, 94_300);

  // 11. Once the Nostracles expire, a single fresh exchange is shown
  const tLater = t0 + 4_000_000;
  tracker.recordPublic({ name: "Coinbase", currency: "USD", price: 95_000 }, tLater);
  const afterExpire = tracker.getSpot("USD", tLater);
  assert.deepEqual([afterExpire.source, afterExpire.price], ["public", 95_000]);
});

test("streamPublicSpotFeeds emits first fast feed immediately without waiting for slow or failing feeds", async () => {
  const seen = [];
  let releaseSlow;
  const slowGate = new Promise((r) => {
    releaseSlow = r;
  });

  const feeds = [
    { name: "FastFeed", url: (c) => `https://fast.example/${c}`, parse: (j) => j.p },
    { name: "SlowFeed", url: (c) => `https://slow.example/${c}`, parse: (j) => j.p },
    { name: "BrokenFeed", url: (c) => `https://broken.example/${c}`, parse: (j) => j.p },
  ];

  const promise = streamPublicSpotFeeds("USD", {
    feeds,
    onPrice: (item) => seen.push(item),
    fetchFn: async (url) => {
      if (url.includes("fast.example")) {
        return { ok: true, async json() { return { p: 94_000 }; } };
      }
      if (url.includes("broken.example")) {
        throw new Error("DNS failure");
      }
      await slowGate;
      return { ok: true, async json() { return { p: 94_600 }; } };
    },
  });

  // Give microtasks a turn: FastFeed must have already invoked onPrice BEFORE SlowFeed resolves
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen, [{ name: "FastFeed", currency: "USD", price: 94_000 }]);

  releaseSlow();
  const all = await promise;
  assert.equal(all.length, 2);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], { name: "SlowFeed", currency: "USD", price: 94_600 });
});

test("a price note is dated by the attestation it repeats, not by when it was posted", () => {
  const oracle = makeKeypair(91);
  const nowSecs = 1_796_325_780;
  // seen live: posted 13 minutes ago, repeating the price of the attestation 83 minutes ago
  const note = signNostrEvent(oracle, {
    kind: 1,
    created_at: nowSecs - 13 * 60,
    tags: [["pair", "BTC/USD"], ["price", "52760"], ["unit", "USD"], ["event_id", "btcusd-1796320800"]],
    content: "BTC/USD: 52760 USD",
  });
  const parsed = parseNostraclePriceEvent(note, [oracle.pubHex], { nowSecs });
  assert.equal(parsed.price, 52_760);
  assert.equal(parsed.createdAt, 1_796_320_800);
  assert.equal(priceTimeOfEventId("btcusd-1796320800"), 1_796_320_800);
  assert.equal(priceTimeOfEventId("btcusd"), 0);
  // a note whose attestation is older than the maximum age is dropped
  assert.equal(parseNostraclePriceEvent(note, [oracle.pubHex], { nowSecs, maxAgeSecs: 3600 }), null);
});

test("only a fresh Nostracle price goes before the public feeds; an older one comes last but one", () => {
  const tracker = createLiveSpotTracker({ publicMaxAgeMs: 60_000, lpMaxAgeMs: 60_000 });
  const t0 = 1_796_325_780_000;
  const nowSecs = Math.floor(t0 / 1000);
  // 83 minutes old, as seen live: BTC had fallen 2.3% since
  tracker.recordNostracle({ pubkey: "o1", currency: "USD", price: 52_760, createdAt: nowSecs - 83 * 60, kind: 1 }, t0);
  assert.equal(tracker.getSpot("USD", t0).source, "nostracle", "nothing fresher yet: the old price is better than none");
  tracker.recordLp({ currency: "USD", price: 51_600 }, t0);
  assert.equal(tracker.getSpot("USD", t0).source, "lp");
  tracker.recordPublic({ name: "Coinbase", currency: "USD", price: 51_567 }, t0);
  const pub = tracker.getSpot("USD", t0);
  assert.deepEqual([pub.source, pub.price], ["public", 51_567]);
  // a Nostracle that attested 5 minutes ago takes over again
  tracker.recordNostracle({ pubkey: "o2", currency: "USD", price: 51_540, createdAt: nowSecs - 300, kind: 89 }, t0);
  const fresh = tracker.getSpot("USD", t0);
  assert.deepEqual([fresh.source, fresh.price, fresh.count], ["nostracle", 51_540, 1]);
});

test("the price light: red without a price, yellow for an old one, green for a recent one", () => {
  const t0 = 1_800_000_000_000;
  const nowSecs = Math.floor(t0 / 1000);
  const tracker = createLiveSpotTracker();
  const level = () => spotLight(tracker.getSpot("USD", t0)).level;

  assert.equal(level(), "red");
  assert.equal(spotLight(tracker.getSpot("USD", t0), { connecting: true }).level, "grey");

  tracker.recordCache({ currency: "USD", price: 50_000 });
  assert.equal(level(), "yellow");

  // a Nostracle price older than 10 minutes, with nothing fresher, is an old price
  tracker.recordNostracle({ pubkey: "o1", currency: "USD", price: 50_100, createdAt: nowSecs - 1800, kind: 89 }, t0);
  assert.equal(level(), "yellow");

  tracker.recordPublic({ name: "Kraken", currency: "USD", price: 50_200 }, t0);
  assert.equal(level(), "green");
  tracker.recordPublic({ name: "Coinbase", currency: "USD", price: 50_210 }, t0);
  tracker.recordPublic({ name: "DIA", currency: "USD", price: 50_190 }, t0);
  assert.equal(tracker.getSpot("USD", t0).source, "own");
  assert.match(spotLight(tracker.getSpot("USD", t0)).detail, /own median of Kraken, Coinbase, DIA/);
  assert.match(spotLight(tracker.getSpot("USD", t0)).detail, /Kraken/);

  tracker.recordNostracle({ pubkey: "o2", currency: "USD", price: 50_300, createdAt: nowSecs - 60, kind: 89 }, t0);
  assert.equal(level(), "green");

  // the public feed and the fresh Nostracle age out: back to the old Nostracle price
  const later = t0 + 11 * 60_000;
  assert.equal(spotLight(tracker.getSpot("USD", later)).level, "yellow");
});
