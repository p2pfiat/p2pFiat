/**
 * Encrypted, gzip-compressed, auto-chunked offline L1 exit cache backup on Nostr.
 *
 * Compresses `exportOfflineUnrollBackup` JSON with gzip (`CompressionStream` when supported),
 * encrypts to self (`privHex` -> `pubHex`) via NIP-44 v2, and splits large payloads across
 * multiple replaceable NIP-78 (`kind: 30078`) events so every event stays safely below NIP-44's
 * 65,535-byte plaintext limit and relay size limits (~64 KB).
 */

import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, base64 } from "@scure/base";
import { getConversationKey, nip44Encrypt, nip44Decrypt } from "./nip17.js";
import { computeEventId, publishOfferEvent, withLegacyReadRelays } from "./offerbook.js";

export const EXIT_CACHE_BACKUP_D_TAG = "p2pfiat-exit-cache-v1";
export const EXIT_CACHE_META_PREFIX = "p2pfiat_exit_cache_nostr_meta_v1_";
export const MAX_CHUNK_PLAINTEXT_CHARS = 40_000;
export const MAX_CHUNKS = 32;
export const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function supportsGzip() {
  return typeof CompressionStream === "function" && typeof DecompressionStream === "function";
}

export function exitCacheBackupDTag(arkScope = "") {
  const s = String(arkScope || "").trim();
  return s ? `${EXIT_CACHE_BACKUP_D_TAG}__${s}` : EXIT_CACHE_BACKUP_D_TAG;
}

export function exitCacheChunkDTag(baseDTag, index) {
  return `${baseDTag}__c${index}`;
}

export function formatByteSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function runTransformStream(TransformCtor, format, inputBytes, maxOutBytes = 0) {
  if (typeof TransformCtor !== "function") {
    throw new Error(`Streaming ${format} is not supported in this environment`);
  }
  const ts = new TransformCtor(format);
  const writer = ts.writable.getWriter();
  const reader = ts.readable.getReader();
  const writePromise = (async () => {
    await writer.write(inputBytes);
    await writer.close();
  })();

  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxOutBytes > 0 && total > maxOutBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new Error("Decompressed exit cache exceeds safety limit");
      }
      chunks.push(value);
    }
    await writePromise;
  } catch (err) {
    writePromise.catch(() => {});
    throw err;
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export async function gzipCompress(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return runTransformStream(CompressionStream, "gzip", input, 0);
}

export async function gzipDecompress(bytes, maxBytes = MAX_DECOMPRESSED_BYTES) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return runTransformStream(DecompressionStream, "gzip", input, maxBytes);
}

export async function encodeExitCachePayload(backupObj, { useGzip = supportsGzip() } = {}) {
  const jsonText = JSON.stringify(backupObj);
  const rawBytes = enc.encode(jsonText);
  const payloadSha256 = hex.encode(sha256(rawBytes));

  if (useGzip && supportsGzip()) {
    const gzBytes = await gzipCompress(rawBytes);
    return {
      encoding: "gzip-b64",
      encoded: base64.encode(gzBytes),
      sha256: payloadSha256,
      rawBytes: rawBytes.length,
      compressedBytes: gzBytes.length,
    };
  }

  return {
    encoding: "raw",
    encoded: jsonText,
    sha256: payloadSha256,
    rawBytes: rawBytes.length,
    compressedBytes: rawBytes.length,
  };
}

export async function decodeExitCachePayload({
  encoding,
  encoded,
  expectedSha256,
  maxBytes = MAX_DECOMPRESSED_BYTES,
}) {
  let rawBytes;
  if (encoding === "gzip-b64") {
    const gzBytes = base64.decode(String(encoded || ""));
    rawBytes = await gzipDecompress(gzBytes, maxBytes);
  } else if (encoding === "raw") {
    rawBytes = enc.encode(String(encoded || ""));
    if (maxBytes > 0 && rawBytes.length > maxBytes) {
      throw new Error("Decompressed exit cache exceeds safety limit");
    }
  } else {
    throw new Error(`Unsupported exit cache encoding: ${encoding}`);
  }

  const actualSha256 = hex.encode(sha256(rawBytes));
  if (expectedSha256 && actualSha256 !== String(expectedSha256).toLowerCase()) {
    throw new Error("Exit cache SHA-256 mismatch");
  }

  const jsonText = dec.decode(rawBytes);
  const parsed = JSON.parse(jsonText);
  return {
    jsonText,
    parsed,
    rawBytes: rawBytes.length,
    sha256: actualSha256,
  };
}

export function verifySignedBackupEvent(ev, expectedPubHex) {
  if (!ev || ev.kind !== 30078 || typeof ev.id !== "string" || typeof ev.sig !== "string") {
    return false;
  }
  const pub = String(ev.pubkey || "").toLowerCase();
  if (!pub || (expectedPubHex && pub !== String(expectedPubHex).toLowerCase())) {
    return false;
  }
  try {
    if (computeEventId(ev) !== ev.id) return false;
    return schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(pub));
  } catch {
    return false;
  }
}

export async function buildExitCacheBackupEvents(
  backupObj,
  {
    privHex,
    pubHex,
    arkScope = "",
    createdAt = Math.floor(Date.now() / 1000),
    maxChunkChars = MAX_CHUNK_PLAINTEXT_CHARS,
    useGzip = supportsGzip(),
  } = {}
) {
  if (!privHex || !pubHex) {
    throw new Error("Nostr signing key is required to encrypt exit cache");
  }
  const cleanPub = String(pubHex).toLowerCase();
  const payload = await encodeExitCachePayload(backupObj, { useGzip });
  const baseDTag = exitCacheBackupDTag(arkScope);
  const snapshotId = payload.sha256.slice(0, 16);
  const convKey = getConversationKey(hex.decode(privHex), cleanPub);
  const privBytes = hex.decode(privHex);

  const signEvent = (dTag, plaintextObj) => {
    const encrypted = nip44Encrypt(JSON.stringify(plaintextObj), convKey);
    const unsigned = {
      pubkey: cleanPub,
      created_at: createdAt,
      kind: 30078,
      tags: [["d", dTag]],
      content: encrypted,
    };
    const id = computeEventId(unsigned);
    const sig = hex.encode(schnorr.sign(hex.decode(id), privBytes));
    return { ...unsigned, id, sig };
  };

  if (payload.encoded.length <= maxChunkChars) {
    const manifestEvent = signEvent(baseDTag, {
      v: 1,
      mode: "single",
      encoding: payload.encoding,
      snapshotId,
      sha256: payload.sha256,
      totalChunks: 1,
      totalBytes: payload.rawBytes,
      updatedAt: createdAt,
      data: payload.encoded,
    });
    return {
      events: [manifestEvent],
      chunkCount: 1,
      manifestDTag: baseDTag,
      chunkDTags: [],
      snapshotId,
      sha256: payload.sha256,
      rawBytes: payload.rawBytes,
      compressedBytes: payload.compressedBytes,
      encoding: payload.encoding,
      createdAt,
    };
  }

  const slices = [];
  for (let off = 0; off < payload.encoded.length; off += maxChunkChars) {
    slices.push(payload.encoded.slice(off, off + maxChunkChars));
  }
  if (slices.length > MAX_CHUNKS) {
    throw new Error(`Exit cache exceeds maximum Nostr backup size (${slices.length} chunks > ${MAX_CHUNKS})`);
  }

  const chunkDTags = slices.map((_, i) => exitCacheChunkDTag(baseDTag, i));
  const chunkEvents = slices.map((slice, i) =>
    signEvent(chunkDTags[i], {
      v: 1,
      kind: "chunk",
      snapshotId,
      index: i,
      totalChunks: slices.length,
      data: slice,
    })
  );
  const manifestEvent = signEvent(baseDTag, {
    v: 1,
    mode: "chunked",
    encoding: payload.encoding,
    snapshotId,
    sha256: payload.sha256,
    totalChunks: slices.length,
    totalBytes: payload.rawBytes,
    updatedAt: createdAt,
  });

  // Publish chunks before the manifest so readers never see a manifest pointing to missing chunks.
  return {
    events: [...chunkEvents, manifestEvent],
    chunkCount: slices.length,
    manifestDTag: baseDTag,
    chunkDTags,
    snapshotId,
    sha256: payload.sha256,
    rawBytes: payload.rawBytes,
    compressedBytes: payload.compressedBytes,
    encoding: payload.encoding,
    createdAt,
  };
}

export async function reassembleExitCacheBackupEvents(
  manifestEvent,
  chunkEvents = [],
  { privHex, pubHex, maxBytes = MAX_DECOMPRESSED_BYTES } = {}
) {
  if (!privHex || !pubHex) {
    throw new Error("Nostr key is required to decrypt exit cache");
  }
  const cleanPub = String(pubHex).toLowerCase();
  if (!verifySignedBackupEvent(manifestEvent, cleanPub)) {
    throw new Error("Invalid Nostr exit cache manifest signature");
  }
  const convKey = getConversationKey(hex.decode(privHex), cleanPub);
  const manifest = JSON.parse(nip44Decrypt(manifestEvent.content, convKey));
  if (!manifest || manifest.v !== 1 || typeof manifest.sha256 !== "string") {
    throw new Error("Unrecognized Nostr exit cache manifest");
  }

  if (manifest.mode === "single") {
    const decoded = await decodeExitCachePayload({
      encoding: manifest.encoding,
      encoded: manifest.data,
      expectedSha256: manifest.sha256,
      maxBytes,
    });
    return {
      backup: decoded.parsed,
      jsonText: decoded.jsonText,
      snapshotId: manifest.snapshotId || manifest.sha256.slice(0, 16),
      sha256: decoded.sha256,
      chunkCount: 1,
      rawBytes: decoded.rawBytes,
      encoding: manifest.encoding,
      createdAt: Number(manifestEvent.created_at || manifest.updatedAt || 0),
    };
  }

  if (manifest.mode !== "chunked") {
    throw new Error(`Unsupported Nostr exit cache mode: ${manifest.mode}`);
  }
  const totalChunks = Number(manifest.totalChunks);
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new Error(`Invalid Nostr exit cache chunk count: ${manifest.totalChunks}`);
  }

  const byIndex = new Map();
  for (const ev of chunkEvents || []) {
    if (!verifySignedBackupEvent(ev, cleanPub)) continue;
    let parsedChunk;
    try {
      parsedChunk = JSON.parse(nip44Decrypt(ev.content, convKey));
    } catch {
      continue;
    }
    if (
      !parsedChunk ||
      parsedChunk.v !== 1 ||
      parsedChunk.kind !== "chunk" ||
      parsedChunk.snapshotId !== manifest.snapshotId ||
      Number(parsedChunk.totalChunks) !== totalChunks ||
      typeof parsedChunk.data !== "string"
    ) {
      continue;
    }
    const idx = Number(parsedChunk.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= totalChunks) continue;
    const prev = byIndex.get(idx);
    if (!prev || Number(ev.created_at || 0) >= Number(prev.createdAt || 0)) {
      byIndex.set(idx, { data: parsedChunk.data, createdAt: Number(ev.created_at || 0), ev });
    }
  }

  const parts = [];
  for (let i = 0; i < totalChunks; i++) {
    const piece = byIndex.get(i);
    if (!piece) {
      throw new Error(`Incomplete Nostr exit cache backup: missing chunk ${i + 1}/${totalChunks}`);
    }
    parts.push(piece.data);
  }

  const decoded = await decodeExitCachePayload({
    encoding: manifest.encoding,
    encoded: parts.join(""),
    expectedSha256: manifest.sha256,
    maxBytes,
  });
  return {
    backup: decoded.parsed,
    jsonText: decoded.jsonText,
    snapshotId: manifest.snapshotId || manifest.sha256.slice(0, 16),
    sha256: decoded.sha256,
    chunkCount: totalChunks,
    rawBytes: decoded.rawBytes,
    encoding: manifest.encoding,
    createdAt: Number(manifestEvent.created_at || manifest.updatedAt || 0),
  };
}

function metaStorageKey(pubHex, arkScope = "") {
  const pub = String(pubHex || "").trim().toLowerCase();
  const s = String(arkScope || "").trim();
  if (!pub) return "";
  return s ? `${EXIT_CACHE_META_PREFIX}${pub}__${s}` : `${EXIT_CACHE_META_PREFIX}${pub}`;
}

export function loadExitCacheNostrMeta(storage, pubHex, arkScope = "") {
  const key = metaStorageKey(pubHex, arkScope);
  if (!storage || !key) return null;
  try {
    const parsed = JSON.parse(storage.getItem(key) || "null");
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveExitCacheNostrMeta(storage, pubHex, arkScope = "", meta = {}) {
  const key = metaStorageKey(pubHex, arkScope);
  if (!storage || !key) return;
  try {
    storage.setItem(key, JSON.stringify(meta));
  } catch {}
}

export function clearExitCacheNostrMeta(storage) {
  if (!storage) return;
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(EXIT_CACHE_META_PREFIX)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {}
}

function eventDTag(ev) {
  if (!Array.isArray(ev?.tags)) return "";
  const t = ev.tags.find((row) => Array.isArray(row) && row[0] === "d" && typeof row[1] === "string");
  return t ? t[1] : "";
}

export async function fetchLatestBackupEventsByDTags(relays, pubHex, dTags, timeoutMs = 4500) {
  const list = Array.from(new Set((dTags || []).filter(Boolean)));
  const cleanPub = String(pubHex || "").toLowerCase();
  const byTag = new Map();
  if (!cleanPub || !list.length || typeof WebSocket === "undefined") return byTag;

  const readRelays = withLegacyReadRelays(relays);
  await Promise.all(
    readRelays.map(
      (relayUrl) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            try {
              ws?.close();
            } catch {}
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          try {
            ws = new WebSocket(relayUrl);
            const subId = `exbk-${Math.random().toString(16).slice(2, 8)}`;
            ws.onopen = () => {
              ws.send(
                JSON.stringify([
                  "REQ",
                  subId,
                  { kinds: [30078], authors: [cleanPub], "#d": list, limit: Math.max(4, list.length * 3) },
                ])
              );
            };
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]) {
                  const ev = frame[2];
                  if (!verifySignedBackupEvent(ev, cleanPub)) return;
                  const d = eventDTag(ev);
                  if (!d || !list.includes(d)) return;
                  const prev = byTag.get(d);
                  if (
                    !prev ||
                    Number(ev.created_at || 0) > Number(prev.created_at || 0) ||
                    (Number(ev.created_at || 0) === Number(prev.created_at || 0) && String(ev.id) > String(prev.id))
                  ) {
                    byTag.set(d, ev);
                  }
                } else if (frame[0] === "EOSE") {
                  clearTimeout(timer);
                  finish();
                }
              } catch {}
            };
            ws.onerror = () => {
              clearTimeout(timer);
              finish();
            };
            ws.onclose = () => {
              clearTimeout(timer);
              finish();
            };
          } catch {
            clearTimeout(timer);
            finish();
          }
        })
    )
  );
  return byTag;
}

/**
 * A hash of what a backup holds, without its `exportedAt` time: equal for two exports of the same
 * cache, so an unchanged cache is not published again.
 */
export function exitCacheContentSha256(backupObj) {
  const { exportedAt: _ignored, ...content } = backupObj || {};
  return hex.encode(sha256(enc.encode(JSON.stringify(content))));
}

export async function publishExitCacheBackupToNostr({
  backupObj,
  privHex,
  pubHex,
  arkScope = "",
  relays,
  storage = null,
  force = false,
  publishFn = publishOfferEvent,
} = {}) {
  const contentSha256 = exitCacheContentSha256(backupObj);
  const prevMeta = loadExitCacheNostrMeta(storage, pubHex, arkScope);
  if (!force && prevMeta?.contentSha256 === contentSha256) {
    return { skipped: true, reason: "unchanged", contentSha256 };
  }
  const built = await buildExitCacheBackupEvents(backupObj, { privHex, pubHex, arkScope });

  let minAckCount = Infinity;
  for (const ev of built.events) {
    const res = await publishFn(ev, relays);
    const acked = Number(res?.accepted ?? res?.okRelays?.length ?? (res ? 1 : 0));
    if (acked < 1) {
      throw new Error("No Nostr relay accepted the encrypted exit cache backup");
    }
    if (acked < minAckCount) minAckCount = acked;
  }

  saveExitCacheNostrMeta(storage, pubHex, arkScope, {
    sha256: built.sha256,
    contentSha256,
    snapshotId: built.snapshotId,
    backedUpAt: Math.floor(Date.now() / 1000),
    chunkCount: built.chunkCount,
    rawBytes: built.rawBytes,
    compressedBytes: built.compressedBytes,
    encoding: built.encoding,
  });

  return {
    skipped: false,
    acceptedRelays: Number.isFinite(minAckCount) ? minAckCount : 1,
    ...built,
  };
}

export async function restoreExitCacheBackupFromNostr({
  privHex,
  pubHex,
  arkScope = "",
  relays,
  timeoutMs = 4500,
  fetchFn = fetchLatestBackupEventsByDTags,
  publishFn = publishOfferEvent,
} = {}) {
  if (!privHex || !pubHex) return { found: false };
  const cleanPub = String(pubHex).toLowerCase();
  const manifestDTag = exitCacheBackupDTag(arkScope);
  const firstMap = await fetchFn(relays, cleanPub, [manifestDTag], timeoutMs);
  const manifestEv = firstMap.get(manifestDTag);
  if (!manifestEv) return { found: false };

  const convKey = getConversationKey(hex.decode(privHex), cleanPub);
  if (!verifySignedBackupEvent(manifestEv, cleanPub)) {
    throw new Error("Invalid Nostr exit cache manifest signature");
  }
  const manifestPreview = JSON.parse(nip44Decrypt(manifestEv.content, convKey));

  let chunkEvs = [];
  if (manifestPreview?.mode === "chunked") {
    const totalChunks = Number(manifestPreview.totalChunks);
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
      throw new Error(`Invalid Nostr exit cache chunk count: ${manifestPreview.totalChunks}`);
    }
    const chunkDTags = Array.from({ length: totalChunks }, (_, i) => exitCacheChunkDTag(manifestDTag, i));
    const chunkMap = await fetchFn(relays, cleanPub, chunkDTags, timeoutMs);
    chunkEvs = chunkDTags.map((tag) => chunkMap.get(tag)).filter(Boolean);
  }

  const reassembled = await reassembleExitCacheBackupEvents(manifestEv, chunkEvs, {
    privHex,
    pubHex: cleanPub,
  });

  // Best-effort self-migration of valid events onto the user's current relays.
  if (typeof publishFn === "function" && Array.isArray(relays) && relays.length > 0) {
    for (const ev of [...chunkEvs, manifestEv]) {
      publishFn(ev, relays).catch(() => {});
    }
  }

  return {
    found: true,
    ...reassembled,
    compressedBytes: manifestPreview?.mode === "single"
      ? String(manifestPreview.data || "").length
      : reassembled.jsonText.length,
  };
}
