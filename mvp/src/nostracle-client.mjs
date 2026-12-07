/**
 * Real `nostracle` (kormir 1.1.2 / draft DLC oracle NIP kind 88) announcement parser,
 * BIP-340 verification, live Nostr relay fetcher, and kormir digit-decomposition
 * adaptor point math (`DLC/oracle/attestation/v0`).
 */

import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { N, taggedHash, bytesToBigInt } from "./crypto.mjs";
import { DEFAULT_RELAYS } from "./offerbook.mjs";

import {
  parseKormirAnnouncement,
  parseKormirAttestation,
} from "../web/src/nostracle-client.js";

// One parser for the app and the LP: kormir's rust-dlc wire format.
export {
  parseKormirAnnouncement,
  parseKormirAttestation,
  verifySlotAttestationProof,
  fetchSlotAttestationProofs,
} from "../web/src/nostracle-client.js";

export const KIND_ORACLE_ANNOUNCEMENT = 88;
export const KIND_ORACLE_ATTESTATION = 89;

const enc = new TextEncoder();

/**
 * Compute the exact kormir / DLC-spec adaptor point `T` for a binary outcome prefix
 * (e.g. `"0000111001"`) using the real `kind: 88` announcement nonces `R_0..R_{k-1}`:
 *
 *   T = sum_{i=0..prefix.length-1} ( R_i + H("BIP0340/challenge", R_i || P_O || H("DLC/oracle/attestation/v0", bit_i)) * P_O )
 *
 * Byte-for-byte compatible with `nostracle` (`kormir 1.1.2`) and `ark-watchtower` (`sum_attestation_scalars`).
 */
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
 * Convert an integer fiat price to a binary prefix of length `prefixLen` (out of `numDigits` bits).
 * E.g. for `numDigits = 20, prefixLen = 10`, each bucket spans `2^10 = 1024` fiat units.
 */
export function priceToBinaryPrefix(priceInt, numDigits = 20, prefixLen = 10) {
  const clamped = Math.max(0, Math.min((1 << numDigits) - 1, Math.round(priceInt)));
  return clamped.toString(2).padStart(numDigits, "0").slice(0, prefixLen);
}

/**
 * Fetch the nearest upcoming verified `kind: 88` announcement for `(oraclePubkeyHex, unit)` from Nostr relays.
 */
export async function fetchLatestNostracleAnnouncement({
  oraclePubkeyHex,
  unit = "USD",
  relays = DEFAULT_RELAYS,
  timeoutMs = 3000,
}) {
  if (!oraclePubkeyHex || !relays?.length) return null;
  const nowSecs = Math.floor(Date.now() / 1000);
  const found = [];

  await Promise.all(
    relays.map(
      (relayUrl) =>
        new Promise((resolve) => {
          let ws;
          let doneFlag = false;
          const finish = () => {
            if (doneFlag) return;
            doneFlag = true;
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
                  "k88",
                  { kinds: [KIND_ORACLE_ANNOUNCEMENT], authors: [oraclePubkeyHex], limit: 30 },
                ])
              );
            };
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]?.kind === KIND_ORACLE_ANNOUNCEMENT) {
                  const parsed = parseKormirAnnouncement(frame[2].content);
                  if (
                    parsed.oraclePubkeyHex === oraclePubkeyHex &&
                    parsed.unit.toUpperCase() === unit.toUpperCase() &&
                    parsed.maturityEpoch > nowSecs
                  ) {
                    found.push({ ...parsed, nostrEventId: frame[2].id });
                  }
                } else if (frame[0] === "EOSE") {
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

  if (found.length === 0) return null;
  // Pick the nearest future maturity (or closest to 24h)
  found.sort((a, b) => a.maturityEpoch - b.maturityEpoch);
  return found[0];
}
