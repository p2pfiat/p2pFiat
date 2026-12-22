// How long the Arkade server takes to submit and to finalize a transaction, one log line per call.
// An open, close or roll waits for both, so a slow server shows here and not as a slow LP.

/**
 * Time `submitTx` and `finalizeTx` of `provider`, in place, for every caller of it. Results and
 * errors pass through unchanged. Returns `provider`.
 */
export function timeArkadeCalls(provider, { log = console.log, now = Date.now } = {}) {
  const timed = (name, label, txidOf) => {
    const call = provider[name].bind(provider);
    provider[name] = async (...args) => {
      const started = now();
      const secs = () => ((now() - started) / 1000).toFixed(1);
      try {
        const result = await call(...args);
        log(`  Arkade ${label}: ${String(txidOf(args, result) || "?").slice(0, 14)}… took ${secs()} s`);
        return result;
      } catch (err) {
        const txid = txidOf(args, null);
        log(`  Arkade ${label}: ${txid ? `${String(txid).slice(0, 14)}… ` : ""}failed after ${secs()} s (${String(err?.message || err).slice(0, 160)})`);
        throw err;
      }
    };
  };
  timed("submitTx", "submit   ", (_args, result) => result?.arkTxid);
  timed("finalizeTx", "finalize ", ([arkTxid]) => arkTxid);
  return provider;
}
