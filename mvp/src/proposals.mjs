// Roll and close proposals waiting for the user's signature.
//
// A proposal fixes a price, so it must be short-lived: otherwise the user could ask for one, watch
// the market, and finish it only when that pays. For the same reason the LP keeps its own
// signatures to itself until the user comes back with exactly the proposed transaction.
// No network or key access here, so it can be unit-tested.

export const PROPOSAL_TTL_MS = 60_000;
/** An opening fixes a price too: a quote must be proposed, and a proposal finished, within this. */
export const QUOTE_TTL_SECS = 45;
export const OPEN_TTL_MS = 30_000;

/** The open proposal `p`, if it may still be finished with the transaction the user signed. */
export function checkOpenProposal(p, txid, now = Date.now()) {
  if (!p) throw fail(404, "unknown pending positionId");
  if (!(now - Number(p.at) <= OPEN_TTL_MS)) throw fail(410, "open proposal expired; request a new quote");
  if (String(txid) !== String(p.arkTxid)) throw fail(400, "signed transaction is not the proposed open");
  return p;
}

/** Both transactions the user returns must carry the user's signature before anything is submitted:
 *  a submitted open whose checkpoint is not signed yet leaves the price with whoever holds it back. */
export function checkUserOpenSigs(verify, signedArkTx, signedCk, proposedCkTxid, userPubHex) {
  if (signedCk.id !== proposedCkTxid) throw fail(400, "signed checkpoint is not the proposed one");
  try {
    verify(signedArkTx, 0, [userPubHex]);
    verify(signedCk, 0, [userPubHex]);
  } catch {
    throw fail(400, "the user's signature is missing or invalid");
  }
}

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
    /** The proposals that can still be finished, e.g. for the coins they promise. */
    values(now = Date.now()) {
      prune(now);
      return [...pending.values()];
    },
    /** Proposals that can still be finished. */
    count(now = Date.now()) {
      prune(now);
      return pending.size;
    },
  };
}
