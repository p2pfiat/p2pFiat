// How the LP splits a contract between user and LP on a cooperative close.
import { computeFiatPayoutSats } from "./crypto.mjs";

const DUST = 350n;

/**
 * Split `distributableSats` at `closeSpot`. The fiat side gets its notional plus (or minus) the
 * accrued interest, the other side the rest. From v7 each side also locked an exit reserve: it is
 * kept out of the fiat split and returned in full to both sides, as the wallet expects
 * (`userEquitySats` in web/src/settle-check.js).
 */
export function splitClosePayout({ side, notional, accruedInterestUsd, closeSpot, distributableSats, exitReserveSats = 0n }) {
  const total = BigInt(distributableSats);
  const res = BigInt(exitReserveSats || 0);
  const useRes = res > 0n && total - 2n * res > 2n * DUST;
  const pool = useRes ? total - 2n * res : total;
  let userPayout;
  if (side === "long") {
    const lpShare = computeFiatPayoutSats(Math.max(0.01, notional - accruedInterestUsd), closeSpot, pool, DUST);
    userPayout = pool - lpShare;
  } else {
    userPayout = computeFiatPayoutSats(Math.max(0.01, notional + accruedInterestUsd), closeSpot, pool, DUST);
  }
  if (useRes) userPayout += res;
  return { userPayout, lpPayout: total - userPayout };
}
