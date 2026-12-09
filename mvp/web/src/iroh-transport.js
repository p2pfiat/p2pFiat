/**
 * iroh as a fast lane to an LP, next to NIP-17 over Nostr relays.
 *
 * What travels is the same NIP-17 gift wrap as on Nostr (signed and encrypted end to end), only
 * over a QUIC stream through an iroh relay instead of through Nostr relays. Neither side learns the
 * other's IP address: in WebAssembly iroh has no IP transports, and the LP runs the same relay-only
 * build. The iroh relay does see both IPs, like a Nostr relay sees each side's.
 *
 * Routes come only from signed LP offers (never from oracles or peer orders), so a request to an
 * oracle never goes over iroh. Any failure falls back to Nostr with the same request id; the LP
 * dedups on it, so a request never runs twice.
 */

export const LS_IROH = "p2pfiat_iroh";
/** How long a failed route (or a failed endpoint start) is skipped before trying again. */
export const IROH_RETRY_AFTER_MS = 5 * 60_000;
const ONLINE_TIMEOUT_MS = 20_000; // in the background: no request waits for it

const routes = new Map(); // LP nostr pubkey hex -> { endpointId, relayUrl }
const failedUntil = new Map(); // route key -> ms
let endpointPromise = null;
let endpointReady = false;
let endpointFailedUntil = 0;

/** How long after the page finished loading iroh may start, at the earliest. */
export const IROH_START_DELAY_MS = 3_000;

/**
 * A device or connection where the iroh download (about 1 MB) and its upkeep cost more than they
 * bring: data saver on, a slow connection, or little memory. Nostr alone works there.
 */
export function isLowEndDevice(nav = globalThis.navigator) {
  const conn = nav?.connection;
  if (conn?.saveData) return true;
  if (["slow-2g", "2g", "3g"].includes(conn?.effectiveType)) return true;
  const mem = Number(nav?.deviceMemory);
  if (Number.isFinite(mem) && mem > 0 && mem <= 2) return true;
  return false;
}

/** The user's choice if they made one; otherwise on, except on a low-end device. */
export function irohEnabled({ storage = globalThis.localStorage, nav = globalThis.navigator } = {}) {
  let saved = null;
  try {
    saved = storage?.getItem(LS_IROH) ?? null;
  } catch {}
  if (saved === "1") return true;
  if (saved === "0") return false;
  return !isLowEndDevice(nav);
}

export function setIrohEnabled(on) {
  try {
    globalThis.localStorage?.setItem(LS_IROH, on ? "1" : "0");
  } catch {}
  if (!on) stopIroh();
}

/** Close the endpoint (iroh turned off); requests go over Nostr. */
export function stopIroh() {
  const p = endpointPromise;
  endpointPromise = null;
  endpointReady = false;
  p?.then((ep) => ep.close()).catch(() => {});
}

/** A route as an LP offer carries it, checked; null if malformed. */
export function parseIrohRoute(raw) {
  if (!raw || typeof raw !== "object") return null;
  const endpointId = String(raw.endpointId || "").toLowerCase();
  const relayUrl = String(raw.relayUrl || "");
  if (!/^[0-9a-f]{64}$/.test(endpointId)) return null;
  if (relayUrl.length > 256) return null;
  try {
    const u = new URL(relayUrl);
    if (u.protocol !== "https:" || u.username || u.password) return null;
  } catch {
    return null;
  }
  return { endpointId, relayUrl };
}

/** Remember the iroh route from a verified LP offer (the offer's signature binds it to the LP). */
export function rememberIrohRoute(lpPubHex, raw, createdAt = 0) {
  const route = parseIrohRoute(raw);
  if (!route || !/^[0-9a-f]{64}$/.test(String(lpPubHex || ""))) return;
  const at = Number(createdAt) || 0;
  const known = routes.get(lpPubHex);
  if (known && known.createdAt > at) return; // an older offer seen later
  routes.set(lpPubHex, { ...route, createdAt: at });
  // start iroh in the background, so the first request to this LP need not wait for it
  if (typeof document !== "undefined" && irohEnabled()) warmIroh();
}

let warmScheduled = false;

/**
 * Start the endpoint in the background, once the page has loaded and the browser is idle, so iroh
 * never slows the app's start. Requests use Nostr until it is online.
 */
export function warmIroh() {
  if (warmScheduled || endpointPromise) return;
  warmScheduled = true;
  const start = () => {
    warmScheduled = false;
    if (irohEnabled()) getEndpoint().catch(() => {});
  };
  const whenIdle = () =>
    setTimeout(() => {
      if (typeof globalThis.requestIdleCallback === "function") globalThis.requestIdleCallback(start, { timeout: 10_000 });
      else start();
    }, IROH_START_DELAY_MS);
  if (typeof document === "undefined" || document.readyState === "complete") whenIdle();
  else globalThis.addEventListener("load", whenIdle, { once: true });
}

export function irohRouteFor(lpPubHex) {
  const r = routes.get(lpPubHex);
  return r ? { endpointId: r.endpointId, relayUrl: r.relayUrl } : null;
}

export function forgetIrohRoutes() {
  routes.clear();
  failedUntil.clear();
}

const routeKey = (r) => `${r.endpointId}@${r.relayUrl}`;

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

async function startEndpoint() {
  const mod = await import("./iroh/iroh_rpc.js");
  await mod.default();
  const ep = await mod.bindIrohRpc([]);
  await withTimeout(ep.online(), ONLINE_TIMEOUT_MS, "iroh relay connect");
  return ep;
}

function getEndpoint(now = Date.now()) {
  if (!endpointPromise) {
    if (now < endpointFailedUntil) return Promise.reject(new Error("iroh unavailable"));
    endpointPromise = startEndpoint().then(
      (ep) => {
        endpointReady = true;
        return ep;
      },
      (err) => {
        endpointPromise = null;
        endpointFailedUntil = Date.now() + IROH_RETRY_AFTER_MS;
        throw err;
      }
    );
  }
  return endpointPromise;
}

/**
 * The direct transport for `lpPubHex`, or null when iroh is off, the LP has no route, its route
 * failed recently, or the endpoint is not online yet. `exchange(bytes, timeoutMs)` resolves with the reply bytes.
 */
export function irohDirectFor(lpPubHex, { now = Date.now(), endpoint = getEndpoint, ready = () => endpointReady } = {}) {
  if (!irohEnabled()) return null;
  const route = irohRouteFor(lpPubHex);
  if (!route) return null;
  if ((failedUntil.get(routeKey(route)) || 0) > now) return null;
  if (!ready()) {
    // still starting (or not started): this request goes over Nostr, a later one over iroh
    if (endpoint === getEndpoint) warmIroh();
    return null;
  }
  return {
    route,
    async exchange(bytes, timeoutMs) {
      try {
        const ep = await endpoint();
        return await withTimeout(ep.request(route.endpointId, route.relayUrl, bytes), timeoutMs, "iroh request");
      } catch (err) {
        failedUntil.set(routeKey(route), Date.now() + IROH_RETRY_AFTER_MS);
        throw err;
      }
    },
  };
}
