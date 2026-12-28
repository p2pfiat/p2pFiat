// Two-phase roll coordinator: runs spot check, LP proposal fetch, and verification
// before locking the wallet transaction queue, so an offline or slow LP never blocks the UI.
// Pure and DOM-free so it can be unit-tested in Node.

export const ROLL_PROPOSAL_MAX_AGE_MS = 45_000;

/**
 * Re-check just before signing inside `walletTx` that the position was not closed/rolled
 * concurrently and that the LP's 60s roll proposal is still fresh.
 */
export function assertPreparedRollStillValid(prepared, currentPos, nowMs = Date.now()) {
  if (
    !currentPos ||
    currentPos.status !== "open" ||
    String(currentPos.vtxoTxid || "").toLowerCase() !== String(prepared?.vtxoTxid || "").toLowerCase() ||
    Number(currentPos.vtxoVout || 0) !== Number(prepared?.vtxoVout || 0)
  ) {
    throw new Error("Position changed while preparing roll — cancelled");
  }
  if (nowMs - Number(prepared?.preparedAt || 0) > ROLL_PROPOSAL_MAX_AGE_MS) {
    throw new Error("Roll proposal expired before signing — try again");
  }
}

/**
 * Coordinates two-phase rolling (`prepare` outside `runInQueue`, `commit` inside `runInQueue`).
 */
export function createRollCoordinator({ prepare, commit, runInQueue, isBusy = () => false } = {}) {
  const preparing = new Set();

  return {
    isPreparing: (positionId) => preparing.has(positionId),

    async run(positionId, { label, opts, skipIfBusyBeforeCommit = false, confirm = null, onCommitStart = () => {} } = {}) {
      if (preparing.has(positionId)) {
        const err = new Error("Already checking roll for this position");
        err.code = "already-preparing";
        throw err;
      }

      preparing.add(positionId);
      let prepared;
      try {
        prepared = await prepare(positionId, opts);
        // still "preparing" while the user is asked: no second roll may start meanwhile
        if (confirm && !(await confirm(prepared))) return null;
      } finally {
        preparing.delete(positionId);
      }

      if (skipIfBusyBeforeCommit && isBusy()) return null;

      return await runInQueue(label, () => {
        onCommitStart(positionId, prepared);
        return commit(prepared);
      });
    },
  };
}
