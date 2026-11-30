// The simple view of the wallet: the fiat balance. Everything else is under "Advanced".
// Pure and DOM-free so it can be unit-tested in Node.

/** "↑ To USD" makes sense once the rest is shown and there is bitcoin to lock. */
export function showToFiat({ advanced, spendingSats, vaultSats }) {
  return Boolean(advanced) && (Number(spendingSats) > 0 || Number(vaultSats) > 0);
}

/**
 * Open positions that need the user: a lock to recover, an expired term, a blocked auto-roll, or
 * a contract coin that is about to expire on Arkade.
 */
export function positionsNeedingAttention(positions, { nowSecs, blockedIds = [], expiringIds = [], stuckTxs = 0 }) {
  let n = Number(stuckTxs) || 0;
  for (const p of Object.values(positions || {})) {
    if (p?.status === "pending") {
      if (p.awaitingFinalize) n++;
      continue;
    }
    if (p?.status !== "open") continue;
    const start = Number(p.lastRolledAt || p.openedAt || nowSecs);
    const expired = nowSecs >= start + Math.max(60, Number(p.termSecs || 86_400));
    if (expired || blockedIds.includes(p.positionId) || expiringIds.includes(p.positionId)) n++;
  }
  return n;
}

/**
 * The summary under the fiat balance, one item per line, so that money or trouble elsewhere is
 * never out of sight: { text, warn }, or null when there is nothing to say. The `...Fiat` values
 * are formatted amounts ("$11.89"), empty while there is no price.
 */
export function simpleViewHint({
  spendingSats = 0,
  spendingFiat = "",
  vaultSats = 0,
  vaultFiat = "",
  longs = 0,
  longSats = 0,
  longFiat = "",
  attention = 0,
  p2pOrder = false,
}) {
  const amount = (name, sats, fiat) =>
    `${name} ${Number(sats).toLocaleString("en-US")} sats${fiat ? ` ≈ ${fiat}` : ""}`;
  const parts = [];
  if (attention > 0) parts.push(`⚠ ${attention} position${attention === 1 ? " needs" : "s need"} attention`);
  if (spendingSats > 0) parts.push(amount("Spending wallet", spendingSats, spendingFiat));
  if (vaultSats > 0) parts.push(amount("Vault", vaultSats, vaultFiat));
  if (longs > 0) parts.push(amount("2× Long BTC", longSats, longFiat));
  if (p2pOrder) parts.push("P2P order live");
  return parts.length ? { text: parts.join("\n"), warn: attention > 0 } : null;
}
