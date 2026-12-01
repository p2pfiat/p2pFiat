// The watchtower bounty a position pays, and whether the watchtower will protect it.
//
// The contract reserves a bounty output for the watchtower that broadcasts its exit: 1% of the
// total collateral, at least 1,000 and at most 20,000 sats. The exit has many steps, each of which
// costs a fee, and the watchtower does not exit at a loss. The oracles allow the same maximum. The watchtower refuses packages whose bounty is below its configured
// minimum (1,000 sats on the default deployment), so smaller positions are not registered:
// the app shows them as unprotected by the watchtower instead of retrying forever. Their
// Nostracle dispute protection is unaffected.
// Pure and DOM-free so it can be unit-tested in Node.

export const WATCHTOWER_MIN_BOUNTY_SATS = 1_000;

/** Bounty sats reserved for a contract of `totalCollateralSats` (0 when it is too small). */
export function bountyForCollateral(totalCollateralSats) {
  const total = BigInt(totalCollateralSats || 0);
  if (total < 4_000n) return total >= 2_500n ? 600n : 0n;
  const onePercent = total / 100n;
  return onePercent < 1_000n ? 1_000n : onePercent > 20_000n ? 20_000n : onePercent;
}

/** The bounty a stored position actually pays, from its collateral. */
export function positionBountySats(pos) {
  return Number(bountyForCollateral(pos?.totalCollateralSats));
}

/** True when the watchtower accepts this position (its bounty meets the minimum). */
export function watchtowerCanProtect(pos, minBountySats = WATCHTOWER_MIN_BOUNTY_SATS) {
  return positionBountySats(pos) >= minBountySats;
}
