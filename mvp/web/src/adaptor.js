// Adaptor signatures: a BIP-340 signature that is only valid once a secret is added to it.
//
// Whoever sees both the adaptor signature and the finished one can work out the secret. So two
// signatures made for the same secret are linked: who uses the one sets the other free.
// `T` is the secret's point, as a point or as compressed hex. Pure: used by the app, the LP and tests.
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";

const Point = schnorr.Point;
const G = Point.BASE;
const N = Point.Fn.ORDER;

const toBig = (bytes) => BigInt(`0x${hex.encode(bytes)}`);
const toBytes = (n) => hex.decode((((n % N) + N) % N).toString(16).padStart(64, "0"));
const xOnly = (point) => point.toBytes(true).subarray(1);
const isEven = (point) => point.toBytes(true)[0] === 2;
// a point can come from another copy of the library, which this one would not take
const pointOf = (T) => Point.fromHex(typeof T === "string" ? T : T.toHex(true));
const challenge = (rx, pubXOnly, msg32) => toBig(schnorr.utils.taggedHash("BIP0340/challenge", rx, pubXOnly, msg32)) % N;

function randomScalar() {
  while (true) {
    const k = toBig(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    if (k > 0n && k < N) return k;
  }
}

/** The adaptor signature `(R_x || s')` of `signer` ({ d, pubXOnly }) over `msg32`, for `T`. */
export function adaptorSign(signer, msg32, T) {
  const point = pointOf(T);
  while (true) {
    const k = randomScalar();
    const R = G.multiply(k).add(point);
    if (R.equals(Point.ZERO) || !isEven(R)) continue;
    const rx = xOnly(R);
    const s = (k + challenge(rx, signer.pubXOnly, msg32) * signer.d) % N;
    if (s !== 0n) return Uint8Array.from([...rx, ...toBytes(s)]);
  }
}

/** Whether adding the secret of `T` makes `sig` a valid signature of `pubXOnly` over `msg32`. */
export function adaptorVerify(sig, pubXOnly, msg32, T) {
  try {
    const rx = sig.subarray(0, 32);
    const s = toBig(sig.subarray(32, 64));
    if (sig.length !== 64 || s <= 0n || s >= N) return false;
    const P = Point.fromBytes(Uint8Array.from([0x02, ...pubXOnly]));
    const R = G.multiply(s).add(pointOf(T)).add(P.multiply((N - challenge(rx, pubXOnly, msg32)) % N));
    return isEven(R) && hex.encode(xOnly(R)) === hex.encode(rx);
  } catch {
    return false;
  }
}

/** The valid signature that `secret` makes of an adaptor signature. */
export function adaptorComplete(sig, secret) {
  return Uint8Array.from([...sig.subarray(0, 32), ...toBytes(toBig(sig.subarray(32, 64)) + secret)]);
}

/** The secret, from an adaptor signature and what it became; null when these two do not belong together. */
export function adaptorSecret(sig, completed, T) {
  if (![sig, completed].every((x) => x instanceof Uint8Array && x.length === 64)) return null;
  if (hex.encode(sig.subarray(0, 32)) !== hex.encode(completed.subarray(0, 32))) return null;
  const secret = (((toBig(completed.subarray(32, 64)) - toBig(sig.subarray(32, 64))) % N) + N) % N;
  return secret > 0n && G.multiply(secret).equals(pointOf(T)) ? secret : null;
}

/** A new secret of `signer`, with its adaptor signature over `msg32`: { secretHex, link: { pointHex, sigHex } }. */
export function newLink(signer, msg32) {
  const secret = randomScalar();
  const pointHex = G.multiply(secret).toHex(true);
  return { secretHex: hex.encode(toBytes(secret)), link: { pointHex, sigHex: hex.encode(adaptorSign(signer, msg32, pointHex)) } };
}

export const secretOf = (secretHex) => toBig(hex.decode(secretHex));
