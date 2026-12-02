// Blossom (BUD-02 / BUD-11) decentralized profile photo upload to blossom.primal.net
// and cdn.satellite.earth, with client-side resize/EXIF stripping and SHA-256 verification.

import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, base64 } from "@scure/base";
import { computeEventId } from "./offerbook.js";

export const BLOSSOM_AUTH_KIND = 24242;
export const BLOSSOM_SERVERS = ["https://blossom.primal.net", "https://cdn.satellite.earth"];
export const BLOSSOM_MAX_BYTES = 5 * 1024 * 1024;
export const BLOSSOM_AUTH_TTL_SECS = 300;
export const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const enc = new TextEncoder();

export function sha256Hex(bytes) {
  return hex.encode(sha256(bytes));
}

export function validateImageBytes(bytes, mimeType = "image/jpeg", maxBytes = BLOSSOM_MAX_BYTES) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("Image file is empty");
  }
  if (bytes.length > maxBytes) {
    throw new Error(`Image too large (${(bytes.length / 1024 / 1024).toFixed(1)} MB; max ${Math.round(maxBytes / 1024 / 1024)} MB)`);
  }
  const normalized = String(mimeType || "").trim().toLowerCase().split(";")[0];
  if (!ALLOWED_IMAGE_TYPES.has(normalized)) {
    throw new Error(`Unsupported image type "${mimeType || "unknown"}" (use JPEG, PNG, WebP, or GIF)`);
  }
  return normalized;
}

/**
 * Build and sign a BUD-11 (`kind: 24242`) upload authorization event for `fileHash`.
 * Supports both local `privHex` signing and NIP-07 `window.nostr.signEvent`.
 */
export async function buildBlossomAuthEvent(
  nostrAccount,
  {
    sha256: fileHash,
    nowSecs = Math.floor(Date.now() / 1000),
    ttlSecs = BLOSSOM_AUTH_TTL_SECS,
    description = "Upload profile photo",
  } = {}
) {
  const pubHex = String(nostrAccount?.pubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pubHex)) throw new Error("Nostr account pubkey unavailable");
  const hash = String(fileHash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid file SHA-256 hash");

  const unsigned = {
    pubkey: pubHex,
    created_at: nowSecs,
    kind: BLOSSOM_AUTH_KIND,
    tags: [
      ["t", "upload"],
      ["x", hash],
      ["expiration", String(nowSecs + Math.max(30, Number(ttlSecs || BLOSSOM_AUTH_TTL_SECS)))],
    ],
    content: String(description || "Upload profile photo"),
  };

  if (nostrAccount.mode === "nip07" || !nostrAccount.privHex) {
    if (!globalThis.window?.nostr?.signEvent) {
      throw new Error("Nostr extension required to authorize Blossom photo upload");
    }
    return await globalThis.window.nostr.signEvent(unsigned);
  }

  const id = computeEventId(unsigned);
  const sig = hex.encode(schnorr.sign(hex.decode(id), hex.decode(String(nostrAccount.privHex).trim())));
  return { ...unsigned, id, sig };
}

export function encodeBlossomAuthHeader(signedEvent) {
  const jsonBytes = enc.encode(JSON.stringify(signedEvent));
  return `Nostr ${base64.encode(jsonBytes)}`;
}

export function parseBlossomDescriptor(json, expectedSha256) {
  const url = String(json?.url || "").trim();
  if (!/^https:\/\/\S+$/i.test(url)) {
    throw new Error("Blossom server returned invalid URL");
  }
  const want = String(expectedSha256 || "").trim().toLowerCase();
  if (json?.sha256 && String(json.sha256).trim().toLowerCase() !== want) {
    throw new Error("Blossom server returned mismatched SHA-256");
  }
  return {
    url,
    sha256: want,
    size: Number(json?.size || 0),
    type: String(json?.type || ""),
  };
}

/**
 * Upload validated image bytes in parallel to Blossom servers (`blossom.primal.net` +
 * `cdn.satellite.earth`) with one signed `kind: 24242` authorization header.
 */
export async function uploadToBlossomServers(
  bytes,
  {
    mimeType = "image/jpeg",
    nostrAccount,
    servers = BLOSSOM_SERVERS,
    fetchFn = globalThis.fetch,
    nowSecs,
    timeoutMs = 15_000,
  } = {}
) {
  if (typeof fetchFn !== "function") throw new Error("fetch unavailable");
  const cleanMime = validateImageBytes(bytes, mimeType);
  const fileHash = sha256Hex(bytes);
  const authEvent = await buildBlossomAuthEvent(nostrAccount, { sha256: fileHash, nowSecs });
  const authHeader = encodeBlossomAuthHeader(authEvent);

  const targets = Array.isArray(servers) && servers.length > 0 ? servers : BLOSSOM_SERVERS;
  const results = await Promise.all(
    targets.map(async (server) => {
      const endpoint = `${String(server).replace(/\/+$/, "")}/upload`;
      try {
        const init = {
          method: "PUT",
          headers: {
            Authorization: authHeader,
            "Content-Type": cleanMime,
          },
          body: bytes,
        };
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
          init.signal = AbortSignal.timeout(timeoutMs);
        }
        const res = await fetchFn(endpoint, init);
        if (!res.ok) {
          const reason = res.headers?.get?.("X-Reason") || res.statusText || `HTTP ${res.status}`;
          return { server, ok: false, error: `${res.status}: ${reason}` };
        }
        const json = await res.json();
        const descriptor = parseBlossomDescriptor(json, fileHash);
        return { server, ok: true, url: descriptor.url, descriptor };
      } catch (err) {
        return { server, ok: false, error: err?.message || String(err) };
      }
    })
  );

  const succeeded = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  const primary = succeeded[0];
  if (!primary) {
    const details = failed.map((r) => `${r.server}: ${r.error}`).join("; ");
    throw new Error(`Blossom upload failed (${details})`);
  }
  return { url: primary.url, sha256: fileHash, results, succeeded, failed };
}

/**
 * Resize an image file in the browser (max `512x512` JPEG) to keep profile avatars small
 * and strip EXIF/GPS metadata. Falls back cleanly for animated GIFs.
 */
export async function prepareProfileImageFile(file, { maxDim = 512, quality = 0.85 } = {}) {
  const mime = String(file?.type || "").trim().toLowerCase();
  if (!mime.startsWith("image/")) {
    throw new Error("Please select an image file (JPEG, PNG, WebP, or GIF)");
  }

  if (mime === "image/gif" && Number(file.size || 0) <= BLOSSOM_MAX_BYTES) {
    return { bytes: new Uint8Array(await file.arrayBuffer()), mimeType: "image/gif" };
  }

  if (typeof document !== "undefined" && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      try {
        const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0, w, h);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (blob) {
          return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: "image/jpeg" };
        }
      } finally {
        bitmap.close?.();
      }
    } catch {
      // Fall back to raw file bytes if browser canvas decode fails
    }
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  const validated = validateImageBytes(rawBytes, mime || "image/jpeg");
  return { bytes: rawBytes, mimeType: validated };
}
