// Watches whether the oracles still publish prices. They attest a slot every 10 minutes, so an
// oracle with no attestation for longer than ORACLE_SILENT_SECS is down or cut off. With fewer
// live oracles than the quorum needs, forced exits and oracle settlements fail for everyone.
/** NIP-88 attestation (same as nostracle-client.mjs) */
const KIND_ORACLE_ATTESTATION = 89;

export const ORACLE_SILENT_SECS = 45 * 60;
export const ORACLE_WATCH_MS = 10 * 60_000;
/** How far back a check looks: an oracle silent for longer keeps the time it was last seen. */
const LOOKBACK_SECS = 3 * 3600;

/**
 * Newest `created_at` per author of the given kind on any of the relays, read once.
 * Authors with nothing found are left out. Throws if no relay answered at all.
 */
export async function fetchNewestByAuthor({ relays, authors, kind = KIND_ORACLE_ATTESTATION, since, timeoutMs = 8_000, nowSecs = () => Math.floor(Date.now() / 1000), WebSocketImpl = globalThis.WebSocket }) {
  const wanted = new Set(authors.map((a) => String(a).toLowerCase()));
  const newest = new Map();
  const maxAt = nowSecs() + 300;
  let answered = 0;
  await Promise.all(
    relays.map(
      (url) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          let relayAnswered = false;
          const markAnswered = () => {
            if (!relayAnswered) {
              relayAnswered = true;
              answered += 1;
            }
          };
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
          try {
            ws = new WebSocketImpl(url);
            ws.onopen = () => ws.send(JSON.stringify(["REQ", "ow", { kinds: [kind], authors: [...wanted], since, limit: 500 }]));
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT") {
                  markAnswered();
                  const ev = frame[2] || {};
                  const author = String(ev.pubkey || "").toLowerCase();
                  const at = Number(ev.created_at);
                  if (ev.kind === kind && wanted.has(author) && Number.isFinite(at) && at <= maxAt && at > (newest.get(author) || 0)) {
                    newest.set(author, at);
                  }
                } else if (frame[0] === "EOSE") {
                  markAnswered();
                  finish();
                } else if (frame[0] === "CLOSED") {
                  finish();
                }
              } catch {}
            };
            ws.onerror = finish;
            ws.onclose = finish;
          } catch {
            finish();
          }
        })
    )
  );
  if (relays.length > 0 && answered === 0) {
    throw new Error("no relay answered");
  }
  return newest;
}

/**
 * `oracles`: [{ name, pubkey }]; `fetchNewest(pubkeys, since)` resolves to a Map pubkey -> newest
 * attestation time. Before the first check nothing counts as silent.
 */
export function createOracleWatch({ oracles, threshold, fetchNewest, nowSecs = () => Math.floor(Date.now() / 1000), log = console, silentSecs = ORACLE_SILENT_SECS }) {
  const seen = new Map(); // pubkey -> newest attestation time we know of
  let checkedAt = null;
  let lastError = null;
  let wasShort = false;
  const silentNow = new Set();

  function status() {
    const now = nowSecs();
    const list = oracles.map((o) => {
      const pub = String(o.pubkey).toLowerCase();
      const lastSeenAt = seen.get(pub) ?? null;
      const silent = checkedAt !== null && (lastSeenAt === null || now - lastSeenAt > silentSecs);
      return { name: o.name, pubkey: pub, lastSeenAt, silent };
    });
    const live = checkedAt === null ? null : list.filter((o) => !o.silent).length;
    return {
      checkedAt,
      lastError,
      threshold,
      live,
      silent: checkedAt === null ? null : list.length - live,
      // too few oracles publish prices: forced exits and oracle settlements fail
      quorumMissing: checkedAt !== null && live < threshold,
      oracles: list,
    };
  }

  async function check() {
    const now = nowSecs();
    try {
      const newest = await fetchNewest(
        oracles.map((o) => String(o.pubkey).toLowerCase()),
        now - LOOKBACK_SECS
      );
      for (const [pub, at] of newest) if (at > (seen.get(pub) || 0)) seen.set(pub, at);
      lastError = null;
    } catch (err) {
      // a failed read says nothing about the oracles: keep the last answer
      lastError = String(err?.message || err);
      log.warn?.(`  Oracle watch   : check failed (${lastError})`);
      return status();
    }
    checkedAt = now;
    const st = status();
    for (const o of st.oracles) {
      const since = o.lastSeenAt ? `${Math.round((now - o.lastSeenAt) / 60)} min ago` : "more than 3 h ago";
      if (o.silent && !silentNow.has(o.pubkey)) {
        silentNow.add(o.pubkey);
        log.warn?.(`  Oracle watch   : ${o.name} has published no price since ${since}`);
      } else if (!o.silent && silentNow.delete(o.pubkey)) {
        log.log?.(`  Oracle watch   : ${o.name} publishes prices again`);
      }
    }
    if (st.quorumMissing && !wasShort) {
      log.warn?.(`  Oracle watch   : only ${st.live} of ${oracles.length} oracles publish prices (${threshold} needed); forced exits and oracle settlements will fail`);
    } else if (!st.quorumMissing && wasShort) {
      log.log?.(`  Oracle watch   : enough oracles publish prices again (${st.live} of ${oracles.length})`);
    }
    wasShort = st.quorumMissing;
    return st;
  }

  return { check, status };
}
