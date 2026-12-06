//! Cryptographic helpers (secp256k1 even keys, BIP-340 Schnorr, adaptor sigs)
//! and live BTC/USD median spot price feed (Kraken, Coinbase, Bitstamp).

import crypto from "node:crypto";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import * as btc from "@scure/btc-signer";
import { fetchSpotReadings } from "../web/src/spot-methodology.js";

export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const G = schnorr.Point.BASE;

export function sha256(...parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

export function taggedHash(tag, ...parts) {
  const th = sha256(Buffer.from(tag, "utf8"));
  return sha256(th, th, ...parts);
}

export function bytesToBigInt(b) {
  return BigInt("0x" + hex.encode(b));
}

export function bigIntToBytes32(n) {
  const mod = ((n % N) + N) % N;
  return hex.decode(mod.toString(16).padStart(64, "0"));
}

export function pointToXOnly(pt) {
  const { x } = pt.toAffine();
  return hex.decode(x.toString(16).padStart(64, "0"));
}

export function hasEvenY(pt) {
  return (pt.toAffine().y & 1n) === 0n;
}

export function keyFromHex(privHex) {
  let d = bytesToBigInt(hex.decode(privHex.trim()));
  let pt = G.multiply(d);
  if (!hasEvenY(pt)) {
    d = N - d;
    pt = G.multiply(d);
  }
  return { d, privHex: hex.encode(bigIntToBytes32(d)), privBytes: bigIntToBytes32(d), pubXOnly: pointToXOnly(pt), pubHex: hex.encode(pointToXOnly(pt)), point: pt };
}

export function randomEvenKey() {
  while (true) {
    const priv = crypto.randomBytes(32);
    let d = bytesToBigInt(priv);
    if (d <= 0n || d >= N) continue;
    return keyFromHex(hex.encode(priv));
  }
}

export function schnorrSign(signer, msg32) {
  while (true) {
    const k = bytesToBigInt(crypto.randomBytes(32));
    if (k <= 0n || k >= N) continue;
    const R = G.multiply(k);
    if (!hasEvenY(R)) continue;
    const rx = pointToXOnly(R);
    const e = bytesToBigInt(taggedHash("BIP0340/challenge", rx, signer.pubXOnly, msg32)) % N;
    const s = (k + e * signer.d) % N;
    const sig = new Uint8Array(64);
    sig.set(rx, 0);
    sig.set(bigIntToBytes32(s), 32);
    return sig;
  }
}

/**
 * Create a 64-byte BIP-340 Schnorr adaptor signature `(R_x || s')` locked to adaptor point `T`.
 * Compatible with `ark-watchtower` (`AdaptorSig::complete`: `s = (s' + t) mod n`).
 */
export function adaptorSign(signer, msg32, adaptorPointT) {
  while (true) {
    const k = bytesToBigInt(crypto.randomBytes(32));
    if (k <= 0n || k >= N) continue;
    const Rprime = G.multiply(k);
    const R = Rprime.add(adaptorPointT);
    if (R.equals(schnorr.Point.ZERO) || !hasEvenY(R)) continue;
    const rx = pointToXOnly(R);
    const e = bytesToBigInt(taggedHash("BIP0340/challenge", rx, signer.pubXOnly, msg32)) % N;
    const sPrime = (k + e * signer.d) % N;
    if (sPrime === 0n) continue;
    const sig = new Uint8Array(64);
    sig.set(rx, 0);
    sig.set(bigIntToBytes32(sPrime), 32);
    return sig;
  }
}

/** Verify a 64-byte adaptor signature `(R_x || s')` against `pubXOnly`, `msg32`, and adaptor point `T`. */
export function adaptorVerify(adaptorSig64, pubXOnly, msg32, adaptorPointT) {
  try {
    const rx = adaptorSig64.subarray(0, 32);
    const sPrime = bytesToBigInt(adaptorSig64.subarray(32, 64));
    if (sPrime <= 0n || sPrime >= N) return false;
    const P = schnorr.Point.fromBytes(Uint8Array.from([0x02, ...pubXOnly]));
    const e = bytesToBigInt(taggedHash("BIP0340/challenge", rx, pubXOnly, msg32)) % N;
    const R = G.multiply(sPrime).add(adaptorPointT).add(P.multiply((N - e) % N));
    if (!hasEvenY(R)) return false;
    return hex.encode(pointToXOnly(R)) === hex.encode(rx);
  } catch {
    return false;
  }
}

/** Complete an adaptor signature `(R_x || s')` with oracle attestation scalar `t` -> standard BIP-340 sig. */
export function adaptorComplete(adaptorSig64, tScalarBigInt) {
  const sPrime = bytesToBigInt(adaptorSig64.subarray(32, 64));
  const s = (sPrime + tScalarBigInt) % N;
  const sig = new Uint8Array(64);
  sig.set(adaptorSig64.subarray(0, 32), 0);
  sig.set(bigIntToBytes32(s), 32);
  return sig;
}

/**
 * Derive a deterministic adaptor point `T` for a DLC outcome label under `(oraclePubXOnly, eventId, outcome)`.
 * When an oracle publishes `kind: 88` nonces `R_i`, `T` is computed from `R_i + e_i * P_O`;
 * for local/default contracts without a fetched announcement, this derives a verifiable secp256k1 point.
 */
export function deriveOutcomeAdaptorPoint(oraclePubXOnly, eventId, outcomeLabel) {
  const h = taggedHash(
    "p2pfiat/dlc-outcome",
    oraclePubXOnly,
    new TextEncoder().encode(String(eventId)),
    new TextEncoder().encode(String(outcomeLabel))
  );
  const scalar = (bytesToBigInt(h) % (N - 1n)) + 1n;
  return { scalar, point: G.multiply(scalar) };
}

export function encodeVarBytes(b) {
  if (b.length < 0xfd) return Uint8Array.from([b.length, ...b]);
  if (b.length <= 0xffff) return Uint8Array.from([0xfd, b.length & 0xff, (b.length >> 8) & 0xff, ...b]);
  throw new Error("script too long");
}

export function tapLeafHash(leafScript) {
  return taggedHash("TapLeaf", new Uint8Array([0xc0]), encodeVarBytes(leafScript));
}

export function tapscriptSighash(psbtTx, inputIdx, prevScripts, prevAmounts, leafScript) {
  return psbtTx.preimageWitnessV1(inputIdx, prevScripts, btc.SigHash.DEFAULT, prevAmounts, -1, leafScript, 0xc0);
}

export function attachTapscriptSig(psbtTx, inputIdx, pubXOnly, leafHash, sig) {
  const inp = psbtTx.getInput(inputIdx);
  const existing = inp.tapScriptSig ? [...inp.tapScriptSig] : [];
  existing.push([{ pubKey: pubXOnly, leafHash }, sig]);
  psbtTx.updateInput(inputIdx, { tapScriptSig: existing });
}

/**
 * Fetch live BTC/<FIAT> median spot price (USD or EUR) using the shared spot methodology:
 * Kraken, Coinbase, Bitstamp, Bitvavo (EUR), and DIA (directly for USD; for EUR
 * cross-converted via usd ÷ usd-per-eur using the median of 3 agreeing EUR/USD FX feeds),
 * with >5% single-source outlier filtering and median aggregation.
 * Falls back to `fallbackPrice` if offline or no source responds.
 */
export async function fetchBtcSpot(currency = "USD", fallbackPrice) {
  const cur = String(currency || "USD").toUpperCase();
  const fb = fallbackPrice ?? (cur === "EUR" ? 88_000 : 95_000);
  const res = await fetchSpotReadings(cur, {
    browserOnly: false,
    timeoutMs: 9000,
  });
  if (res.sources === 0 || !(res.price > 0)) return { price: fb, sources: 0, currency: cur };
  return { price: res.price, sources: res.sources, currency: cur };
}

export async function fetchBtcUsdSpot(fallbackUsd = 95_000) {
  return fetchBtcSpot("USD", fallbackUsd);
}

/** Compute fiat-pegged user payout in satoshis, clamped to `[dust, totalCollateral - dust]`. */
export function computeFiatPayoutSats(notionalFiat, spotFiat, totalCollateralSats, dustSats = 350n) {
  const raw = BigInt(Math.round((notionalFiat / spotFiat) * 1e8));
  const min = dustSats;
  const max = totalCollateralSats - dustSats;
  if (raw < min) return min;
  if (raw > max) return max;
  return raw;
}

export const computeUsdPayoutSats = computeFiatPayoutSats;
