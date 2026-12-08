// Plain-language lines for the v7 fees an LP quotes (opening fee, exit reserve, oracle fees), so the
// user sees every cost before signing. Returns [] for a quote without v7 fees.

const fmtSats = (n) => `${Math.round(Number(n)).toLocaleString("en-US")} sats`;

/**
 * @param {object} q LP quote
 * @param {{ notionalFiat: number, fmtFiat: (v: number) => string }} opts
 * @returns {{ label: string, value: string, note: string }[]}
 */
export function describeV7Fees(q, { notionalFiat, fmtFiat }) {
  if (!q) return [];
  const lines = [];
  const openBps = Number(q.openingFeeBps || 0);
  const payer = String(q.feePayerRole || "user").toLowerCase() === "lp" ? "lp" : "user";
  if (openBps > 0) {
    const fiat = Number(notionalFiat) * (openBps / 10_000);
    const sats = Number(q.openingFeeSats || 0);
    lines.push({
      label: "Opening fee",
      value: `${fmtFiat(fiat)} (${(openBps / 100).toFixed(2)}%)${sats > 0 ? ` · ${fmtSats(sats)}` : ""}`,
      note:
        payer === "user"
          ? "Paid by you at open, included in your margin. Earned by the LP over the term: if the LP forces an early exit, you get the unearned part back."
          : "Paid by the LP at open. Earned by you over the term: if you force an early exit, the LP gets the unearned part back.",
    });
  }
  const reserveSats = Number(q.exitReserveSats || 0);
  if (reserveSats > 0) {
    const bps = Number(q.exitReserveBps || 0);
    lines.push({
      label: "Exit reserve",
      value: `${fmtSats(reserveSats)} each side${bps > 0 ? ` (${(bps / 100).toFixed(2)}%)` : ""}`,
      note: "Locked in the contract by you and the LP and returned in full when both sides sign the exit. A side that refuses to cooperate pays the forced-exit costs from its reserve.",
    });
  }
  const oracleFee = Number(q.oracleFeeSats || 0);
  if (oracleFee > 0) {
    const k = Math.max(2, Number(q.oracleQuorum?.threshold || 2));
    lines.push({
      label: "Oracle fee",
      value: `${fmtSats(oracleFee)} × ${k} oracles = ${fmtSats(oracleFee * k)}`,
      note: "Only charged on a forced exit through the oracles, never on a normal close. Paid by whoever forces an early exit, or by the side that refused to cooperate.",
    });
  }
  return lines;
}
