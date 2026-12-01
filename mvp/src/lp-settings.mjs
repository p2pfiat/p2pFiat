// What the operator can change while the LP runs; kept in the LP's records, so it survives a
// restart. Pure, so it can be unit-tested.

const LIMITS = { fundingRateBpsPerDay: [-50, 50], spreadBps: [0, 200] };

const num = (v) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "") ? Number(v) : NaN);

/** The tiers with the operator's changes; a tier that no longer exists is ignored. */
export function applySettings(tiers, settings) {
  const changes = Array.isArray(settings?.tiers) ? settings.tiers : [];
  return tiers.map((t) => {
    const c = changes.find((x) => Number(x?.termSecs) === Number(t.termSecs));
    return c ? { ...t, fundingRateBpsPerDay: Number(c.fundingRateBpsPerDay), spreadBps: Number(c.spreadBps) } : t;
  });
}

/** Check a change of one offer; returns the new tier or throws. */
export function checkOffer(tiers, { termSecs, fundingRateBpsPerDay, spreadBps } = {}) {
  const tier = tiers.find((t) => Number(t.termSecs) === num(termSecs));
  if (!tier) throw new Error("there is no offer with that term");
  const next = { ...tier, fundingRateBpsPerDay: num(fundingRateBpsPerDay), spreadBps: num(spreadBps) };
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    if (!(next[key] >= min && next[key] <= max)) throw new Error(`${key} must be between ${min} and ${max}`);
  }
  return next;
}
