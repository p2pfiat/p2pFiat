// Inbox for the app's bug reports (see web/src/bug-report.js). The LP keeps a separate key for it,
// so reports never mix with trading messages, fetches the gift wraps every few minutes with one
// short request per relay (no standing connection) and groups them by bug for the LP console.
import fs from "node:fs";
import path from "node:path";
import { keyFromHex, randomEvenKey } from "./crypto.mjs";
import { KIND_GIFT_WRAP, unwrapGift } from "./nip17.mjs";
import { pubkeyHexToNpub } from "./offerbook.mjs";

export const BUG_REPORT_TAG = "p2pfiat-bug-report";
export const BUG_POLL_MS = 10 * 60_000;
export const FIRST_FETCH_SECS = 7 * 86_400;
export const FETCH_OVERLAP_SECS = 600;
export const MAX_GROUPS = 300;
export const MAX_MANUAL = 100;
export const MAX_SEEN_WRAPS = 3_000;
export const MAX_WRAP_CHARS = 40_000;
export const FETCH_LIMIT = 500;

/** The inbox key: read from `file`, or made and saved (owner-only) on first start. */
export function loadOrCreateBugKey(file) {
  if (fs.existsSync(file)) {
    const { privHex } = JSON.parse(fs.readFileSync(file, "utf8"));
    return keyFromHex(privHex);
  }
  const key = randomEvenKey();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ privHex: key.privHex }), { mode: 0o600 });
  return key;
}

/** One REQ per relay for gift wraps to `pubHex` since `since`; resolves with the events seen. */
export async function fetchGiftWraps(pubHex, relays, since, { timeoutMs = 8_000, limit = FETCH_LIMIT } = {}) {
  const byId = new Map();
  await Promise.all(
    (relays || []).map(
      (url) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
              ws?.close();
            } catch {}
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          timer.unref?.();
          try {
            ws = new WebSocket(url);
            const sub = `bugs-${Math.random().toString(16).slice(2, 8)}`;
            ws.onopen = () => ws.send(JSON.stringify(["REQ", sub, { kinds: [KIND_GIFT_WRAP], "#p": [pubHex], since, limit }]));
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]?.id) byId.set(frame[2].id, frame[2]);
                else if (frame[0] === "EOSE" || frame[0] === "CLOSED") finish();
              } catch {}
            };
            ws.onerror = finish;
            ws.onclose = finish;
          } catch {
            finish();
          }
        }),
    ),
  );
  return [...byId.values()];
}

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

/** The fields of a report we keep, cut to size; null if it is not a bug report. */
export function parseReport(content) {
  let r;
  try {
    r = JSON.parse(content);
  } catch {
    return null;
  }
  if (!r || r.t !== BUG_REPORT_TAG) return null;
  const fp = /^[0-9a-f]{16}$/.test(String(r.fp)) ? r.fp : null;
  if (!fp) return null;
  return {
    fp,
    kind: str(r.kind, 40) || "unknown",
    where: str(r.where, 120),
    message: str(r.message, 600),
    stack: str(r.stack, 2_100),
    note: str(r.note, 1_100),
    build: str(r.build, 40),
    network: str(r.network, 40),
    ua: str(r.ua, 200),
    at: Number.isFinite(Number(r.at)) ? Number(r.at) : 0,
    logs: Array.isArray(r.logs) ? r.logs.slice(-50).map((l) => str(l, 320)) : [],
  };
}

const addUnique = (list, v, max = 10) => (v && !list.includes(v) ? [...list, v].slice(-max) : list);

/** Fold one parsed report into the state (groups by fingerprint; button reports kept as a list). */
export function ingestReport(state, rep, receivedAt) {
  const at = Math.min(rep.at || receivedAt, receivedAt);
  if (rep.kind === "manual") {
    state.manual = [{ ...rep, at }, ...(state.manual || [])].slice(0, MAX_MANUAL);
    return;
  }
  const groups = (state.groups ||= {});
  const g = groups[rep.fp];
  if (g) {
    g.count += 1;
    g.lastSeen = Math.max(g.lastSeen, at);
    g.firstSeen = Math.min(g.firstSeen, at);
    g.builds = addUnique(g.builds, rep.build);
    g.networks = addUnique(g.networks, rep.network);
    if (at >= g.lastSeen) Object.assign(g, { message: rep.message, stack: rep.stack, logs: rep.logs, ua: rep.ua, where: rep.where || g.where });
  } else {
    groups[rep.fp] = {
      fp: rep.fp,
      kind: rep.kind,
      where: rep.where,
      message: rep.message,
      stack: rep.stack,
      logs: rep.logs,
      ua: rep.ua,
      count: 1,
      firstSeen: at,
      lastSeen: at,
      builds: rep.build ? [rep.build] : [],
      networks: rep.network ? [rep.network] : [],
    };
  }
  const fps = Object.keys(groups);
  if (fps.length > MAX_GROUPS) {
    fps.sort((a, b) => groups[a].lastSeen - groups[b].lastSeen);
    for (const fp of fps.slice(0, fps.length - MAX_GROUPS)) delete groups[fp];
  }
}

/**
 * @param {{ key: object, relays: string[], file: string, now?: () => number, fetch?: typeof fetchGiftWraps }} opts
 */
export function createBugInbox({ key, relays, file, now = () => Math.floor(Date.now() / 1000), fetch = fetchGiftWraps }) {
  let state = { groups: {}, manual: [], seen: [], lastFetchAt: 0 };
  try {
    if (fs.existsSync(file)) state = { ...state, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {}
  const save = () => {
    try {
      fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
      fs.chmodSync(file, 0o600);
    } catch {}
  };
  let polling = null;

  async function poll() {
    if (polling) return polling;
    polling = (async () => {
      const t = now();
      const since = state.lastFetchAt ? state.lastFetchAt - FETCH_OVERLAP_SECS : t - FIRST_FETCH_SECS;
      const wraps = await fetch(key.pubHex, relays, since);
      const seen = new Set(state.seen);
      let added = 0;
      for (const w of wraps) {
        if (!w?.id || seen.has(w.id) || String(w.content || "").length > MAX_WRAP_CHARS) continue;
        seen.add(w.id);
        state.seen.push(w.id);
        try {
          const rep = parseReport(unwrapGift(key, w).content);
          if (!rep) continue;
          ingestReport(state, rep, t);
          added += 1;
        } catch {}
      }
      if (state.seen.length > MAX_SEEN_WRAPS) state.seen = state.seen.slice(-MAX_SEEN_WRAPS);
      state.lastFetchAt = t;
      save();
      return { added };
    })().finally(() => {
      polling = null;
    });
    return polling;
  }

  function snapshot() {
    const groups = Object.values(state.groups || {}).sort((a, b) => b.lastSeen - a.lastSeen);
    return {
      npub: pubkeyHexToNpub(key.pubHex),
      lastFetchAt: state.lastFetchAt || null,
      total: groups.reduce((n, g) => n + g.count, 0),
      groups: groups.slice(0, 100),
      manual: (state.manual || []).slice(0, 50),
    };
  }

  /** Forget one bug (fingerprint) or button report (`at` + `fp`), e.g. once it is fixed. */
  function dismiss({ fp, at } = {}) {
    if (at !== undefined) {
      state.manual = (state.manual || []).filter((m) => !(m.fp === fp && m.at === Number(at)));
    } else if (fp && state.groups?.[fp]) {
      delete state.groups[fp];
    } else {
      throw new Error("unknown bug report");
    }
    save();
    return { ok: true };
  }

  return { poll, snapshot, dismiss, pubHex: key.pubHex };
}
