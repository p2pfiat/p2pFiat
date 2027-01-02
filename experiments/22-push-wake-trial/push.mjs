// Sends an empty Web Push (RFC 8030) signed with the receiver's own VAPID key (RFC 8292). No dependencies.
import { webcrypto as crypto } from "node:crypto";

const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];
const b64url = (b) => Buffer.from(b).toString("base64url");

/** The address comes from someone else: only the known push services are called, never another server. */
export function pushUrl(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.port || url.username || url.password || !PUSH_HOSTS.some((h) => h.test(url.hostname))) {
    throw new Error("Not an address of a known push service");
  }
  return url;
}

export async function pushRequest({ endpoint, vapid }, { ttlSecs, nowSecs = Math.floor(Date.now() / 1000) }) {
  const url = pushUrl(endpoint);
  const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", ...vapid }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64url(JSON.stringify({ aud: url.origin, exp: nowSecs + 3_600, sub: "https://p2pfiat.github.io" }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(`${head}.${body}`));
  const pub = b64url(Buffer.concat([Buffer.from([4]), Buffer.from(vapid.x, "base64url"), Buffer.from(vapid.y, "base64url")]));
  return {
    url: url.href,
    init: {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `vapid t=${head}.${body}.${b64url(sig)}, k=${pub}`, TTL: String(ttlSecs), Urgency: "high", "Content-Length": "0" },
    },
  };
}

export async function sendPush(target, opts) {
  const { url, init } = await pushRequest(target, opts);
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  return { status: res.status, text: res.ok ? "" : (await res.text()).slice(0, 200) };
}
