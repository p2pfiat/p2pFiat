// Pure Arkade server & Esplora explorer configuration, URL validation, and per-server
// storage scoping. Zero DOM imports so Node unit tests can exercise it directly.

export const LS_ARK_SERVER_CONFIG = "p2pfiat_ark_server_v1";
export const DEFAULT_ARK_URL = "https://mutinynet.arkade.sh";
export const DEFAULT_ESPLORA_URL = "https://mutinynet.com/api";

export const ARK_SERVER_PRESETS = {
  mutinynet: {
    id: "mutinynet",
    label: "Arkade Mutinynet (Testnet · Default)",
    arkUrl: DEFAULT_ARK_URL,
    esploraUrl: DEFAULT_ESPLORA_URL,
    network: "mutinynet",
    badge: "Mutinynet",
  },
  mainnet: {
    id: "mainnet",
    label: "Arkade Mainnet (experimental: real bitcoin, no LPs yet)",
    arkUrl: "https://arkade.computer",
    esploraUrl: "https://mempool.space/api",
    network: "bitcoin",
    badge: "Mainnet",
  },
};

/**
 * Validate and normalize an HTTP(S) server base URL (stripping trailing slashes).
 * Plain `http:` is restricted to `localhost` and `127.0.0.1` for local dev/regtest.
 */
export function normalizeServerUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) throw new Error("Server URL cannot be empty");
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Invalid URL: ${s}`);
  }
  const host = String(u.hostname || "").toLowerCase();
  const isLocal = host === "localhost" || host === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocal)) {
    throw new Error("URL must use https:// (or http:// for localhost / 127.0.0.1)");
  }
  return u.toString().replace(/\/+$/, "");
}

/**
 * Deterministic storage scope suffix per Arkade server URL.
 * Returns `""` for the default Mutinynet server so existing browser data stays intact.
 */
export function arkServerScopeKey(arkUrl = DEFAULT_ARK_URL) {
  let normalized;
  try {
    normalized = normalizeServerUrl(arkUrl);
  } catch {
    return "";
  }
  if (normalized === DEFAULT_ARK_URL) return "";
  try {
    const u = new URL(normalized);
    const raw = `${u.host}${u.pathname === "/" ? "" : u.pathname}`.toLowerCase();
    return raw.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  } catch {
    return "";
  }
}

/** Suffix a base localStorage key when connected to a non-default Arkade server. */
export function scopedStorageKey(baseKey, arkUrl = DEFAULT_ARK_URL) {
  const scope = arkServerScopeKey(arkUrl);
  return scope ? `${baseKey}__${scope}` : baseKey;
}

/** Select the `@scure/btc-signer` network parameters matching `networkName`. */
export function btcNetworkFor(networkName, btcModule) {
  const n = String(networkName || "mutinynet").toLowerCase();
  return n === "bitcoin" || n === "mainnet" ? btcModule.NETWORK : btcModule.TEST_NETWORK;
}

/** Return the Bech32m Ark address HRP (`ark` or `tark`) for `networkName`. */
export function arkAddressPrefixFor(networkName) {
  const n = String(networkName || "mutinynet").toLowerCase();
  return n === "bitcoin" || n === "mainnet" ? "ark" : "tark";
}

/** Short human badge label shown in the top bar for the active Arkade server/network. */
export function networkBadgeLabel(networkName, arkUrl = DEFAULT_ARK_URL) {
  const n = String(networkName || "").toLowerCase();
  if (n === "bitcoin" || n === "mainnet") return "Mainnet";
  if (n === "mutinynet") return "Mutinynet";
  if (n === "signet") return "Signet";
  if (n === "testnet" || n === "testnet4") return "Testnet";
  if (n === "regtest") return "Regtest";
  try {
    return new URL(normalizeServerUrl(arkUrl)).hostname || "Custom";
  } catch {
    return "Custom";
  }
}

function inferNetwork(arkUrl, esploraUrl, explicitNetwork, presetId) {
  if (explicitNetwork) return String(explicitNetwork).trim().toLowerCase();
  if (presetId && ARK_SERVER_PRESETS[presetId]) return ARK_SERVER_PRESETS[presetId].network;
  const esp = String(esploraUrl || "").toLowerCase();
  const ark = String(arkUrl || "").toLowerCase();
  const isPublicMainnetEsplora =
    (esp.includes("mempool.space/api") || esp.includes("blockstream.info/api")) &&
    !esp.includes("testnet") &&
    !esp.includes("signet") &&
    !esp.includes("mutinynet");
  if (isPublicMainnetEsplora || ark.includes("arkade.computer")) return "bitcoin";
  return "mutinynet";
}

function matchPresetId(arkUrl, esploraUrl, preferredId) {
  if (preferredId && ARK_SERVER_PRESETS[preferredId]) {
    const p = ARK_SERVER_PRESETS[preferredId];
    if (p.arkUrl === arkUrl && p.esploraUrl === esploraUrl) return preferredId;
  }
  for (const [id, p] of Object.entries(ARK_SERVER_PRESETS)) {
    if (p.arkUrl === arkUrl && p.esploraUrl === esploraUrl) return id;
  }
  return "custom";
}

/** Load the active Arkade + Esplora configuration, falling back safely to Mutinynet. */
export function loadArkServerConfig(storage) {
  const fallback = {
    presetId: "mutinynet",
    arkUrl: DEFAULT_ARK_URL,
    esploraUrl: DEFAULT_ESPLORA_URL,
    network: "mutinynet",
  };
  if (!storage || typeof storage.getItem !== "function") return fallback;
  try {
    const raw = storage.getItem(LS_ARK_SERVER_CONFIG);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    const arkUrl = normalizeServerUrl(parsed.arkUrl);
    const esploraUrl = normalizeServerUrl(parsed.esploraUrl);
    const presetId = matchPresetId(arkUrl, esploraUrl, parsed.presetId);
    const network = inferNetwork(arkUrl, esploraUrl, parsed.network, presetId);
    return { presetId, arkUrl, esploraUrl, network };
  } catch {
    return fallback;
  }
}

/** Validate, normalize, and persist Arkade + Esplora URLs in browser storage. */
export function saveArkServerConfig(storage, cfg = {}) {
  const preset = cfg.presetId && ARK_SERVER_PRESETS[cfg.presetId] ? ARK_SERVER_PRESETS[cfg.presetId] : null;
  const arkUrl = normalizeServerUrl(cfg.arkUrl || preset?.arkUrl);
  const esploraUrl = normalizeServerUrl(cfg.esploraUrl || preset?.esploraUrl);
  const presetId = matchPresetId(arkUrl, esploraUrl, cfg.presetId);
  const network = inferNetwork(arkUrl, esploraUrl, cfg.network, presetId);
  const saved = { presetId, arkUrl, esploraUrl, network };
  if (storage && typeof storage.setItem === "function") {
    try {
      storage.setItem(LS_ARK_SERVER_CONFIG, JSON.stringify(saved));
    } catch {}
  }
  return saved;
}

/** The network is Bitcoin mainnet: real money. */
export function isMainnetNetwork(network) {
  const n = String(network || "").trim().toLowerCase();
  return n === "bitcoin" || n === "mainnet";
}

/**
 * The warning before switching to Bitcoin mainnet. p2pFiat runs its LPs, Nostracles and watchtower
 * on Mutinynet only, and its forced exits are not yet proven live: on mainnet a user can hold and
 * send bitcoin, but cannot open a position, and may not be able to get funds out by force.
 */
export const MAINNET_WARNING =
  "Bitcoin mainnet is experimental in p2pFiat and uses real bitcoin.\n\n" +
  "There are no LPs, Nostracles or watchtower on mainnet yet: you cannot open a USD/EUR position there, " +
  "and the emergency exits are not yet proven live.\n\n" +
  "Only continue with amounts you can afford to lose.";

/** Warn the user before switching away from an Arkade server that holds open DLCs or Spending sats. */
export function summarizeArkSwitchWarning({
  currentArkUrl,
  nextArkUrl,
  openPositionsCount = 0,
  spendingSats = 0,
} = {}) {
  let cur = String(currentArkUrl || "").trim();
  let next = String(nextArkUrl || "").trim();
  try {
    cur = normalizeServerUrl(cur);
  } catch {}
  try {
    next = normalizeServerUrl(next);
  } catch {}
  if (!cur || !next || cur === next) return null;
  const posN = Math.max(0, Math.round(Number(openPositionsCount) || 0));
  const sats = Math.max(0, Math.round(Number(spendingSats) || 0));
  if (posN === 0 && sats === 0) return null;
  const parts = [];
  if (posN > 0) parts.push(`${posN} open DLC position${posN === 1 ? "" : "s"}`);
  if (sats > 0) parts.push(`${sats.toLocaleString("en-US")} Spending sats`);
  return (
    `Switching from ${cur} to ${next}:\n\n` +
    `You still have ${parts.join(" and ")} on the current Arkade server. ` +
    `They stay safely stored for that server and will reappear if you switch back.`
  );
}

/** Probe `/v1/info` on a candidate Arkade server to verify reachability and discover `network` & `signerPubkey`. */
export async function probeArkServer(arkUrl, fetchFn = fetch, timeoutMs = 6_000) {
  let normalized;
  try {
    normalized = normalizeServerUrl(arkUrl);
  } catch (err) {
    return { ok: false, arkUrl: String(arkUrl || "").trim(), error: err?.message || "Invalid URL" };
  }
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(`${normalized}/v1/info`, ctrl ? { signal: ctrl.signal } : undefined);
    if (!res?.ok) throw new Error(`HTTP ${res?.status || "error"}`);
    const info = await res.json();
    if (!info?.signerPubkey) throw new Error("Missing signerPubkey in /v1/info");
    return {
      ok: true,
      arkUrl: normalized,
      info,
      network: String(info.network || "mutinynet").toLowerCase(),
      signerPubkey: String(info.signerPubkey),
    };
  } catch (err) {
    return {
      ok: false,
      arkUrl: normalized,
      error: err?.name === "AbortError" ? "Request timed out" : err?.message || "Server unreachable",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
