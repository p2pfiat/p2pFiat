// The simple view of the wallet: the fiat balance. Everything else is under "Advanced".
// Pure and DOM-free so it can be unit-tested in Node.

import { confirmingKind, stuckStep } from "./confirming.js";
import { renewLeftOf } from "./term-renewal.js";

/** "↑ To USD" makes sense once the rest is shown and there is bitcoin to lock. */
export function showToFiat({ advanced, spendingSats, vaultSats }) {
  return Boolean(advanced) && (Number(spendingSats) > 0 || Number(vaultSats) > 0);
}

/**
 * Summarize open/pending positions into:
 *  - `attention`: real problems the user should act on (pending locks to recover, swept coins,
 *    renewals that wait for the user, stuck txs, or ended terms that the app does not renew).
 *  - `refreshing`: healthy positions scheduled for a routine automatic VTXO refresh or a new term.
 * A position with a problem is counted only once under `attention`, never under `refreshing`.
 */
export function positionSummary(
  positions,
  { nowSecs, blockedIds = [], expiringIds = [], sweptIds = [], stuckTxs = 0 } = {}
) {
  let attention = Number(stuckTxs) || 0;
  let refreshing = 0;
  for (const p of Object.values(positions || {})) {
    if (p?.status === "pending") {
      if (p.awaitingFinalize && !confirmingKind(p, nowSecs)) attention++;
      continue;
    }
    if (p?.status !== "open") continue;
    const start = Number(p.lastRolledAt || p.openedAt || nowSecs);
    const expired = nowSecs >= start + Math.max(60, Number(p.termSecs || 86_400));
    if (p.onchain) {
      if (expired) attention++; // it cannot roll: only closing is left
      continue;
    }
    const hasProblem =
      blockedIds.includes(p.positionId) ||
      sweptIds.includes(p.positionId) ||
      Boolean(stuckStep(p, nowSecs)) ||
      (expired && !renewLeftOf(p));
    const willRefresh = expiringIds.includes(p.positionId) || (expired && renewLeftOf(p) > 0);
    if (hasProblem) attention++;
    else if (willRefresh) refreshing++;
  }
  return { attention, refreshing };
}

/** Open positions that have an actual problem requiring user attention. */
export function positionsNeedingAttention(positions, opts = {}) {
  return positionSummary(positions, opts).attention;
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
  refreshing = 0,
  onBitcoinFiat = "",
  coverFiat = "",
  coverKind = "tap", // see coverDueKind in auto-cover.js
  p2pOrder = false,
}) {
  const amount = (name, sats, fiat) =>
    `${name} ${Number(sats).toLocaleString("en-US")} sats${fiat ? ` ≈ ${fiat}` : ""}`;
  const parts = [];
  if (attention > 0) parts.push(`⚠ ${attention} position${attention === 1 ? " needs" : "s need"} attention`);
  if (coverFiat) {
    parts.push(
      coverKind === "refused"
        ? `⚠ The other side does not renew the protection of ${coverFiat}. Tap here to decide what to do`
        : `⚠ BTC fell a lot: the protection of ${coverFiat} is halved. ${coverKind === "auto" ? "The app renews it; keep it open" : "Tap here to renew it"}`
    );
  }
  if (refreshing > 0) parts.push(`↻ ${refreshing} position${refreshing === 1 ? "" : "s"} will refresh`);
  if (onBitcoinFiat) parts.push(`⛓ ${onBitcoinFiat} is on Bitcoin: close it to spend it`);
  if (spendingSats > 0) parts.push(amount("Spending wallet", spendingSats, spendingFiat));
  if (vaultSats > 0) parts.push(amount("Vault", vaultSats, vaultFiat));
  if (longs > 0) parts.push(amount("2× Long BTC", longSats, longFiat));
  if (p2pOrder) parts.push("P2P order live");
  return parts.length ? { text: parts.join("\n"), warn: attention > 0 || Boolean(coverFiat) } : null;
}
