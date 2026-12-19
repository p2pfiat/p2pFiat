// Network monitor for the LP console: how much the LP, and the services next to it, send and
// receive. Reads Linux interface counters (`/proc/.../net/dev`), never packets.
//
// - The LP's own traffic comes from `/proc/self/net/dev` (its container's interfaces).
// - With HOST_NET_DEV set to a mounted copy of the host's `/proc/1/net/dev`, it also sees the
//   host's network card and every Docker bridge. A Compose network named with
//   `com.docker.network.bridge.name: p2pf-<service>` shows up as that service.
import fs from "node:fs";

const SKIP_HOST = /^(lo|veth|br-|docker|p2pf-|tailscale|wg|virbr|umbrel-vm|tun|tap)/;
export const SERVICE_PREFIX = "p2pf-";
export const DEFAULT_SAMPLE_MS = 60_000;
export const DEFAULT_KEEP_SECS = 24 * 3600;
// Download rate (KB/s, averaged over 10 minutes) above which a service is flagged
export const DEFAULT_ALERT_KBPS = 200;

/** Parse `/proc/net/dev` into { name: { rx, tx } } (bytes). */
export function parseNetDev(text) {
  const out = {};
  for (const line of String(text || "").split("\n").slice(2)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const name = line.slice(0, i).trim();
    const f = line.slice(i + 1).trim().split(/\s+/);
    if (!name || f.length < 9) continue;
    out[name] = { rx: Number(f[0]) || 0, tx: Number(f[8]) || 0 };
  }
  return out;
}

/** Sum of the container's own interfaces, without loopback. */
function ownTotal(ifaces) {
  let rx = 0, tx = 0;
  for (const [name, c] of Object.entries(ifaces)) {
    if (name === "lo") continue;
    rx += c.rx;
    tx += c.tx;
  }
  return { rx, tx };
}

/**
 * Split host counters into the network card(s), named p2pFiat services and other Docker bridges.
 * A bridge counts from the host's side: what it sends (tx) is what the containers download.
 */
function hostParts(ifaces) {
  const card = { rx: 0, tx: 0 };
  const services = {};
  const bridges = {};
  for (const [name, c] of Object.entries(ifaces)) {
    if (name.startsWith(SERVICE_PREFIX)) services[name.slice(SERVICE_PREFIX.length)] = { rx: c.tx, tx: c.rx };
    else if (name.startsWith("br-")) bridges[name] = { rx: c.tx, tx: c.rx };
    else if (!SKIP_HOST.test(name)) {
      card.rx += c.rx;
      card.tx += c.tx;
    }
  }
  return { card, services, bridges };
}

const kbps = (bytes, secs) => (secs > 0 ? Math.max(0, bytes) / 1024 / secs : null);
const round1 = (x) => (x === null ? null : Math.round(x * 10) / 10);

/** Rates between the newest sample and the newest one at least `windowSecs` older. */
function rateOver(samples, pick, windowSecs) {
  if (samples.length < 2) return null;
  const last = samples[samples.length - 1];
  let base = samples[0];
  for (let i = samples.length - 2; i >= 0; i--) {
    base = samples[i];
    if (last.t - samples[i].t >= windowSecs) break;
  }
  const a = pick(base), b = pick(last);
  if (!a || !b) return null;
  const secs = last.t - base.t;
  // A counter that went down means a restart: no rate rather than a wrong one
  if (b.rx < a.rx || b.tx < a.tx) return null;
  return { rxKBps: round1(kbps(b.rx - a.rx, secs)), txKBps: round1(kbps(b.tx - a.tx, secs)), overSecs: secs };
}

function stats(samples, pick) {
  const now = rateOver(samples, pick, 60);
  const tenMin = rateOver(samples, pick, 600);
  const hour = rateOver(samples, pick, 3600);
  const day = rateOver(samples, pick, DEFAULT_KEEP_SECS);
  return {
    now,
    avg10m: tenMin,
    avg1h: hour,
    // Volume over the kept history (up to 24 h)
    totalMB: day ? { rx: round1((day.rxKBps * day.overSecs) / 1024), tx: round1((day.txKBps * day.overSecs) / 1024), overSecs: day.overSecs } : null,
  };
}

export function createNetMonitor({
  readSelf = () => fs.readFileSync("/proc/self/net/dev", "utf8"),
  hostNetDevPath = process.env.HOST_NET_DEV || "",
  readHost = hostNetDevPath ? () => fs.readFileSync(hostNetDevPath, "utf8") : null,
  keepSecs = DEFAULT_KEEP_SECS,
  alertKBps = Number(process.env.NET_ALERT_KBPS) || DEFAULT_ALERT_KBPS,
  nowSecs = () => Math.floor(Date.now() / 1000),
  // Optional per-day ledger (traffic-ledger.mjs) fed with the LP's own counters
  ledger = null,
} = {}) {
  const samples = [];
  let selfError = null;
  let hostError = null;

  function sample() {
    const t = nowSecs();
    let self = null, host = null;
    try {
      self = ownTotal(parseNetDev(readSelf()));
      selfError = null;
    } catch (err) {
      selfError = err?.message || String(err);
    }
    if (readHost) {
      try {
        host = hostParts(parseNetDev(readHost()));
        hostError = null;
      } catch (err) {
        hostError = err?.message || String(err);
      }
    }
    if (self && ledger) ledger.record(self, t);
    if (!self && !host) return;
    samples.push({ t, self, host });
    while (samples.length > 2 && t - samples[0].t > keepSecs) samples.shift();
  }

  function snapshot() {
    const last = samples[samples.length - 1];
    const out = {
      available: Boolean(last),
      sampledAt: last?.t ?? null,
      samples: samples.length,
      alertKBps,
      lp: last?.self ? stats(samples, (s) => s.self) : null,
      host: null,
      services: [],
      otherBridges: [],
      alerts: [],
      errors: [selfError && `own counters: ${selfError}`, hostError && `host counters: ${hostError}`].filter(Boolean),
      hostCounters: Boolean(readHost),
      // The LP's own use per day, kept across restarts (null without a ledger)
      lpDays: ledger ? ledger.summary(nowSecs()) : null,
    };
    if (last?.host) {
      out.host = stats(samples, (s) => s.host?.card);
      for (const name of Object.keys(last.host.services).sort()) {
        out.services.push({ name, ...stats(samples, (s) => s.host?.services?.[name]) });
      }
      for (const name of Object.keys(last.host.bridges)) {
        const st = stats(samples, (s) => s.host?.bridges?.[name]);
        // Only bridges that carry real traffic: an unnamed container using the network
        if ((st.avg10m?.rxKBps ?? st.now?.rxKBps ?? 0) >= 20) out.otherBridges.push({ name, ...st });
      }
      out.otherBridges.sort((a, b) => (b.avg10m?.rxKBps ?? 0) - (a.avg10m?.rxKBps ?? 0));
    }
    const check = (label, st) => {
      const r = st?.avg10m;
      if (r && r.overSecs >= 300 && (r.rxKBps >= alertKBps || r.txKBps >= alertKBps)) {
        out.alerts.push(`${label}: ${r.rxKBps} KB/s in, ${r.txKBps} KB/s out over the last ${Math.round(r.overSecs / 60)} min`);
      }
    };
    check("LP", out.lp);
    for (const s of out.services) check(s.name, s);
    for (const b of out.otherBridges) check(`Docker network ${b.name}`, b);
    return out;
  }

  return { sample, snapshot };
}
