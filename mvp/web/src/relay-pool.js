// Automatic relay top-up, shared by the wallet (order book) and the LP (offers).
//
// When fewer than MIN_WORKING_RELAYS of the configured relays work, backups are added in a fixed
// order until enough do. The order is the same for everyone, so a wallet and an LP that both lose
// a relay end up on the same backups. Backups only ever come from this list, never from other
// people's events: a relay cannot forge a signed event, but it can withhold events and it sees the
// IP address and keys of whoever connects.
// Pure and DOM-free so it can be unit-tested in Node.

export const MIN_WORKING_RELAYS = 5;

// Read-only probe of 2026-11-29: reachable in both runs, no payment, no login needed (also not
// for reading the gift wraps that NIP-17 RPC uses).
export const BACKUP_RELAYS = [
  "wss://relay.ditto.pub",
  "wss://purplerelay.com",
  "wss://nostr.bitcoiner.social",
  "wss://nostr.data.haus",
  "wss://nostr-01.yakihonne.com",
  "wss://relay.nos.social",
];

/** A backup that failed is left alone this long before it is tried again. */
export const BACKUP_RETRY_MS = 5 * 60_000;

export function createRelayPool({
  configured = [],
  backups = BACKUP_RELAYS,
  min = MIN_WORKING_RELAYS,
  retryMs = BACKUP_RETRY_MS,
} = {}) {
  const norm = (u) => String(u || "").trim().replace(/\/+$/, "");
  const base = [...new Set(configured.map(norm).filter(Boolean))];
  const pool = [...new Set(backups.map(norm))].filter((u) => !base.includes(u));
  const state = new Map(); // url -> true (works) | false (failed); absent: not known yet
  const failedAt = new Map();
  let active = [];

  return {
    /** Latest result of using a relay. */
    report(url, ok) {
      state.set(norm(url), Boolean(ok));
    },
    /**
     * Drop failing backups and add new ones while too few relays work. A backup that works stays,
     * also when a configured relay comes back, so connections do not flap.
     * Returns { added, removed }.
     */
    topUp(now = Date.now()) {
      const removed = active.filter((u) => state.get(u) === false);
      for (const u of removed) {
        failedAt.set(u, now);
        state.delete(u);
      }
      active = active.filter((u) => !removed.includes(u));
      const working = [...base, ...active].filter((u) => state.get(u) === true).length;
      const pending = active.filter((u) => !state.has(u)).length;
      const need = Math.max(0, min - working - pending);
      const added = pool
        .filter((u) => !active.includes(u) && (!failedAt.has(u) || now - failedAt.get(u) >= retryMs))
        .slice(0, need);
      active.push(...added);
      return { added, removed };
    },
    /** Configured relays plus the backups in use. */
    urls: () => [...base, ...active],
    /** Backups known to work. */
    workingBackups: () => active.filter((u) => state.get(u) === true),
    workingCount: () => [...base, ...active].filter((u) => state.get(u) === true).length,
  };
}
