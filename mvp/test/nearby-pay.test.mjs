import { test } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import {
  crc16Ccitt,
  packAcousticFrame,
  unpackAcousticFrame,
  encodeAcousticPcm,
  createAcousticDecoder,
} from "../web/src/nearby-audio.js";
import {
  NEARBY_KIND,
  generateNearbyToken,
  formatNearbyCode,
  parseNearbyCode,
  deriveNearbyKeys,
  buildNearbyEvent,
  parseNearbyEvent,
  encodeGeohash,
  decodeGeohashBounds,
  geohashWithNeighbors,
  geoTimeSlot,
  geoScanSlots,
  buildGeoNearbyEvent,
  parseGeoNearbyEvent,
  sanitizePictureUrl,
  nearbyFingerprint,
  geoErrorText,
  getBrowserLocation,
} from "../web/src/nearby-pay.js";
import { pubkeyHexToNpub } from "../web/src/offerbook.js";

function keypairFromByte(b) {
  const privBytes = new Uint8Array(32).fill(b);
  const pubBytes = schnorr.getPublicKey(privBytes);
  return { privHex: hex.encode(privBytes), pubHex: hex.encode(pubBytes) };
}

test("CRC-16 and frame packing detect single-nibble corruption", () => {
  const tok = Uint8Array.from([0x12, 0xab, 0x34, 0xcd, 0xef]);
  const crc = crc16Ccitt(tok);
  assert.ok(Number.isInteger(crc) && crc >= 0 && crc <= 0xffff);

  const nibbles = packAcousticFrame(tok);
  assert.equal(nibbles.length, 14);
  assert.deepEqual(unpackAcousticFrame(nibbles), tok);

  for (let i = 0; i < nibbles.length; i++) {
    const corrupted = [...nibbles];
    corrupted[i] = (corrupted[i] + 1) & 0x0f;
    assert.equal(unpackAcousticFrame(corrupted), null, `corruption at nibble ${i} must be rejected`);
  }
});

test("acoustic encode -> Goertzel decode roundtrip at 48kHz and 44.1kHz", () => {
  const tok = Uint8Array.from([0x9f, 0x01, 0x7a, 0x44, 0xc3]);

  for (const sampleRate of [48_000, 44_100]) {
    const found = [];
    const dec = createAcousticDecoder({
      sampleRate,
      onToken: (t) => found.push(Uint8Array.from(t)),
    });
    const pcm = encodeAcousticPcm(tok, { sampleRate });
    // Feed in irregular 2048-sample chunks with trailing silence
    const stream = new Float32Array(pcm.length + Math.round(sampleRate * 0.25));
    stream.set(pcm, 0);
    for (let off = 0; off < stream.length; off += 2048) {
      dec.pushSamples(stream.subarray(off, Math.min(stream.length, off + 2048)));
    }
    assert.equal(found.length, 1, `expected 1 decoded token at ${sampleRate} Hz`);
    assert.deepEqual(found[0], tok);
  }
});

test("acoustic decoder handles unaligned leading silence, attenuation, and white noise", () => {
  const tok = Uint8Array.from([0x3b, 0xe8, 0x10, 0x5d, 0x72]);
  const sampleRate = 48_000;
  const pcm = encodeAcousticPcm(tok, { sampleRate, gain: 0.22 });

  // Deterministic pseudo-random white noise + 317 samples of unaligned leading silence + 15% attenuation
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  const lead = 317;
  const tail = 10_000;
  const noisy = new Float32Array(lead + pcm.length + tail);
  for (let i = 0; i < noisy.length; i++) {
    const sig = i >= lead && i < lead + pcm.length ? pcm[i - lead] * 0.15 : 0;
    const noise = rand() * 0.008;
    noisy[i] = sig + noise;
  }

  const decoded = [];
  const dec = createAcousticDecoder({
    sampleRate,
    onToken: (t) => decoded.push(Uint8Array.from(t)),
  });
  for (let off = 0; off < noisy.length; off += 1024) {
    dec.pushSamples(noisy.subarray(off, Math.min(noisy.length, off + 1024)));
  }
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0], tok);
});

test("acoustic decoder receives multiple consecutive tokens in sequence and deduplicates identical repeats", () => {
  const tok1 = Uint8Array.from([0x11, 0x22, 0x33, 0x44, 0x55]);
  const tok2 = Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
  const sampleRate = 48_000;
  const s1 = encodeAcousticPcm(tok1, { sampleRate });
  const s2 = encodeAcousticPcm(tok2, { sampleRate });
  const gap = new Float32Array(Math.round(sampleRate * 0.3));
  const combined = new Float32Array(s1.length + gap.length + s1.length + gap.length + s2.length + gap.length);
  let pos = 0;
  for (const part of [s1, gap, s1, gap, s2, gap]) {
    combined.set(part, pos);
    pos += part.length;
  }

  let clock = 10_000;
  const decoded = [];
  const dec = createAcousticDecoder({
    sampleRate,
    dedupeMs: 5_000,
    now: () => clock,
    onToken: (t) => decoded.push(Uint8Array.from(t)),
  });
  for (let off = 0; off < combined.length; off += 2048) {
    clock += 42;
    dec.pushSamples(combined.subarray(off, Math.min(combined.length, off + 2048)));
  }
  assert.equal(decoded.length, 2, "duplicate tok1 within dedupeMs suppressed, tok2 received");
  assert.deepEqual(decoded[0], tok1);
  assert.deepEqual(decoded[1], tok2);
});

test("Crockford code roundtrip normalizes whitespace, dashes, lowercase, and O/I/L typos", () => {
  const tok = generateNearbyToken();
  const formatted = formatNearbyCode(tok);
  assert.match(formatted, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.deepEqual(parseNearbyCode(formatted), tok);
  assert.deepEqual(parseNearbyCode(` ${formatted.toLowerCase().replace("-", "")} `), tok);

  // Explicit O -> 0 and I/L -> 1 normalization
  const zeroOne = Uint8Array.from([0x00, 0x00, 0x00, 0x00, 0x01]);
  assert.equal(formatNearbyCode(zeroOne), "0000-0001");
  assert.deepEqual(parseNearbyCode("oooo-000l"), zeroOne);
  assert.deepEqual(parseNearbyCode("oooo-iiil"), Uint8Array.from([0x00, 0x00, 0x00, 0x84, 0x21]));

  // Reject bad length / invalid chars
  assert.equal(parseNearbyCode("1234-567"), null);
  assert.equal(parseNearbyCode("1234-56789"), null);
  assert.equal(parseNearbyCode("1234-567U"), null);
});

test("buildNearbyEvent protects receiver privacy and parseNearbyEvent validates authenticity", () => {
  const receiver = keypairFromByte(7);
  const attacker = keypairFromByte(9);
  const token = Uint8Array.from([0x41, 0x42, 0x43, 0x44, 0x45]);
  const uri = "bitcoin:tb1ptestaddress0000000000000000000?ark=tark1ptestarkaddress";
  const nowSecs = 1_800_000_000;

  const { event, ephemeralKey, channelTag } = buildNearbyEvent(token, {
    uri,
    pubHex: receiver.pubHex,
    privHex: receiver.privHex,
    name: "Alice Café",
    picture: "https://image.nostr.build/alice.png",
    network: "mutinynet",
    nowSecs,
  });

  // Outer event must use one-time ephemeral key and leak zero plaintext details
  assert.equal(event.kind, NEARBY_KIND);
  assert.notEqual(event.pubkey, receiver.pubHex);
  const rawJson = JSON.stringify(event);
  assert.equal(rawJson.includes(receiver.pubHex), false);
  assert.equal(rawJson.includes("Alice"), false);
  assert.equal(rawJson.includes("nostr.build"), false);
  assert.equal(rawJson.includes("tb1ptestaddress"), false);
  assert.equal(rawJson.includes("tark1ptestarkaddress"), false);

  const parsed = parseNearbyEvent(event, token, { expectedNetwork: "mutinynet", nowSecs });
  assert.ok(parsed);
  assert.equal(parsed.pubHex, receiver.pubHex);
  assert.equal(parsed.name, "Alice Café");
  assert.equal(parsed.picture, "https://image.nostr.build/alice.png");
  assert.equal(parsed.uri, uri);
  assert.equal(parsed.network, "mutinynet");
  assert.equal(parsed.verified, true);

  // Without privHex (e.g. NIP-07 without prompt), still parses with verified: false
  const unsignedProof = buildNearbyEvent(token, {
    uri,
    pubHex: receiver.pubHex,
    privHex: null,
    name: "Bob",
    network: "mutinynet",
    nowSecs,
  });
  const parsedUnsigned = parseNearbyEvent(unsignedProof.event, token, { expectedNetwork: "mutinynet", nowSecs });
  assert.equal(parsedUnsigned?.verified, false);
  assert.equal(parsedUnsigned?.name, "Bob");

  // Wrong token cannot decrypt
  const wrongToken = Uint8Array.from([0x99, 0x99, 0x99, 0x99, 0x99]);
  assert.equal(parseNearbyEvent(event, wrongToken, { nowSecs }), null);

  // Spoofed inner proofSig (signed by attacker claiming receiver.pubHex) is rejected
  const spoofed = buildNearbyEvent(token, {
    uri,
    pubHex: receiver.pubHex,
    privHex: attacker.privHex, // attacker key does NOT match receiver.pubHex
    network: "mutinynet",
    nowSecs,
  });
  assert.equal(parseNearbyEvent(spoofed.event, token, { nowSecs }), null);

  // Tampered outer signature rejected
  const badSig = { ...event, sig: "00".repeat(64) };
  assert.equal(parseNearbyEvent(badSig, token, { nowSecs }), null);

  // Wrong network & expired beacon rejected
  assert.equal(parseNearbyEvent(event, token, { expectedNetwork: "bitcoin", nowSecs }), null);
  assert.equal(parseNearbyEvent(event, token, { nowSecs: nowSecs + 1_000 }), null);

  // Non-http(s) avatar URLs stripped; unsafe URI refused
  const xssPic = buildNearbyEvent(token, {
    uri,
    pubHex: receiver.pubHex,
    picture: "javascript:alert(1)",
    nowSecs,
  });
  assert.equal(parseNearbyEvent(xssPic.event, token, { nowSecs })?.picture, "");
  assert.throws(
    () => buildNearbyEvent(token, { uri: "javascript:alert(1)", pubHex: receiver.pubHex, nowSecs }),
    /Invalid payment URI/
  );

  // Clear replacement event uses same ephemeralKey & channelTag with empty content
  const cleared = buildNearbyEvent(token, { ephemeralKey, clear: true, nowSecs: nowSecs + 5 });
  assert.equal(cleared.event.pubkey, ephemeralKey.pubHex);
  assert.equal(cleared.channelTag, channelTag);
  assert.equal(cleared.event.content, "");
  assert.equal(parseNearbyEvent(cleared.event, token, { nowSecs: nowSecs + 5 }), null);
  assert.notEqual(deriveNearbyKeys(token).channelTag, deriveNearbyKeys(wrongToken).channelTag);
});

test("geohash encoding, bounds, neighbor cells, and slot rotation", () => {
  // Known reference points
  const ams = encodeGeohash(52.3676, 4.9041, 6);
  assert.equal(ams, "u173zt");
  const eq = encodeGeohash(0, 0, 6);
  assert.equal(eq, "s00000");

  const b = decodeGeohashBounds(ams);
  assert.ok(b.minLat <= 52.3676 && 52.3676 <= b.maxLat);
  assert.ok(b.minLon <= 4.9041 && 4.9041 <= b.maxLon);

  const cells = geohashWithNeighbors(52.3676, 4.9041, 6);
  assert.equal(cells[0], ams);
  assert.equal(cells.length, 9, "center + 8 unique neighbors");

  // Antimeridian wraparound must produce 9 valid 6-char cells
  const anti = geohashWithNeighbors(10, 179.999, 6);
  assert.equal(anti.length, 9);
  assert.ok(anti.every((h) => /^[0-9b-hjkmnp-z]{6}$/.test(h)));

  // Hour-boundary scan slots: 2 slots within 15m after an hour, 1 slot mid-hour
  const hourStart = 500_000 * 3600;
  assert.deepEqual(geoScanSlots(hourStart + 60), [500_000, 499_999]);
  assert.deepEqual(geoScanSlots(hourStart + 1800), [500_000]);
  assert.equal(geoTimeSlot(hourStart + 60), 500_000);
});

test("buildGeoNearbyEvent hides persistent npub/geohash on relays and parseGeoNearbyEvent verifies", () => {
  const merchant = keypairFromByte(11);
  const spoofer = keypairFromByte(13);
  const uri = "bitcoin:tb1qmerchant0000000000000000000000?ark=tark1qmerchantark";
  const nowSecs = 500_000 * 3600 + 300;
  const lat = 52.3676;
  const lon = 4.9041;

  const built = buildGeoNearbyEvent({
    lat,
    lon,
    uri,
    pubHex: merchant.pubHex,
    privHex: merchant.privHex,
    name: "Amsterdam Coffee",
    picture: "https://blossom.primal.net/logo.png",
    network: "mutinynet",
    nowSecs,
  });

  // Outer event leaks neither merchant pubkey, plaintext geohash, raw coords, nor URI
  assert.equal(built.event.kind, NEARBY_KIND);
  assert.notEqual(built.event.pubkey, merchant.pubHex);
  const raw = JSON.stringify(built.event);
  assert.equal(raw.includes(merchant.pubHex), false);
  assert.equal(raw.includes(built.geohash), false);
  assert.equal(raw.includes("52.3676"), false);
  assert.equal(raw.includes("4.9041"), false);
  assert.equal(raw.includes("Amsterdam Coffee"), false);
  assert.equal(raw.includes("tark1qmerchantark"), false);

  const parsed = parseGeoNearbyEvent(built.event, {
    geohash: built.geohash,
    slot: built.slot,
    expectedNetwork: "mutinynet",
    nowSecs,
  });
  assert.ok(parsed);
  assert.equal(parsed.pubHex, merchant.pubHex);
  assert.equal(parsed.name, "Amsterdam Coffee");
  assert.equal(parsed.picture, "https://blossom.primal.net/logo.png");
  assert.equal(parsed.uri, uri);
  assert.equal(parsed.via, "geo");
  assert.equal(parsed.verified, true);

  // Wrong cell, wrong slot, wrong network, expired, and spoofed proofSig rejected
  assert.equal(parseGeoNearbyEvent(built.event, { geohash: "u173zm", slot: built.slot, nowSecs }), null);
  assert.equal(parseGeoNearbyEvent(built.event, { geohash: built.geohash, slot: built.slot - 1, nowSecs }), null);
  assert.equal(parseGeoNearbyEvent(built.event, { geohash: built.geohash, slot: built.slot, expectedNetwork: "bitcoin", nowSecs }), null);
  assert.equal(parseGeoNearbyEvent(built.event, { geohash: built.geohash, slot: built.slot, nowSecs: nowSecs + 2_000 }), null);

  const spoofed = buildGeoNearbyEvent({
    lat,
    lon,
    uri,
    pubHex: merchant.pubHex,
    privHex: spoofer.privHex,
    nowSecs,
  });
  assert.equal(parseGeoNearbyEvent(spoofed.event, { geohash: spoofed.geohash, slot: spoofed.slot, nowSecs }), null);

  // Clear replacement uses same ephemeral key and empty content
  const cleared = buildGeoNearbyEvent({
    geohash: built.geohash,
    slot: built.slot,
    ephemeralKey: built.ephemeralKey,
    clear: true,
    nowSecs: nowSecs + 10,
  });
  assert.equal(cleared.event.pubkey, built.ephemeralKey.pubHex);
  assert.equal(cleared.channelTag, built.channelTag);
  assert.equal(cleared.event.content, "");
  assert.equal(parseGeoNearbyEvent(cleared.event, { geohash: built.geohash, slot: built.slot, nowSecs: nowSecs + 10 }), null);
});

test("photos load only over https from the allowed image hosts", () => {
  for (const ok of [
    "https://image.nostr.build/abc.jpg",
    "https://nostr.build/i/abc.png",
    "https://blossom.primal.net/abc",
    "https://cdn.satellite.earth/abc.webp",
  ]) {
    assert.equal(sanitizePictureUrl(ok), ok);
  }
  for (const bad of [
    "http://image.nostr.build/abc.jpg", // not https
    "https://example.com/a.png", // any other host learns the payer's IP
    "https://evilnostr.build/a.png", // not a subdomain
    "https://image.nostr.build.evil.com/a.png",
    "https://user@image.nostr.build/a.png",
    "https://image.nostr.build:8443/a.png",
    "javascript:alert(1)",
    "",
  ]) {
    assert.equal(sanitizePictureUrl(bad), "", bad);
  }
});

test("someone who hears the code can answer it, but not with the receiver's npub", () => {
  const receiver = keypairFromByte(7);
  const listener = keypairFromByte(11);
  const token = Uint8Array.from([1, 2, 3, 4, 5]);
  const nowSecs = 1_800_000_000;
  const real = buildNearbyEvent(token, {
    uri: "tark1qreceiver",
    pubHex: receiver.pubHex,
    privHex: receiver.privHex,
    name: "Alice Café",
    picture: "https://image.nostr.build/alice.png",
    nowSecs,
  });
  // The listener copies name and photo from the real card and signs a card with their own address
  const seen = parseNearbyEvent(real.event, token, { nowSecs });
  const fake = buildNearbyEvent(token, {
    uri: "tark1qlistener",
    pubHex: listener.pubHex,
    privHex: listener.privHex,
    name: seen.name,
    picture: seen.picture,
    nowSecs,
  });
  const a = parseNearbyEvent(real.event, token, { nowSecs });
  const b = parseNearbyEvent(fake.event, token, { nowSecs });
  // Both parse and both are signed: the payer gets two cards (fetchNearbyBeacons keeps both) ...
  assert.equal(a.verified && b.verified, true);
  assert.equal(a.name, b.name);
  assert.equal(a.picture, b.picture);
  assert.deepEqual(real.event.tags.find((t) => t[0] === "d"), fake.event.tags.find((t) => t[0] === "d"));
  // ... and only the npub tells them apart: the one the receiver's screen shows
  assert.notEqual(nearbyFingerprint(a.npub), nearbyFingerprint(b.npub));
  assert.equal(nearbyFingerprint(a.npub), nearbyFingerprint(pubkeyHexToNpub(receiver.pubHex)));
});

test("the fingerprint is the npub's first 14 and last 8 characters", () => {
  const npub = pubkeyHexToNpub(keypairFromByte(7).pubHex);
  const fp = nearbyFingerprint(npub);
  assert.equal(fp, `${npub.slice(0, 14)}…${npub.slice(-8)}`);
  assert.ok(fp.startsWith("npub1"));
});

test("geoErrorText distinguishes HTTPS, Permissions-Policy, site-blocked, OS-blocked, and generic errors", () => {
  for (const err of [
    { code: "INSECURE_CONTEXT", message: "Location requires HTTPS (or localhost)" },
    { code: 1, message: "Only secure origins are allowed" },
  ]) {
    const txt = geoErrorText(err);
    assert.match(txt, /HTTPS/);
    assert.match(txt, /localhost/);
  }
  assert.match(geoErrorText(null, { isSecureContext: false }), /HTTPS/);

  const policyMsg = geoErrorText({
    code: 1,
    message: "Geolocation has been disabled in this document by permissions policy",
  });
  assert.match(policyMsg, /Permissions-Policy/);

  const siteBlocked = geoErrorText({ code: 1, permissionState: "denied", message: "User denied Geolocation" });
  assert.match(siteBlocked, /lock\/settings icon/);

  const osBlocked = geoErrorText({ code: 1, permissionState: "granted", message: "User denied Geolocation" });
  assert.match(osBlocked, /OS Location Services/);

  const genericDenied = geoErrorText({ code: 1, permissionState: null, message: "User denied Geolocation" });
  assert.doesNotMatch(genericDenied, /\(User denied Geolocation\)/);
  assert.match(genericDenied, /Allow location in your browser site settings/);

  const customDetail = geoErrorText({ code: 1, permissionState: null, message: "kCLErrorLocationUnknown" });
  assert.match(customDetail, /\(kCLErrorLocationUnknown\)/);

  assert.match(geoErrorText({ code: 2 }), /OS Location Services/);
  assert.match(geoErrorText({ code: 3 }), /timed out/);
  assert.match(geoErrorText({ code: "UNSUPPORTED" }), /not supported/);
  assert.equal(geoErrorText(new Error("boom")), "boom");
  assert.match(geoErrorText(null), /Location unavailable/);
});

test("getBrowserLocation checks secure context, preserves sync invocation, and enriches code 1 errors", async () => {
  let calledInSecureFalse = false;
  await assert.rejects(
    () =>
      getBrowserLocation({
        isSecureContext: false,
        nav: {
          geolocation: {
            getCurrentPosition() {
              calledInSecureFalse = true;
            },
          },
        },
      }),
    (err) => err.code === "INSECURE_CONTEXT"
  );
  assert.equal(calledInSecureFalse, false);

  await assert.rejects(
    () => getBrowserLocation({ isSecureContext: true, nav: {} }),
    (err) => err.code === "UNSUPPORTED"
  );

  const coords = await getBrowserLocation({
    isSecureContext: true,
    nav: {
      geolocation: {
        getCurrentPosition(ok) {
          ok({ coords: { latitude: 52.3676, longitude: 4.9041 } });
        },
      },
    },
  });
  assert.deepEqual(coords, { lat: 52.3676, lon: 4.9041 });

  let calledSync = false;
  const pDenied = getBrowserLocation({
    isSecureContext: true,
    nav: {
      geolocation: {
        getCurrentPosition(_ok, fail) {
          calledSync = true;
          queueMicrotask(() => fail({ code: 1, message: "User denied Geolocation" }));
        },
      },
      permissions: {
        async query() {
          return { state: "denied" };
        },
      },
    },
  });
  assert.equal(calledSync, true, "getCurrentPosition must run synchronously for Safari user-gesture activation");
  await assert.rejects(
    () => pDenied,
    (err) => err.code === 1 && err.permissionState === "denied"
  );

  await assert.rejects(
    () =>
      getBrowserLocation({
        isSecureContext: true,
        nav: {
          geolocation: {
            getCurrentPosition(_ok, fail) {
              fail({ code: 1, message: "User denied Geolocation" });
            },
          },
          permissions: {
            async query() {
              throw new Error("permissions unsupported");
            },
          },
        },
      }),
    (err) => err.code === 1 && err.permissionState === null
  );
});
