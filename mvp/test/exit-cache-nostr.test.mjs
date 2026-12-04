/**
 * Unit tests for gzip-compressed, NIP-44 self-encrypted, chunked Nostr exit cache backup
 * (`mvp/web/src/exit-cache-nostr.js`) integrated with `mvp/web/src/l1-exit.js`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { computeEventId } from "../web/src/offerbook.js";
import {
  createOfflineUnrollStore,
  exportOfflineUnrollBackup,
  importOfflineUnrollBackup,
} from "../web/src/l1-exit.js";
import {
  EXIT_CACHE_BACKUP_D_TAG,
  MAX_CHUNKS,
  exitCacheBackupDTag,
  exitCacheChunkDTag,
  formatByteSize,
  gzipCompress,
  gzipDecompress,
  encodeExitCachePayload,
  decodeExitCachePayload,
  verifySignedBackupEvent,
  buildExitCacheBackupEvents,
  reassembleExitCacheBackupEvents,
  loadExitCacheNostrMeta,
  saveExitCacheNostrMeta,
  clearExitCacheNostrMeta,
  publishExitCacheBackupToNostr,
  restoreExitCacheBackupFromNostr,
  exitCacheContentSha256,
} from "../web/src/exit-cache-nostr.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function makeKeypair(byteSeed) {
  const privBytes = new Uint8Array(32).fill(byteSeed);
  const privHex = hex.encode(privBytes);
  const pubHex = hex.encode(schnorr.getPublicKey(privBytes));
  return { privHex, pubHex };
}

function vtx(prevTxid, script, amount) {
  const tx = new btc.Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: hex.decode(prevTxid), index: 0 });
  tx.addOutput({ script: hex.decode(script), amount: BigInt(amount) });
  return { id: tx.id, psbt: Buffer.from(tx.toPSBT()).toString("base64") };
}

describe("exit-cache-nostr: gzip, formatting, and sizing", () => {
  it("formats byte sizes cleanly", () => {
    assert.equal(formatByteSize(0), "0 B");
    assert.equal(formatByteSize(512), "512 B");
    assert.equal(formatByteSize(2048), "2.0 KB");
    assert.equal(formatByteSize(1.5 * 1024 * 1024), "1.50 MB");
  });

  it("compresses realistic backup JSON with gzip and blocks decompression bombs", async () => {
    const sample = {
      v: 1,
      extraPsbts: Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `${i.toString(16).padStart(2, "0").repeat(32)}`,
          "cHNidP8BAHECAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAP////8=",
        ])
      ),
    };
    const encoded = await encodeExitCachePayload(sample, { useGzip: true });
    assert.equal(encoded.encoding, "gzip-b64");
    assert.ok(encoded.compressedBytes < encoded.rawBytes, "gzip should shrink repetitive JSON/PSBTs");

    const decoded = await decodeExitCachePayload({
      encoding: encoded.encoding,
      encoded: encoded.encoded,
      expectedSha256: encoded.sha256,
    });
    assert.deepEqual(decoded.parsed, sample);

    const gz = await gzipCompress(new TextEncoder().encode("A".repeat(4096)));
    await assert.rejects(() => gzipDecompress(gz, 512), /exceeds safety limit/i);
  });
});

describe("exit-cache-nostr: NIP-44 single & chunked encryption", () => {
  it("encrypts single-event backups so ciphertext leaks nothing and rejects wrong keys", async () => {
    const user = makeKeypair(0x11);
    const stranger = makeKeypair(0x22);
    const secretTxid = "de".repeat(32);
    const backup = { v: 1, unrollStore: { spending: { [`${secretTxid}:0`]: { value: 42_000 } } } };

    const built = await buildExitCacheBackupEvents(backup, {
      privHex: user.privHex,
      pubHex: user.pubHex,
      arkScope: "custom_ark_dev",
      createdAt: 1_700_000_000,
    });

    assert.equal(built.chunkCount, 1);
    assert.equal(built.events.length, 1);
    assert.equal(built.manifestDTag, `${EXIT_CACHE_BACKUP_D_TAG}__custom_ark_dev`);
    assert.deepEqual(built.chunkDTags, []);

    const [ev] = built.events;
    assert.equal(ev.kind, 30078);
    assert.equal(verifySignedBackupEvent(ev, user.pubHex), true);
    assert.equal(verifySignedBackupEvent(ev, stranger.pubHex), false);
    assert.equal(ev.content.includes(secretTxid), false, "ciphertext must not leak txid");

    const restored = await reassembleExitCacheBackupEvents(ev, [], {
      privHex: user.privHex,
      pubHex: user.pubHex,
    });
    assert.deepEqual(restored.backup, backup);
    assert.equal(restored.chunkCount, 1);

    await assert.rejects(
      () =>
        reassembleExitCacheBackupEvents(ev, [], {
          privHex: stranger.privHex,
          pubHex: stranger.pubHex,
        }),
      /Invalid Nostr exit cache|NIP-44/i
    );
  });

  it("auto-chunks large payloads, publishes chunks before manifest, and reassembles out of order", async () => {
    const user = makeKeypair(0x33);
    const entries = {};
    for (let i = 0; i < 60; i++) {
      entries[`${i.toString(16).padStart(2, "0")}${"ab".repeat(31)}:0`] = {
        value: 1000 + i,
        memo: `psbt-hop-${i}-${(i * 7919).toString(16)}`,
      };
    }
    const largeBackup = { v: 1, unrollStore: { spending: entries } };

    const built = await buildExitCacheBackupEvents(largeBackup, {
      privHex: user.privHex,
      pubHex: user.pubHex,
      createdAt: 1_700_000_123,
      maxChunkChars: 350, // Force multiple chunks on realistic data
    });

    assert.ok(built.chunkCount >= 3, `expected >= 3 chunks, got ${built.chunkCount}`);
    assert.equal(built.events.length, built.chunkCount + 1);
    assert.equal(built.chunkDTags[0], exitCacheChunkDTag(built.manifestDTag, 0));
    const manifestEv = built.events[built.events.length - 1];
    assert.equal(
      manifestEv.tags.find((t) => t[0] === "d")[1],
      exitCacheBackupDTag(""),
      "manifest event must be last so readers never observe partial state"
    );

    const chunkEvs = built.events.slice(0, -1).reverse(); // deliberate out-of-order delivery
    const restored = await reassembleExitCacheBackupEvents(manifestEv, chunkEvs, {
      privHex: user.privHex,
      pubHex: user.pubHex,
    });
    assert.deepEqual(restored.backup, largeBackup);
    assert.equal(restored.chunkCount, built.chunkCount);

    // Missing chunk must throw
    await assert.rejects(
      () =>
        reassembleExitCacheBackupEvents(manifestEv, chunkEvs.slice(1), {
          privHex: user.privHex,
          pubHex: user.pubHex,
        }),
      /missing chunk/i
    );

    // Tampered manifest signature must fail verification
    const forgedManifest = { ...manifestEv, sig: "00".repeat(64) };
    await assert.rejects(
      () =>
        reassembleExitCacheBackupEvents(forgedManifest, chunkEvs, {
          privHex: user.privHex,
          pubHex: user.pubHex,
        }),
      /Invalid Nostr exit cache manifest signature/i
    );

    // Enforces MAX_CHUNKS hard cap
    await assert.rejects(
      () =>
        buildExitCacheBackupEvents(largeBackup, {
          privHex: user.privHex,
          pubHex: user.pubHex,
          maxChunkChars: Math.max(10, Math.floor(largeBackup ? 500 / (MAX_CHUNKS + 2) : 10)),
          useGzip: false,
        }),
      /exceeds maximum Nostr backup size/i
    );
  });

  it("rejects stale chunks from an older snapshot and tampered sha256", async () => {
    const user = makeKeypair(0x44);
    const b1 = await buildExitCacheBackupEvents(
      { v: 1, tag: "snap1", pad: Array.from({ length: 40 }, (_, i) => `x-${i}-${(i * 13).toString(36)}`) },
      { privHex: user.privHex, pubHex: user.pubHex, maxChunkChars: 120, useGzip: false }
    );
    const b2 = await buildExitCacheBackupEvents(
      { v: 1, tag: "snap2", pad: Array.from({ length: 40 }, (_, i) => `y-${i}-${(i * 17).toString(36)}`) },
      { privHex: user.privHex, pubHex: user.pubHex, maxChunkChars: 120, useGzip: false }
    );
    assert.ok(b1.chunkCount >= 2 && b2.chunkCount >= 2);
    assert.notEqual(b1.snapshotId, b2.snapshotId);

    const manifest1 = b1.events[b1.events.length - 1];
    const mixedChunks = [b2.events[0], ...b1.events.slice(1, -1)];
    await assert.rejects(
      () => reassembleExitCacheBackupEvents(manifest1, mixedChunks, { privHex: user.privHex, pubHex: user.pubHex }),
      /missing chunk/i
    );

    const encRes = await encodeExitCachePayload({ v: 1, test: true }, { useGzip: true });
    await assert.rejects(
      () =>
        decodeExitCachePayload({
          encoding: encRes.encoding,
          encoded: encRes.encoded,
          expectedSha256: "ff".repeat(32),
        }),
      /SHA-256 mismatch/i
    );

    const badIdEv = { ...manifest1, id: computeEventId({ ...manifest1, content: "tampered" }) };
    assert.equal(verifySignedBackupEvent(badIdEv, user.pubHex), false);
  });
});

describe("exit-cache-nostr: relay publish/restore & verified importOfflineUnrollBackup", () => {
  it("publishes, deduplicates unchanged snapshots, restores across relays, and enforces wallet ownership on import", async () => {
    const user = makeKeypair(0x55);
    const storage = makeMemoryStorage();

    // Real Bitcoin v3 transactions encoded as PSBTs
    const own = "5120" + "11".repeat(32);
    const other = "5120" + "22".repeat(32);
    const contract = "5120" + "33".repeat(32);
    const parent = vtx("ee".repeat(32), "5120" + "44".repeat(32), 90_000);
    const mine = vtx(parent.id, own, 25_000);
    const theirs = vtx(parent.id, other, 30_000);
    const posCoin = vtx(parent.id, contract, 40_000);
    const chain = (leaf) => [
      { txid: "99".repeat(32), type: "COMMITMENT" },
      { txid: parent.id, type: "TREE" },
      { txid: leaf.id, type: "ARK" },
    ];

    const srcStore = createOfflineUnrollStore(storage, user.pubHex, "dev_server");
    srcStore.upsertSpending({
      outpoint: `${mine.id}:0`,
      txid: mine.id,
      vout: 0,
      value: 25_000,
      chain: chain(mine),
      psbtsByTxid: { [parent.id]: parent.psbt, [mine.id]: mine.psbt },
    });
    srcStore.upsertPosition({
      outpoint: `${posCoin.id}:0`,
      txid: posCoin.id,
      vout: 0,
      value: 40_000,
      chain: chain(posCoin),
      psbtsByTxid: { [posCoin.id]: posCoin.psbt },
    });

    const openPos = {
      positionId: "pos-1",
      status: "open",
      vtxoTxid: posCoin.id,
      vtxoVout: 0,
      contractPkScriptHex: contract,
      totalCollateralSats: 40_000,
    };

    const backupPkg = exportOfflineUnrollBackup({
      store: srcStore,
      positions: { [openPos.positionId]: openPos },
      arkInfo: { signerPubkey: "02" + "aa".repeat(32), unilateralExitDelay: 512, network: "mutinynet" },
      arkUrl: "https://dev.arkade.example",
    });
    // Inject an unrelated third-party coin into backup to ensure importOfflineUnrollBackup still rejects it
    backupPkg.unrollStore.spending[`${theirs.id}:0`] = {
      outpoint: `${theirs.id}:0`,
      txid: theirs.id,
      vout: 0,
      value: 30_000,
      chain: chain(theirs),
    };
    backupPkg.unrollStore.extraPsbts[theirs.id] = theirs.psbt;

    // Mock relay store keyed by replaceable `d`-tag
    const relayStore = new Map();
    const mockPublish = async (ev) => {
      const d = ev.tags.find((t) => t[0] === "d")[1];
      relayStore.set(d, ev);
      return { accepted: 2 };
    };
    const mockFetch = async (_relays, _pubHex, dTags) => {
      const out = new Map();
      for (const d of dTags) {
        if (relayStore.has(d)) out.set(d, relayStore.get(d));
      }
      return out;
    };

    const pubRes1 = await publishExitCacheBackupToNostr({
      backupObj: backupPkg,
      privHex: user.privHex,
      pubHex: user.pubHex,
      arkScope: "dev_server",
      relays: ["wss://relay.example"],
      storage,
      publishFn: mockPublish,
    });
    assert.equal(pubRes1.skipped, false);
    assert.equal(relayStore.has(exitCacheBackupDTag("dev_server")), true);

    const meta = loadExitCacheNostrMeta(storage, user.pubHex, "dev_server");
    assert.equal(meta.sha256, pubRes1.sha256);
    assert.equal(loadExitCacheNostrMeta(storage, user.pubHex, ""), null, "meta must isolate by arkScope");

    // Second publish of unchanged hash skips cleanly unless forced
    const pubRes2 = await publishExitCacheBackupToNostr({
      backupObj: backupPkg,
      privHex: user.privHex,
      pubHex: user.pubHex,
      arkScope: "dev_server",
      relays: ["wss://relay.example"],
      storage,
      publishFn: mockPublish,
    });
    assert.equal(pubRes2.skipped, true);
    assert.equal(pubRes2.reason, "unchanged");

    // A later export of the same cache has another `exportedAt`: still unchanged, not re-sent
    const publishedBefore = relayStore.get(exitCacheBackupDTag("dev_server")).id;
    const pubRes3 = await publishExitCacheBackupToNostr({
      backupObj: { ...backupPkg, exportedAt: backupPkg.exportedAt + 60_000 },
      privHex: user.privHex,
      pubHex: user.pubHex,
      arkScope: "dev_server",
      relays: ["wss://relay.example"],
      storage,
      publishFn: mockPublish,
    });
    assert.equal(pubRes3.skipped, true);
    assert.equal(pubRes3.reason, "unchanged");
    assert.equal(exitCacheContentSha256(backupPkg), exitCacheContentSha256({ ...backupPkg, exportedAt: 1 }));
    assert.equal(relayStore.get(exitCacheBackupDTag("dev_server")).id, publishedBefore);

    // A cache that lost a coin (spent and pruned) is a change and is published
    const prunedPkg = JSON.parse(JSON.stringify(backupPkg));
    delete prunedPkg.unrollStore.spending[`${theirs.id}:0`];
    const pubRes4 = await publishExitCacheBackupToNostr({
      backupObj: prunedPkg,
      privHex: user.privHex,
      pubHex: user.pubHex,
      arkScope: "dev_server",
      relays: ["wss://relay.example"],
      storage,
      publishFn: mockPublish,
    });
    assert.equal(pubRes4.skipped, false);
    assert.equal(loadExitCacheNostrMeta(storage, user.pubHex, "dev_server").contentSha256, exitCacheContentSha256(prunedPkg));
    // put the full backup back for the restore below
    await publishExitCacheBackupToNostr({
      backupObj: backupPkg,
      privHex: user.privHex,
      pubHex: user.pubHex,
      arkScope: "dev_server",
      relays: ["wss://relay.example"],
      storage,
      publishFn: mockPublish,
    });

    // Restore on a fresh device store
    const restored = await restoreExitCacheBackupFromNostr({
      privHex: user.privHex,
      pubHex: user.pubHex,
      arkScope: "dev_server",
      relays: ["wss://relay.example"],
      fetchFn: mockFetch,
      publishFn: mockPublish,
    });
    assert.equal(restored.found, true);

    const freshStorage = makeMemoryStorage();
    const dstStore = createOfflineUnrollStore(freshStorage, user.pubHex, "dev_server");
    const imp = importOfflineUnrollBackup(dstStore, restored.backup, {
      ownSpendingScriptHex: own,
      positionScripts: new Map([[`${posCoin.id}:0`, contract]]),
    });
    assert.deepEqual(imp, { spendingImported: 1, positionsImported: 1, psbtsImported: 3, rejected: 1 });
    assert.ok(dstStore.getSpending(`${mine.id}:0`));
    assert.ok(dstStore.getPosition(`${posCoin.id}:0`));
    assert.equal(dstStore.getSpending(`${theirs.id}:0`), null);

    // clearExitCacheNostrMeta wipes only backup meta entries
    saveExitCacheNostrMeta(storage, user.pubHex, "", { sha256: "abc" });
    clearExitCacheNostrMeta(storage);
    assert.equal(loadExitCacheNostrMeta(storage, user.pubHex, "dev_server"), null);
    assert.equal(loadExitCacheNostrMeta(storage, user.pubHex, ""), null);
    assert.ok(srcStore.getSpending(`${mine.id}:0`), "clearing Nostr meta must not delete unroll store");
  });
});
