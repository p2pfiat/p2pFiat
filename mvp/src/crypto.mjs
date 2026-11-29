//! Cryptographic helpers (secp256k1 even keys, BIP-340 Schnorr, adaptor sigs)
//! and live BTC/USD median spot price feed (Kraken, Coinbase, Bitstamp).

import crypto from "node:crypto";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import * as btc from "@scure/btc-signer";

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

function medianOf(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** DIA's BTC/USD quote (DIA has no EUR feed; its quotations are USD-denominated). */
async function fetchDiaUsd() {
  const r = await fetch(
    "https://api.diadata.org/v1/assetQuotation/Bitcoin/0x0000000000000000000000000000000000000000",
    { signal: AbortSignal.timeout(4000) }
  );
  return Number((await r.json()).Price);
}

/**
 * Direct EUR/USD rates from the exchanges, as quoted: USD per EUR (~1.09), sorted.
 * The exchange pairs quote USD per EUR, so a USD price converts to EUR by dividing.
 */
async function fetchUsdPerEurRates() {
  const fetchers = [
    async () => {
      const r = await fetch("https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD", {
        signal: AbortSignal.timeout(4000),
      });
      const j = await r.json();
      const entry = j.result?.ZEURZUSD || Object.values(j.result)[0];
      return Number(entry.c[0]);
    },
    async () => {
      const r = await fetch("https://api.coinbase.com/v2/prices/EUR-USD/spot", {
        signal: AbortSignal.timeout(4000),
      });
      return Number((await r.json()).data.amount);
    },
    async () => {
      const r = await fetch("https://www.bitstamp.net/api/v2/ticker/eurusd/", {
        signal: AbortSignal.timeout(4000),
      });
      return Number((await r.json()).last);
    },
  ];
  const results = await Promise.allSettled(fetchers.map((fn) => fn()));
  return results
    .filter((r) => r.status === "fulfilled" && Number.isFinite(r.value) && r.value > 0.5 && r.value < 5)
    .map((r) => r.value)
    .sort((a, b) => a - b);
}

/**
 * Median USD-per-EUR cross rate. Needs at least 3 FX feeds agreeing within 1%
 * (outliers dropped, then at least 3 must survive); otherwise null.
 */
function usdPerEurRate(rates) {
  if (rates.length < 3) return null;
  const m = medianOf(rates);
  const kept = rates.filter((x) => Math.abs(x - m) / m <= 0.01);
  if (kept.length < 3) return null;
  return medianOf(kept);
}

/**
 * Fetch live BTC/<FIAT> median spot price (USD or EUR) from Kraken, Coinbase, Bitstamp,
 * and DIA. DIA quotes BTC in USD only: used directly for USD; for EUR it is
 * cross-converted (usd ÷ usd-per-eur) with the median of the exchanges' direct
 * EUR/USD pairs, but only when at least 3 FX feeds agree within 1%.
 * Falls back to `fallbackPrice` if offline or fewer than 1 exchange responds.
 */
export async function fetchBtcSpot(currency = "USD", fallbackPrice) {
  const cur = String(currency || "USD").toUpperCase();
  const fb = fallbackPrice ?? (cur === "EUR" ? 88_000 : 95_000);
  const krakenPair = cur === "EUR" ? "XBTEUR" : "XBTUSD";
  const krakenKey = cur === "EUR" ? "XXBTZEUR" : "XXBTZUSD";
  const bitstampPair = cur === "EUR" ? "btceur" : "btcusd";

  const fetchers = [
    async () => {
      const r = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${krakenPair}`, {
        signal: AbortSignal.timeout(4000),
      });
      const j = await r.json();
      const entry = j.result[krakenKey] || Object.values(j.result)[0];
      return Number(entry.c[0]);
    },
    async () => {
      const r = await fetch(`https://api.coinbase.com/v2/prices/BTC-${cur}/spot`, {
        signal: AbortSignal.timeout(4000),
      });
      const j = await r.json();
      return Number(j.data.amount);
    },
    async () => {
      const r = await fetch(`https://www.bitstamp.net/api/v2/ticker/${bitstampPair}/`, {
        signal: AbortSignal.timeout(4000),
      });
      const j = await r.json();
      return Number(j.last);
    },
  ];
  // All network requests run concurrently: exchanges, DIA, and (for EUR) the FX pairs.
  const [results, dia, fxRates] = await Promise.all([
    Promise.allSettled(fetchers.map((fn) => fn())),
    fetchDiaUsd()
      .then((v) => (Number.isFinite(v) && v > 1000 ? v : null))
      .catch(() => null),
    cur === "EUR" ? fetchUsdPerEurRates().catch(() => []) : Promise.resolve([]),
  ]);
  const prices = results
    .filter((r) => r.status === "fulfilled" && Number.isFinite(r.value) && r.value > 1000)
    .map((r) => r.value)
    .sort((a, b) => a - b);

  // DIA quotes BTC in USD only: use it directly for USD; for EUR cross-convert
  // (usd ÷ usd-per-eur) when at least 3 EUR/USD FX feeds agree.
  if (dia !== null) {
    if (cur === "USD") {
      prices.push(dia);
    } else {
      const rate = usdPerEurRate(fxRates);
      if (rate !== null) prices.push(dia / rate);
    }
    prices.sort((a, b) => a - b);
  }

  if (prices.length === 0) return { price: fb, sources: 0, currency: cur };
  return { price: Math.round(medianOf(prices)), sources: prices.length, currency: cur };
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
