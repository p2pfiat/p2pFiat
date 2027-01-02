// Events for the order book as apps and LPs of before January 2027 sent them.
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { computeEventId } from "../../web/src/offerbook.js";

/** An event with this content, signed. */
export function signedOffer(key, content, { createdAt = Math.floor(Date.now() / 1000), ttlSecs = 300, dTag = "offer" } = {}) {
  const e = {
    pubkey: key.pubHex,
    created_at: createdAt,
    kind: 38384,
    tags: [["d", dTag], ["t", "p2pfiat-offer"], ["pair", "BTC-USD"], ["expiration", String(createdAt + ttlSecs)]],
    content: JSON.stringify({ lpPubkey: key.pubHex, pair: "BTC-USD", currency: "USD", ...content }),
  };
  e.id = computeEventId(e);
  return { ...e, sig: hex.encode(schnorr.sign(hex.decode(e.id), hex.decode(key.privHex))) };
}
