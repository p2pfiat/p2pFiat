/**
 * Browser-native kormir `kind: 88` announcement adaptor point math (`DLC/oracle/attestation/v0`).
 */

import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, base64, bech32 } from "@scure/base";
import { withLegacyReadRelays } from "./offerbook.js";

export const KIND_ORACLE_ANNOUNCEMENT = 88;
export const KIND_ORACLE_ATTESTATION = 89;

export const P2PFIAT_CURATOR_NPUB =
  "npub1p2ppegcr9j875e2d76vzn9za9s3rd6npgvde8d5cwjza8c80en3sj72l43";
export const NOSTRACLE_LIST_D_TAG = "p2pfiat-nostracles";
export const WATCHTOWER_LIST_D_TAG = "p2pfiat-watchtowers";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const enc = new TextEncoder();

function concatBytes(...arrays) {
  const len = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function taggedHash(tag, ...parts) {
  const th = sha256(enc.encode(tag));
  return sha256(concatBytes(th, th, ...parts));
}

function bytesToBigInt(b) {
  return BigInt("0x" + hex.encode(b));
}

export function computeKormirOutcomePoint(oraclePubXOnly, noncesHex, binaryPrefix) {
  if (!binaryPrefix || binaryPrefix.length === 0) {
    throw new Error("binaryPrefix must be non-empty");
  }
  if (noncesHex.length < binaryPrefix.length) {
    throw new Error(`Not enough nonces (${noncesHex.length}) for prefix length ${binaryPrefix.length}`);
  }
  const P = schnorr.Point.fromBytes(Uint8Array.from([0x02, ...oraclePubXOnly]));
  let acc = null;
  for (let i = 0; i < binaryPrefix.length; i++) {
    const bitStr = binaryPrefix[i];
    const rBytes = hex.decode(noncesHex[i]);
    const Ri = schnorr.Point.fromBytes(Uint8Array.from([0x02, ...rBytes]));
    const msg = taggedHash("DLC/oracle/attestation/v0", enc.encode(bitStr));
    const e = bytesToBigInt(taggedHash("BIP0340/challenge", rBytes, oraclePubXOnly, msg)) % N;
    const Si = Ri.add(P.multiply(e));
    acc = acc ? acc.add(Si) : Si;
  }
  return acc;
}

/**
 * Scan Nostr relays for real reliability metrics per Nostracle pubkey:
 * - online status (recent kind:88/89/1 activity)
 * - age / track record (days since earliest signed event on relays)
 * - count of kind:88 announcements & kind:89 attestations
 * - live advertised `fee_sats` tag from latest kind:88 announcement
 */
export async function scanNostracleReputation(pubkeys, relays, timeoutMs = 3500) {
  const stats = new Map();
  for (const pk of pubkeys) {
    stats.set(pk, {
      pubkey: pk,
      online: false,
      earliestTs: null,
      latestTs: null,
      announcements: 0,
      attestations: 0,
      socialPosts: 0,
      advertisedFeeSats: null,
      seenIds: new Set(),
    });
  }
  if (!pubkeys.length || !relays?.length) return Object.fromEntries(stats);

  const nowSecs = Math.floor(Date.now() / 1000);
  let relaysFailed = 0;
  await Promise.all(
    relays.map(
      (relayUrl) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          let answered = false;
          const finish = () => {
            if (done) return;
            done = true;
            if (!answered) relaysFailed++;
            clearTimeout(timer);
            try {
              ws?.close();
            } catch {}
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          try {
            ws = new WebSocket(relayUrl);
            ws.onopen = () => {
              ws.send(
                JSON.stringify([
                  "REQ",
                  "nrep",
                  { kinds: [88, 89, 1], authors: pubkeys, limit: 200 },
                ])
              );
            };
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]) {
                  const ev = frame[2];
                  const st = stats.get(ev.pubkey);
                  if (!st || st.seenIds.has(ev.id)) return;
                  st.seenIds.add(ev.id);
                  const ts = Number(ev.created_at || 0);
                  if (ts > 0) {
                    if (st.earliestTs === null || ts < st.earliestTs) st.earliestTs = ts;
                    if (st.latestTs === null || ts > st.latestTs) st.latestTs = ts;
                  }
                  if (ev.kind === 88) {
                    st.announcements++;
                    const feeTag = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === "fee_sats");
                    if (feeTag && feeTag[1] !== undefined) {
                      const f = Number(feeTag[1]);
                      if (Number.isFinite(f) && f >= 0) st.advertisedFeeSats = f;
                    }
                  } else if (ev.kind === 89) {
                    st.attestations++;
                  } else if (ev.kind === 1) {
                    st.socialPosts++;
                  }
                } else if (frame[0] === "EOSE") {
                  answered = true;
                  finish();
                }
              } catch {}
            };
            ws.onerror = finish;
          } catch {
            finish();
          }
        })
    )
  );

  const out = {};
  for (const [pk, st] of stats.entries()) {
    const ageSecs = st.earliestTs ? Math.max(0, nowSecs - st.earliestTs) : 0;
    const lastSeenAgeSecs = st.latestTs ? Math.max(0, nowSecs - st.latestTs) : null;
    // Consider online if active in the last 48 hours or has active kind:88 announcements
    const online = st.announcements > 0 || (lastSeenAgeSecs !== null && lastSeenAgeSecs < 48 * 3600);
    out[pk] = {
      pubkey: pk,
      online,
      ageDays: st.earliestTs ? Math.floor(ageSecs / 86_400) : null,
      lastSeenAgeSecs,
      lastSeenAt: st.latestTs,
      relaysFailed,
      announcements: st.announcements,
      attestations: st.attestations,
      socialPosts: st.socialPosts,
      advertisedFeeSats: st.advertisedFeeSats,
    };
  }
  return out;
}

/** Nostracles publish hourly, so one seen within this time is running. */
export const ORACLE_SEEN_SECS = 3 * 3600;

/**
 * Status of an oracle for a position card: "seen" (active recently), "quiet" (every relay
 * answered and none has recent activity) or "unknown" (not scanned, or a relay did not answer,
 * so the missing activity may just be on that relay). Returns { state, ageSecs|null }.
 */
export function oracleSeenState(rep, nowSecs = Math.floor(Date.now() / 1000)) {
  if (!rep) return { state: "unknown", ageSecs: null };
  const ageSecs = rep.lastSeenAt ? Math.max(0, nowSecs - rep.lastSeenAt) : null;
  if (ageSecs !== null && ageSecs <= ORACLE_SEEN_SECS) return { state: "seen", ageSecs };
  return { state: rep.relaysFailed > 0 ? "unknown" : "quiet", ageSecs };
}

/** A new scan keeps what an earlier one saw later: a slow relay must not undo it. */
export function mergeLastSeen(prev, next) {
  for (const [pk, rep] of Object.entries(next)) {
    const before = prev?.[pk]?.lastSeenAt || 0;
    if (before > (rep.lastSeenAt || 0)) rep.lastSeenAt = before;
  }
  return next;
}

/**
 * Placeholder for the future Nostracle Reputation & Trust Scoring mechanism.
 *
 * Security invariant: NEVER use lowest `fee_sats` to admit or rank oracles into a quorum
 * (prevents lowball / bait-and-switch Sybil attacks). Future scoring inputs:
 *   - Track-record age (days active on Nostr relays)
 *   - Attestation fulfillment rate (attested vs. missed maturities)
 *   - Historical price deviation vs. multi-oracle median
 *   - Bait-and-switch / fee-commitment violation penalties (signed `fee_sats` on kind:88)
 *   - Operator & jurisdiction independence / Web-of-Trust attestations
 */
export function scoreNostracleReputation(_rep) {
  // TODO: implement verifiable multi-factor oracle reputation scoring
  return null;
}

async function fetchCuratedNip51List(
  dTag,
  defaultPrefix,
  relays,
  curatorNpubOrHex = P2PFIAT_CURATOR_NPUB,
  timeoutMs = 3500
) {
  if (!Array.isArray(relays) || relays.length === 0) return null;
  let curatorHex = String(curatorNpubOrHex || "").trim();
  if (curatorHex.toLowerCase().startsWith("npub1")) {
    const dec = bech32.decode(curatorHex.toLowerCase());
    curatorHex = hex.encode(new Uint8Array(bech32.fromWords(dec.words)));
  }
  if (!/^[0-9a-f]{64}$/i.test(curatorHex)) return null;
  curatorHex = curatorHex.toLowerCase();

  const readRelays = withLegacyReadRelays(relays);
  let latest = null;
  await Promise.all(
    readRelays.map(
      (relayUrl) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            try { ws?.close(); } catch {}
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          try {
            ws = new WebSocket(relayUrl);
            const subId = `dir-${Math.random().toString(16).slice(2, 8)}`;
            ws.onopen = () => {
              ws.send(
                JSON.stringify([
                  "REQ",
                  subId,
                  { kinds: [30000], authors: [curatorHex], "#d": [dTag], limit: 1 },
                ])
              );
            };
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]) {
                  const ev = frame[2];
                  if (ev.kind !== 30000 || ev.pubkey !== curatorHex) return;
                  const serialized = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
                  const expectedId = hex.encode(sha256(enc.encode(serialized)));
                  if (expectedId !== ev.id) return;
                  if (!schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(ev.pubkey))) return;
                  if (!latest || ev.created_at > latest.created_at) latest = ev;
                } else if (frame[0] === "EOSE") {
                  clearTimeout(timer);
                  finish();
                }
              } catch {}
            };
            ws.onerror = () => { clearTimeout(timer); finish(); };
            ws.onclose = () => { clearTimeout(timer); finish(); };
          } catch {
            clearTimeout(timer);
            finish();
          }
        })
    )
  );

  if (!latest) return null;
  const seen = new Set();
  const list = [];
  for (const t of latest.tags || []) {
    if (!Array.isArray(t) || t[0] !== "p" || !/^[0-9a-f]{64}$/i.test(t[1] || "")) continue;
    const pk = t[1].toLowerCase();
    if (seen.has(pk)) continue;
    seen.add(pk);
    list.push({
      name: (t[3] || `${defaultPrefix}-${list.length + 1}`).trim(),
      pubkey: pk,
      npub: bech32.encode("npub", bech32.toWords(hex.decode(pk))),
    });
  }
  return list.length > 0 ? list : null;
}

/**
 * Fetch and cryptographically verify the live NIP-51 `kind: 30000` (`d: "p2pfiat-nostracles"`)
 * curated Nostracle directory published by `curatorNpubOrHex`.
 */
export async function fetchCuratedNostracleList(
  relays,
  curatorNpubOrHex = P2PFIAT_CURATOR_NPUB,
  timeoutMs = 3500
) {
  return fetchCuratedNip51List(NOSTRACLE_LIST_D_TAG, "Nostracle", relays, curatorNpubOrHex, timeoutMs);
}

/**
 * Fetch and cryptographically verify the live NIP-51 `kind: 30000` (`d: "p2pfiat-watchtowers"`)
 * curated Watchtower directory (entry 0 = Primary, entries 1..n = Backups for tiered bounties).
 */
export async function fetchCuratedWatchtowerList(
  relays,
  curatorNpubOrHex = P2PFIAT_CURATOR_NPUB,
  timeoutMs = 3500
) {
  return fetchCuratedNip51List(WATCHTOWER_LIST_D_TAG, "Watchtower", relays, curatorNpubOrHex, timeoutMs);
}

const dec = new TextDecoder();

function readU16BE(buf, off) {
  return ((buf[off] << 8) | buf[off + 1]) >>> 0;
}

function readU32BE(buf, off) {
  return (((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0);
}

function readBigSize(buf, off) {
  if (off >= buf.length) throw new Error("kormir data truncated (BigSize)");
  const first = buf[off];
  if (first < 0xfd) return { value: first, next: off + 1 };
  if (first === 0xfd) return { value: readU16BE(buf, off + 1), next: off + 3 };
  if (first === 0xfe) return { value: readU32BE(buf, off + 1), next: off + 5 };
  throw new Error("BigSize u64 not supported in announcement descriptor");
}

/** A rust-dlc string: BigSize byte length, then UTF-8 bytes. Returns `{ value, next }`. */
function readDlcString(buf, off) {
  const len = readBigSize(buf, off);
  const end = len.next + len.value;
  if (end > buf.length) throw new Error("kormir string truncated");
  return { value: dec.decode(buf.subarray(len.next, end)), next: end };
}

/** rust-dlc TLV type of an `OracleEvent` inside an `OracleAnnouncement`. */
const DLC_ORACLE_EVENT_TYPE = 55330;
/** rust-dlc TLV type of a `DigitDecompositionEventDescriptor`. */
const DLC_DIGIT_DECOMPOSITION_TYPE = 55306;

function verifyNostrEventSig(ev) {
  if (!ev || typeof ev !== "object") throw new Error("Missing Nostr event");
  const serialized = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
  const expectedId = hex.encode(sha256(enc.encode(serialized)));
  if (expectedId !== String(ev.id || "").toLowerCase()) {
    throw new Error("Nostr event id mismatch");
  }
  if (!schnorr.verify(hex.decode(ev.sig), hex.decode(expectedId), hex.decode(ev.pubkey))) {
    throw new Error("Invalid Nostr BIP-340 event signature");
  }
}

/**
 * Parse and cryptographically verify a kormir `OracleAnnouncement` from a Nostr `kind: 88`
 * event's base64 content.
 */
export function parseKormirAnnouncement(base64Content) {
  const bytes = base64.decode(String(base64Content || "").trim());
  if (bytes.length < 104) throw new Error("kormir announcement too short");

  const sig = bytes.subarray(0, 64);
  const oraclePubXOnly = bytes.subarray(64, 96);
  const oracleEventBytes = bytes.subarray(96);

  const annHash = taggedHash("DLC/oracle/announcement/v0", oracleEventBytes);
  if (!schnorr.verify(sig, annHash, oraclePubXOnly)) {
    throw new Error("Invalid kormir announcement BIP-340 signature");
  }

  // rust-dlc wire format: the oracle event is a TLV (type 55330, BigSize length).
  let off = 96;
  const evType = readBigSize(bytes, off);
  if (evType.value !== DLC_ORACLE_EVENT_TYPE) {
    throw new Error(`Unexpected oracle event TLV type ${evType.value}`);
  }
  const evLen = readBigSize(bytes, evType.next);
  off = evLen.next;
  if (off + evLen.value !== bytes.length) throw new Error("Oracle event TLV length mismatch");

  const numNonces = readU16BE(bytes, off);
  off += 2;
  if (numNonces === 0 || off + numNonces * 32 + 4 > bytes.length) {
    throw new Error(`Invalid nonce count ${numNonces}`);
  }
  const noncesHex = [];
  for (let i = 0; i < numNonces; i++) {
    noncesHex.push(hex.encode(bytes.subarray(off, off + 32)));
    off += 32;
  }

  const maturityEpoch = readU32BE(bytes, off);
  off += 4;

  const descType = readBigSize(bytes, off);
  off = descType.next;
  const descLen = readBigSize(bytes, off);
  off = descLen.next;
  const descEnd = off + descLen.value;
  if (descEnd > bytes.length) throw new Error("Event descriptor truncated");

  let unit = "USD";
  let numDigits = numNonces;
  let base = 2;
  let isSigned = false;
  if (descType.value === DLC_DIGIT_DECOMPOSITION_TYPE) {
    // u16 base, bool is_signed, string unit, i32 precision, u16 nb_digits
    let dOff = off;
    base = readU16BE(bytes, dOff);
    dOff += 2;
    isSigned = bytes[dOff] !== 0;
    dOff += 1;
    const u = readDlcString(bytes, dOff);
    unit = u.value;
    dOff = u.next + 4;
    numDigits = readU16BE(bytes, dOff);
  }
  off = descEnd;

  const eventId = readDlcString(bytes, off).value;

  return {
    announcementSigHex: hex.encode(sig),
    oraclePubkeyHex: hex.encode(oraclePubXOnly),
    noncesHex,
    maturityEpoch,
    base,
    isSigned,
    unit,
    numDigits,
    eventId,
  };
}

/**
 * Parse a kormir `OracleAttestation` from a Nostr `kind: 89` event's base64 content.
 */
export function parseKormirAttestation(base64Content) {
  const bytes = base64.decode(String(base64Content || "").trim());
  if (bytes.length < 38) throw new Error("kormir attestation too short");

  // rust-dlc wire format: string event_id, 32-byte key, u16 + 64-byte signatures,
  // u16 + strings outcomes (strings carry a BigSize length).
  const id = readDlcString(bytes, 0);
  const eventId = id.value;
  let off = id.next;

  if (off + 34 > bytes.length) throw new Error("kormir attestation truncated");
  const oraclePubkeyHex = hex.encode(bytes.subarray(off, off + 32));
  off += 32;

  const numSigs = readU16BE(bytes, off);
  off += 2;
  if (off + numSigs * 64 + 2 > bytes.length) throw new Error("kormir signatures truncated");
  const signaturesHex = [];
  for (let i = 0; i < numSigs; i++) {
    signaturesHex.push(hex.encode(bytes.subarray(off, off + 64)));
    off += 64;
  }

  const numOutcomes = readU16BE(bytes, off);
  off += 2;
  const outcomes = [];
  for (let i = 0; i < numOutcomes; i++) {
    const o = readDlcString(bytes, off);
    outcomes.push(o.value);
    off = o.next;
  }

  return { eventId, oraclePubkeyHex, signaturesHex, outcomes };
}

/**
 * Verify a `(kind: 88, kind: 89)` pair for `expectedEventId` and `expectedSlotEpoch`, returning
 * `{ oraclePubkeyHex, price, proof }`.
 */
export function verifySlotAttestationProof({
  announcementEvent,
  attestationEvent,
  expectedEventId,
  expectedSlotEpoch,
  allowedOracles = null,
}) {
  if (Number(announcementEvent?.kind) !== KIND_ORACLE_ANNOUNCEMENT) {
    throw new Error("Announcement event is not kind 88");
  }
  if (Number(attestationEvent?.kind) !== KIND_ORACLE_ATTESTATION) {
    throw new Error("Attestation event is not kind 89");
  }
  verifyNostrEventSig(announcementEvent);
  verifyNostrEventSig(attestationEvent);

  const eTags = (attestationEvent.tags || [])
    .filter((t) => Array.isArray(t) && t[0] === "e")
    .map((t) => String(t[1] || "").toLowerCase());
  if (!eTags.includes(String(announcementEvent.id).toLowerCase())) {
    throw new Error("Attestation e-tag does not reference announcement id");
  }

  const ann = parseKormirAnnouncement(announcementEvent.content);
  if (ann.eventId !== expectedEventId) {
    throw new Error(`Announcement event_id ${ann.eventId} != ${expectedEventId}`);
  }
  if (Number(ann.maturityEpoch) !== Number(expectedSlotEpoch)) {
    throw new Error(`Announcement maturity ${ann.maturityEpoch} != ${expectedSlotEpoch}`);
  }
  if (allowedOracles && !allowedOracles.has(ann.oraclePubkeyHex)) {
    throw new Error(`Oracle ${ann.oraclePubkeyHex} not in allowed quorum`);
  }

  const att = parseKormirAttestation(attestationEvent.content);
  if (att.eventId !== ann.eventId || att.oraclePubkeyHex !== ann.oraclePubkeyHex) {
    throw new Error("Attestation does not match announcement event_id / oracle key");
  }
  if (
    att.outcomes.length === 0 ||
    att.outcomes.length !== att.signaturesHex.length ||
    att.outcomes.length > ann.noncesHex.length
  ) {
    throw new Error("Attestation digit/signature count mismatch");
  }

  const pubBytes = hex.decode(att.oraclePubkeyHex);
  for (let i = 0; i < att.outcomes.length; i++) {
    const bit = att.outcomes[i];
    if (bit !== "0" && bit !== "1") {
      throw new Error(`Unexpected binary outcome digit: ${bit}`);
    }
    const sigHex = att.signaturesHex[i];
    if (sigHex.slice(0, 64) !== ann.noncesHex[i]) {
      throw new Error(`Attestation nonce mismatch at digit ${i}`);
    }
    const msg = taggedHash("DLC/oracle/attestation/v0", enc.encode(bit));
    if (!schnorr.verify(hex.decode(sigHex), msg, pubBytes)) {
      throw new Error(`Invalid BIP-340 attestation signature at digit ${i}`);
    }
  }

  const price = Number.parseInt(att.outcomes.join(""), 2);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid attested price ${price}`);
  }

  return {
    oraclePubkeyHex: ann.oraclePubkeyHex,
    price,
    proof: {
      announcement_event_json: JSON.stringify(announcementEvent),
      attestation_event_json: JSON.stringify(attestationEvent),
    },
  };
}

/** Attestations for a slot are looked for in this window after it (a Nostracle may attest late). */
export const SLOT_ATTESTATION_WINDOW_SECS = 6 * 3600;

/**
 * Which of these oracles still work: those that signed a price in the last `withinSecs`. A relay can
 * hide an oracle, but not invent one: the signature and its time are checked.
 */
export async function oraclesAnswering({ oraclePubsHex, relays, withinSecs = ORACLE_SEEN_SECS, timeoutMs = 5_000, nowSecs = Math.floor(Date.now() / 1000), query = queryRelays }) {
  const pubs = [...new Set((oraclePubsHex || []).map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
  if (!pubs.length || !relays?.length) return [];
  const since = nowSecs - withinSecs;
  const signed = await Promise.all(
    pubs.map(async (pub) => {
      const events = await query(withLegacyReadRelays(relays), { kinds: [KIND_ORACLE_ATTESTATION], authors: [pub], since, limit: 3 }, timeoutMs);
      return events.some((ev) => {
        try {
          if (ev.kind !== KIND_ORACLE_ATTESTATION || String(ev.pubkey).toLowerCase() !== pub) return false;
          if (!(ev.created_at >= since && ev.created_at <= nowSecs + 600)) return false;
          verifyNostrEventSig(ev);
          return true;
        } catch {
          return false;
        }
      });
    })
  );
  return pubs.filter((_, i) => signed[i]);
}

/** Run one REQ on every relay; resolve with the events seen (deduplicated by id) at EOSE or timeout. */
function queryRelays(relayUrls, filter, timeoutMs) {
  const byId = new Map();
  return Promise.all(
    relayUrls.map(
      (relayUrl) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws?.close(); } catch {}
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          try {
            ws = new WebSocket(relayUrl);
            const subId = `q-${Math.random().toString(16).slice(2, 8)}`;
            ws.onopen = () => ws.send(JSON.stringify(["REQ", subId, filter]));
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]?.id && !byId.has(frame[2].id)) {
                  byId.set(frame[2].id, frame[2]);
                } else if (frame[0] === "EOSE") {
                  finish();
                }
              } catch {}
            };
            ws.onerror = finish;
            ws.onclose = finish;
          } catch {
            finish();
          }
        })
    )
  ).then(() => [...byId.values()]);
}

/**
 * Fetch & cryptographically verify `kind: 88` + `kind: 89` proofs from Nostr relays for a
 * Blind Oracle slot `btc<cur>-<slotEpoch>`.
 */
export async function fetchSlotAttestationProofs({
  oraclePubsHex,
  currency = "USD",
  slotEpoch,
  relays,
  timeoutMs = 5000,
}) {
  const normalized = [...new Set((oraclePubsHex || []).map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
  const expectedEventId = `btc${String(currency || "USD").trim().toLowerCase()}-${Number(slotEpoch)}`;
  if (normalized.length === 0 || !relays?.length) {
    return { eventId: expectedEventId, proofs: [], pricesByOracle: new Map() };
  }
  const allowed = new Set(normalized);
  const readRelays = withLegacyReadRelays(relays);

  // Step 1: the kind:89 attestations published shortly after the slot. Query by time, not by
  // "newest N announcements": a slot's announcement can be days old (an hourly slot is announced
  // two days ahead) and fall outside any recent window.
  const attCandidates = await queryRelays(
    readRelays,
    {
      kinds: [KIND_ORACLE_ATTESTATION],
      authors: normalized,
      since: Number(slotEpoch),
      until: Number(slotEpoch) + SLOT_ATTESTATION_WINDOW_SECS,
      limit: 500,
    },
    timeoutMs
  );
  const attEvents = [];
  const annIdSet = new Set();
  for (const ev of attCandidates) {
    try {
      if (!allowed.has(String(ev.pubkey).toLowerCase())) continue;
      if (parseKormirAttestation(ev.content).eventId !== expectedEventId) continue;
    } catch {
      continue;
    }
    attEvents.push(ev);
    for (const t of ev.tags || []) {
      if (Array.isArray(t) && t[0] === "e" && /^[0-9a-f]{64}$/i.test(String(t[1]))) {
        annIdSet.add(String(t[1]).toLowerCase());
      }
    }
  }
  if (annIdSet.size === 0) {
    return { eventId: expectedEventId, proofs: [], pricesByOracle: new Map() };
  }

  // Step 2: the kind:88 announcements those attestations reference, by id.
  const annById = new Map();
  for (const ev of await queryRelays(readRelays, { ids: [...annIdSet] }, timeoutMs)) {
    if (ev?.kind === KIND_ORACLE_ANNOUNCEMENT && !annById.has(ev.id)) {
      annById.set(ev.id, { ev });
    }
  }

  const verifiedByOracle = new Map();
  for (const attEv of attEvents) {
    const eTagIds = (attEv.tags || [])
      .filter((t) => Array.isArray(t) && t[0] === "e")
      .map((t) => t[1]);
    for (const annId of eTagIds) {
      const entry = annById.get(annId);
      if (!entry) continue;
      try {
        const verified = verifySlotAttestationProof({
          announcementEvent: entry.ev,
          attestationEvent: attEv,
          expectedEventId,
          expectedSlotEpoch: slotEpoch,
          allowedOracles: allowed,
        });
        if (!verifiedByOracle.has(verified.oraclePubkeyHex)) {
          verifiedByOracle.set(verified.oraclePubkeyHex, verified);
        }
      } catch {}
    }
  }

  const proofs = [];
  const pricesByOracle = new Map();
  for (const [pk, entry] of verifiedByOracle.entries()) {
    proofs.push(entry.proof);
    pricesByOracle.set(pk, entry.price);
  }
  return { eventId: expectedEventId, proofs, pricesByOracle };
}
