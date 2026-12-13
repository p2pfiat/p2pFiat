// Where the watchtower sends a warning when a contract coin is onchain: a Nostr account the user
// reads outside this app. Off until the user sets one, because it tells the watchtower which
// account the positions belong to. Signed with the contract key, so nobody else can change it.
// The watchtower checks the same digest (watchtower/src/alerts.rs). Pure, for tests in Node.
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { npubToHex } from "./bug-report-config.js";

const LS_ALERT = "p2pfiat_watchtower_alert";
const enc = new TextEncoder();

/** `{ pubkey, at }`, with an empty pubkey once switched off; null when never set. */
export function getAlertAddress(storage = localStorage) {
  try {
    const v = JSON.parse(storage.getItem(LS_ALERT) || "null");
    return v && /^([0-9a-f]{64})?$/.test(v.pubkey) && Number(v.at) > 0 ? { pubkey: v.pubkey, at: Number(v.at) } : null;
  } catch {
    return null;
  }
}

/** Save an npub or 64-char hex pubkey; empty switches the warnings off. */
export function setAlertAddress(value, storage = localStorage, now = Date.now()) {
  const raw = String(value || "").trim();
  const pubkey = /^[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : npubToHex(raw);
  if (raw && !pubkey) throw new Error("Enter an npub1… or a 64-char hex pubkey");
  const old = getAlertAddress(storage);
  if ((old?.pubkey || "") === pubkey) return pubkey;
  // the watchtower keeps the newest, so each change must be later than the last
  const at = Math.max(Math.floor(now / 1000), (old?.at || 0) + 1);
  storage.setItem(LS_ALERT, JSON.stringify({ pubkey, at }));
  return pubkey;
}

export function alertDigest(outpoint, pubkey, createdAt) {
  const t = sha256(enc.encode("p2pfiat/watchtower-alert/v1"));
  const msg = enc.encode(`${outpoint}|${pubkey}|${createdAt}`);
  const all = new Uint8Array(t.length * 2 + msg.length);
  all.set(t);
  all.set(t, t.length);
  all.set(msg, t.length * 2);
  return sha256(all);
}

/** The package's `alert`. `sign` makes the contract key's BIP-340 signature of 32 bytes. */
export function signedAlert(outpoint, address, sign) {
  return {
    pubkey: address.pubkey,
    created_at: address.at,
    sig: hex.encode(sign(alertDigest(outpoint, address.pubkey, address.at))),
  };
}
