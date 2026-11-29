// Roll and close proposals waiting for the user's signature.
//
// A proposal fixes a price, so it must be short-lived: otherwise the user could ask for one, watch
// the market, and finish it only when that pays. For the same reason the LP keeps its own
// signatures to itself until the user comes back with exactly the proposed transaction.
// No network or key access here, so it can be unit-tested.

export const PROPOSAL_TTL_MS = 60_000;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

export function createProposals({ what, ttlMs = PROPOSAL_TTL_MS } = {}) {
  const pending = new Map();
  const prune = (now) => {
    for (const [id, p] of pending) if (now - p.proposedAt > ttlMs) pending.delete(id);
  };
  return {
    /** Remember a proposal; a newer one for the same position replaces it. */
    set(positionId, proposal, now = Date.now()) {
      pending.set(positionId, { ...proposal, proposedAt: now });
    },
    /**
     * Use up the proposal for `positionId`. `position` is the LP's current record and `txid` the
     * id of the transaction the user signed. Throws when it is unknown, too old, for another
     * transaction, or when the position has moved on since.
     */
    take(positionId, { position, txid, now = Date.now() }) {
      const p = pending.get(positionId);
      if (!p) throw fail(404, `unknown pending ${what}`);
      pending.delete(positionId);
      if (now - p.proposedAt > ttlMs) throw fail(410, `${what} proposal expired; request a new one`);
      if (String(txid) !== String(p.arkTxid)) throw fail(400, `signed transaction is not the proposed ${what}`);
      if (!position || position.status !== "open" || position.vtxoTxid !== p.pos.vtxoTxid) {
        throw fail(409, `position changed since the ${what} proposal`);
      }
      return p;
    },
    /** Proposals that can still be finished. */
    count(now = Date.now()) {
      prune(now);
      return pending.size;
    },
  };
}
