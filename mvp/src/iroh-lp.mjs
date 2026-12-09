/**
 * The LP's iroh lane: the same relay-only WebAssembly build as the web app, run in Node.
 *
 * Relay only, so the LP never learns, sends or publishes its IP address: users see only its iroh
 * endpoint id and relay URL. The endpoint key is fresh at every start (nothing to keep secret on
 * disk); the signed offer announces it. Each stream carries one NIP-17 gift wrap in and one out, so
 * a request is authenticated and encrypted exactly as over Nostr.
 */
import fs from "node:fs";

const IROH_DIR = new URL("../web/src/iroh/", import.meta.url);
const ONLINE_TIMEOUT_MS = 30_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

let modPromise = null;
async function loadIroh() {
  if (!modPromise) {
    modPromise = (async () => {
      const mod = await import(new URL("iroh_rpc.js", IROH_DIR).href);
      await mod.default({ module_or_path: fs.readFileSync(new URL("iroh_rpc_bg.wasm", IROH_DIR)) });
      return mod;
    })();
  }
  return modPromise;
}

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

/** Bind a relay-only endpoint (`relayUrls` empty: iroh's public relays), online. */
export async function bindIroh(relayUrls = []) {
  const mod = await loadIroh();
  const ep = await mod.bindIrohRpc(relayUrls);
  await withTimeout(ep.online(), ONLINE_TIMEOUT_MS, "iroh relay connect");
  // the build has no IP transports; refuse to run if that ever changes
  if (ep.sharedIpAddrs().length > 0) {
    await ep.close().catch(() => {});
    throw new Error("iroh endpoint would share IP addresses; not starting it");
  }
  return ep;
}

/**
 * Serve gift-wrapped requests: `handleWrap(wrap)` returns the reply wrap (or null). Returns
 * `{ endpointId, route(), close() }`; `route()` is what the offer carries.
 */
export async function startIrohServer({ handleWrap, relayUrls = [] }) {
  const ep = await bindIroh(relayUrls);
  ep.serve(async (bytes) => {
    try {
      const reply = await handleWrap(JSON.parse(dec.decode(bytes)));
      return reply ? enc.encode(JSON.stringify(reply)) : new Uint8Array();
    } catch {
      return new Uint8Array();
    }
  });
  return {
    endpointId: ep.id,
    route() {
      const relayUrl = ep.relayUrl();
      return relayUrl ? { endpointId: ep.id, relayUrl } : null;
    },
    sharedIpAddrs: () => ep.sharedIpAddrs(),
    close: () => ep.close(),
  };
}
