/** Pure helpers for combining, prioritizing, and describing parallel Sound + Location scans. */

export function isSoundPeer(peer) {
  return peer?.via !== "geo";
}

/** Merge incoming peer beacons into `map` by `pubHex`, keeping Sound matches above Location ones. */
export function mergeNearbyPeers(map, incoming) {
  for (const peer of incoming || []) {
    if (!peer?.pubHex) continue;
    const prev = map.get(peer.pubHex);
    if (!prev) {
      map.set(peer.pubHex, peer);
      continue;
    }
    const nextIsSound = isSoundPeer(peer);
    const prevIsSound = isSoundPeer(prev);
    if (nextIsSound && !prevIsSound) {
      map.set(peer.pubHex, peer);
    } else if (!nextIsSound && prevIsSound) {
      continue;
    } else if (Number(peer.createdAt || 0) >= Number(prev.createdAt || 0)) {
      map.set(peer.pubHex, peer);
    }
  }
  return map;
}

/** Sort discovered peers with Sound matches first and newest `createdAt` first within each channel. */
export function sortNearbyPeers(peers) {
  return [...(peers || [])].sort((a, b) => {
    const soundDiff = Number(isSoundPeer(b)) - Number(isSoundPeer(a));
    if (soundDiff !== 0) return soundDiff;
    return Number(b?.createdAt || 0) - Number(a?.createdAt || 0);
  });
}

function formatSoundSegment(sound) {
  switch (sound?.state) {
    case "listening":
      return "🎤 Listening";
    case "fetching":
      return "🎤 Signal heard…";
    case "found":
      return sound.count > 1 ? `⚠ ${sound.count} answered sound` : "🎤 Sound found";
    case "empty":
      return "🎤 Signal heard, retrying…";
    case "error":
      return `🎤 ${sound.text || "Mic unavailable"}`;
    default:
      return "";
  }
}

// Location never starts by itself: its relay query names the payer's area (the tags of a cell and
// hour can be computed by anyone, a relay included), so the payer chooses it with a tap.
function formatGeoSegment(geo) {
  switch (geo?.state) {
    case "idle":
      return "📍 Tap Location to also search by area";
    case "searching":
      return "📍 Locating…";
    case "found":
      return `📍 ${geo.count || 1} nearby`;
    case "empty":
      return "📍 None by location";
    case "error":
      return `📍 ${geo.text || "Location unavailable"}`;
    default:
      return "";
  }
}

/** Build a single concise status line showing both Sound and Location scan progress without clobbering each other. */
export function formatNearbyScanStatus({
  sound,
  geo,
  code,
  peerCount = 0,
  soundMultiCount = 0,
  hasGeoPeers = false,
} = {}) {
  const parts = [formatSoundSegment(sound), formatGeoSegment(geo)].filter(Boolean);
  const summary = parts.join(" · ");

  if (code?.state === "error" || code?.state === "empty") {
    const codeText = String(code.text || "").trim();
    return summary ? `${codeText} (${summary})` : codeText;
  }
  if (soundMultiCount > 1) {
    return `⚠ ${soundMultiCount} receivers answered this code and only one is real. Ask the receiver which npub their screen shows and pay only that one.`;
  }
  if (peerCount > 0) {
    const prefix = summary ? `${summary} — ` : "";
    return hasGeoPeers
      ? `${prefix}Anyone anywhere can post a location card: check the receiver's npub on their screen before paying.`
      : `${prefix}Check that the npub below matches the receiver's screen, then tap to pay.`;
  }
  return summary || "Listening for nearby receivers…";
}
