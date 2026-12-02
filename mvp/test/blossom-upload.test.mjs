import { test } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex, base64 } from "@scure/base";
import { computeEventId } from "../web/src/offerbook.js";
import {
  BLOSSOM_AUTH_KIND,
  BLOSSOM_SERVERS,
  ALLOWED_IMAGE_TYPES,
  sha256Hex,
  validateImageBytes,
  buildBlossomAuthEvent,
  encodeBlossomAuthHeader,
  parseBlossomDescriptor,
  uploadToBlossomServers,
  prepareProfileImageFile,
} from "../web/src/blossom-upload.js";
import { mergeProfileContent } from "../web/src/nostr-account.js";

function testAccount(seedByte = 5) {
  const privBytes = new Uint8Array(32).fill(seedByte);
  const pubBytes = schnorr.getPublicKey(privBytes);
  return { mode: "local", privHex: hex.encode(privBytes), pubHex: hex.encode(pubBytes) };
}

test("validateImageBytes checks size and allowed image MIME types", () => {
  const sample = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
  for (const mime of ALLOWED_IMAGE_TYPES) {
    assert.equal(validateImageBytes(sample, mime), mime);
  }
  assert.throws(() => validateImageBytes(new Uint8Array(0), "image/jpeg"), /empty/);
  assert.throws(() => validateImageBytes(sample, "image/jpeg", 2), /too large/);
  assert.throws(() => validateImageBytes(sample, "image/svg+xml"), /Unsupported image type/);
  assert.throws(() => validateImageBytes(sample, "text/html"), /Unsupported image type/);
});

test("buildBlossomAuthEvent creates a valid signed kind:24242 BUD-11 Authorization header", async () => {
  const acct = testAccount(7);
  const img = Uint8Array.from([1, 2, 3, 4, 5, 6]);
  const hash = sha256Hex(img);
  const nowSecs = 1_800_000_000;

  const ev = await buildBlossomAuthEvent(acct, { sha256: hash, nowSecs, ttlSecs: 300 });
  assert.equal(ev.kind, BLOSSOM_AUTH_KIND);
  assert.equal(ev.pubkey, acct.pubHex);
  assert.equal(computeEventId(ev), ev.id);
  assert.equal(schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(acct.pubHex)), true);
  assert.deepEqual(ev.tags, [
    ["t", "upload"],
    ["x", hash],
    ["expiration", String(nowSecs + 300)],
  ]);

  const hdr = encodeBlossomAuthHeader(ev);
  assert.ok(hdr.startsWith("Nostr "));
  const decoded = JSON.parse(new TextDecoder().decode(base64.decode(hdr.slice(6))));
  assert.equal(decoded.id, ev.id);
  assert.equal(decoded.sig, ev.sig);
});

test("parseBlossomDescriptor validates https URL and SHA-256 integrity", () => {
  const hash = "ab".repeat(32);
  const ok = parseBlossomDescriptor({ url: `https://blossom.primal.net/${hash}.jpg`, sha256: hash, size: 1234 }, hash);
  assert.equal(ok.url, `https://blossom.primal.net/${hash}.jpg`);
  assert.equal(ok.size, 1234);

  assert.throws(() => parseBlossomDescriptor({ url: "http://insecure.example/x.jpg", sha256: hash }, hash), /invalid URL/);
  assert.throws(() => parseBlossomDescriptor({ url: "javascript:alert(1)", sha256: hash }, hash), /invalid URL/);
  assert.throws(() => parseBlossomDescriptor({ url: "https://blossom.primal.net/other.jpg", sha256: "cd".repeat(32) }, hash), /mismatched SHA-256/);
  // The URL must hold the file's hash and be on a host Pay Nearby cards load photos from
  assert.throws(() => parseBlossomDescriptor({ url: "https://blossom.primal.net/other.jpg" }, hash), /without the file's SHA-256/);
  assert.throws(
    () => parseBlossomDescriptor({ url: `https://some-cdn.example/${hash}.jpg`, sha256: hash }, hash),
    /host the app does not load photos from \(some-cdn\.example\)/
  );
  assert.equal(parseBlossomDescriptor({ url: `https://cdn.satellite.earth/${hash}.jpg` }, hash).url, `https://cdn.satellite.earth/${hash}.jpg`);
});

test("uploadToBlossomServers uploads to both blossom.primal.net and cdn.satellite.earth", async () => {
  assert.deepEqual(BLOSSOM_SERVERS, ["https://blossom.primal.net", "https://cdn.satellite.earth"]);
  const acct = testAccount(9);
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const expectedHash = sha256Hex(bytes);
  const calls = [];

  const mockFetch = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization, contentType: init.headers["Content-Type"], body: init.body });
    const host = new URL(url).origin;
    return {
      ok: true,
      status: 200,
      json: async () => ({ url: `${host}/${expectedHash}.png`, sha256: expectedHash, size: bytes.length, type: "image/png" }),
    };
  };

  const res = await uploadToBlossomServers(bytes, {
    mimeType: "image/png",
    nostrAccount: acct,
    nowSecs: 1_800_000_000,
    fetchFn: mockFetch,
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((c) => c.url),
    ["https://blossom.primal.net/upload", "https://cdn.satellite.earth/upload"]
  );
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].contentType, "image/png");
  assert.equal(calls[0].auth, calls[1].auth, "single signed Nostr auth event reused across servers");
  assert.equal(res.url, `https://blossom.primal.net/${expectedHash}.png`);
  assert.equal(res.succeeded.length, 2);
  assert.equal(res.failed.length, 0);
});

test("uploadToBlossomServers falls back to cdn.satellite.earth on partial failure and rejects total or tampered failures", async () => {
  const acct = testAccount(11);
  const bytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const expectedHash = sha256Hex(bytes);

  // Partial failure: Primal returns 500, Satellite succeeds
  const res = await uploadToBlossomServers(bytes, {
    mimeType: "image/jpeg",
    nostrAccount: acct,
    fetchFn: async (url) => {
      if (url.startsWith("https://blossom.primal.net")) {
        return { ok: false, status: 500, statusText: "Internal Error", headers: new Headers({ "X-Reason": "Primal busy" }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ url: `https://cdn.satellite.earth/${expectedHash}.jpg`, sha256: expectedHash }),
      };
    },
  });
  assert.equal(res.url, `https://cdn.satellite.earth/${expectedHash}.jpg`);
  assert.equal(res.succeeded.length, 1);
  assert.equal(res.failed.length, 1);
  assert.match(res.failed[0].error, /Primal busy/);

  // Tampered sha256 on 1 server + HTTP 413 on the other => rejects cleanly
  await assert.rejects(
    () =>
      uploadToBlossomServers(bytes, {
        mimeType: "image/jpeg",
        nostrAccount: acct,
        fetchFn: async (url) => {
          if (url.startsWith("https://blossom.primal.net")) {
            return { ok: true, status: 200, json: async () => ({ url: "https://blossom.primal.net/evil.jpg", sha256: "00".repeat(32) }) };
          }
          return { ok: false, status: 413, statusText: "Payload Too Large", headers: new Headers({ "X-Reason": "Quota exceeded" }) };
        },
      }),
    /mismatched SHA-256.*Quota exceeded/
  );
});

// A browser stand-in: createImageBitmap, and a canvas whose toBlob yields `out`.
function fakeEnv({ out = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), bitmapFails = false } = {}) {
  const drawn = [];
  return {
    drawn,
    createImageBitmap: async () => {
      if (bitmapFails) throw new Error("cannot decode");
      return { width: 4000, height: 3000, close() {} };
    },
    document: {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: (_b, _x, _y, w, h) => drawn.push([w, h]) }),
        toBlob: (cb, type) => cb(out ? { type, arrayBuffer: async () => out.buffer } : null),
      }),
    },
  };
}

const photo = (type = "image/jpeg") => ({
  type,
  size: 9,
  // what a phone photo holds: EXIF with a GPS position
  arrayBuffer: async () => new TextEncoder().encode("EXIF-GPS").buffer,
});

test("prepareProfileImageFile uploads only the redrawn JPEG, never the original file", async () => {
  const env = fakeEnv();
  const res = await prepareProfileImageFile(photo(), { env });
  assert.equal(res.mimeType, "image/jpeg");
  assert.deepEqual([...res.bytes], [0xff, 0xd8, 0xff, 0xd9]);
  assert.deepEqual(env.drawn, [[512, 384]], "scaled to at most 512 px");

  // An animated GIF is redrawn as well (its first frame), not passed through
  assert.equal((await prepareProfileImageFile(photo("image/gif"), { env: fakeEnv() })).mimeType, "image/jpeg");

  // When the browser cannot redraw it, nothing is returned to upload
  for (const bad of [fakeEnv({ bitmapFails: true }), fakeEnv({ out: null }), {}]) {
    await assert.rejects(() => prepareProfileImageFile(photo(), { env: bad }), /was not uploaded/);
  }
  await assert.rejects(() => prepareProfileImageFile({ type: "text/plain" }, { env }), /select an image/);
});

test("mergeProfileContent keeps every profile field the app does not set", () => {
  const existing = JSON.stringify({
    name: "alice",
    display_name: "Alice",
    about: "Bitcoiner",
    nip05: "alice@example.com",
    lud16: "alice@getalby.com",
    banner: "https://example.com/b.jpg",
    website: "https://alice.example",
  });
  const merged = JSON.parse(mergeProfileContent(existing, { name: "", picture: "https://image.nostr.build/a.jpg" }));
  assert.deepEqual(merged, { ...JSON.parse(existing), picture: "https://image.nostr.build/a.jpg" });

  const renamed = JSON.parse(mergeProfileContent(existing, { name: "Alice B" }));
  assert.equal(renamed.name, "Alice B");
  assert.equal(renamed.display_name, "Alice B");
  assert.equal(renamed.lud16, "alice@getalby.com");
  assert.equal(renamed.about, "Bitcoiner");

  // A new profile gets the default about; a broken one is treated as empty but stays non-new
  assert.equal(JSON.parse(mergeProfileContent("", { name: "Bob" })).about, "p2pFiat self-custody Arkade wallet user");
  assert.deepEqual(JSON.parse(mergeProfileContent("not json", { name: "Bob" })), { name: "Bob", display_name: "Bob" });
});
