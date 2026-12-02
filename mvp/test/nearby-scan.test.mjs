import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LS_NEARBY_AUTO_GEO,
  isNearbyAutoLocationEnabled,
  setNearbyAutoLocationEnabled,
  mergeNearbyPeers,
  sortNearbyPeers,
  formatNearbyScanStatus,
} from "../web/src/nearby-scan.js";

test("mergeNearbyPeers prioritizes Sound over Location for the same pubHex", () => {
  const map = new Map();
  mergeNearbyPeers(map, [{ pubHex: "aa", via: "geo", createdAt: 200, uri: "geo-uri" }]);
  assert.equal(map.get("aa")?.via, "geo");

  // Sound overrides Location even with an older timestamp
  mergeNearbyPeers(map, [{ pubHex: "aa", via: "sound", createdAt: 100, uri: "sound-uri" }]);
  assert.equal(map.get("aa")?.via, "sound");
  assert.equal(map.get("aa")?.uri, "sound-uri");

  // Location never downgrades an existing Sound peer even with a newer timestamp
  mergeNearbyPeers(map, [{ pubHex: "aa", via: "geo", createdAt: 500, uri: "geo-newer" }]);
  assert.equal(map.get("aa")?.via, "sound");
  assert.equal(map.get("aa")?.uri, "sound-uri");

  // Same-source update keeps the newer createdAt and distinct pubHex peers coexist
  mergeNearbyPeers(map, [
    { pubHex: "aa", via: "sound", createdAt: 300, uri: "sound-newer" },
    { pubHex: "bb", via: "geo", createdAt: 400, uri: "geo-b" },
    null,
    { via: "geo" },
  ]);
  assert.equal(map.size, 2);
  assert.equal(map.get("aa")?.uri, "sound-newer");
  assert.equal(map.get("bb")?.uri, "geo-b");
});

test("sortNearbyPeers puts Sound peers first and sorts each group newest first", () => {
  const sorted = sortNearbyPeers([
    { pubHex: "geo-old", via: "geo", createdAt: 100 },
    { pubHex: "geo-new", via: "geo", createdAt: 500 },
    { pubHex: "snd-old", via: "sound", createdAt: 50 },
    { pubHex: "snd-new", createdAt: 300 },
  ]);
  assert.deepEqual(
    sorted.map((p) => p.pubHex),
    ["snd-new", "snd-old", "geo-new", "geo-old"]
  );
});

test("formatNearbyScanStatus offers Location as a tap while only Sound runs", () => {
  const soundOnly = formatNearbyScanStatus({ sound: { state: "listening" }, geo: { state: "idle" } });
  assert.equal(soundOnly, "🎤 Listening · 📍 Tap Location to also search by area");
});

test("formatNearbyScanStatus reports simultaneous Sound and Location states cleanly", () => {
  const bothActive = formatNearbyScanStatus({
    sound: { state: "listening" },
    geo: { state: "searching" },
  });
  assert.equal(bothActive, "🎤 Listening · 📍 Locating…");

  const micErrGeoFound = formatNearbyScanStatus({
    sound: { state: "error", text: "Mic blocked" },
    geo: { state: "found", count: 2 },
    peerCount: 2,
    hasGeoPeers: true,
  });
  assert.match(micErrGeoFound, /🎤 Mic blocked · 📍 2 nearby/);
  assert.match(micErrGeoFound, /Anyone anywhere can post a location card/);

  const micOkGeoErr = formatNearbyScanStatus({
    sound: { state: "listening" },
    geo: { state: "error", text: "Location blocked" },
  });
  assert.equal(micOkGeoErr, "🎤 Listening · 📍 Location blocked");

  const soundOnlyFound = formatNearbyScanStatus({
    sound: { state: "found", count: 1 },
    geo: { state: "empty" },
    peerCount: 1,
    hasGeoPeers: false,
  });
  assert.match(soundOnlyFound, /🎤 Sound found · 📍 None by location/);
  assert.match(soundOnlyFound, /matches the receiver's screen/);
  assert.doesNotMatch(soundOnlyFound, /Anyone anywhere/);

  const multiSound = formatNearbyScanStatus({
    sound: { state: "found", count: 2 },
    geo: { state: "empty" },
    peerCount: 2,
    soundMultiCount: 2,
  });
  assert.match(multiSound, /⚠ 2 receivers answered this code/);

  const badCode = formatNearbyScanStatus({
    sound: { state: "listening" },
    geo: { state: "empty" },
    code: { state: "error", text: "Enter an 8-character code (e.g. 7K9M-2P4X)." },
  });
  assert.equal(badCode, "Enter an 8-character code (e.g. 7K9M-2P4X). (🎤 Listening · 📍 None by location)");
});
test("isNearbyAutoLocationEnabled defaults to true and persists setting cleanly", () => {
  const data = new Map();
  const store = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
  };
  assert.equal(isNearbyAutoLocationEnabled(store), true);

  setNearbyAutoLocationEnabled(false, store);
  assert.equal(data.get(LS_NEARBY_AUTO_GEO), "0");
  assert.equal(isNearbyAutoLocationEnabled(store), false);

  setNearbyAutoLocationEnabled(true, store);
  assert.equal(data.get(LS_NEARBY_AUTO_GEO), "1");
  assert.equal(isNearbyAutoLocationEnabled(store), true);

  const throwing = {
    getItem() {
      throw new Error("storage blocked");
    },
    setItem() {
      throw new Error("storage blocked");
    },
  };
  assert.equal(isNearbyAutoLocationEnabled(throwing), true);
  assert.doesNotThrow(() => setNearbyAutoLocationEnabled(false, throwing));
});
