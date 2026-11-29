// The watchtower bounty a position pays, and whether the watchtower will protect it.
//
// The contract reserves a bounty output for the watchtower that broadcasts its exit, sized by
// total collateral. The watchtower refuses packages whose bounty is below its configured
// minimum (1,000 sats on the default deployment), so smaller positions are not registered:
// the app shows them as unprotected by the watchtower instead of retrying forever. Their
// Nostracle dispute protection is unaffected.
// Pure and DOM-free so it can be unit-tested in Node.

export const WATCHTOWER_MIN_BOUNTY_SATS = 1_000;

/** Bounty sats reserved for a contract of `totalCollateralSats` (0 when it is too small). */
export function bountyForCollateral(totalCollateralSats) {
  const total = BigInt(totalCollateralSats || 0);
  return total >= 4_000n ? 1_000n : total >= 2_500n ? 600n : 0n;
}

/** The bounty a stored position actually pays, from its collateral. */
export function positionBountySats(pos) {
  return Number(bountyForCollateral(pos?.totalCollateralSats));
}

/** True when the watchtower accepts this position (its bounty meets the minimum). */
export function watchtowerCanProtect(pos, minBountySats = WATCHTOWER_MIN_BOUNTY_SATS) {
  return positionBountySats(pos) >= minBountySats;
}
