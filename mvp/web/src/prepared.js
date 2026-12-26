// Work done before the click: the LP's quote, the price check and the contract proposal are fetched
// while the user looks at the offer, so a click only has to sign.
// Nothing is signed here and no coin is reserved: a preparation that is never used just runs out.
// Pure and DOM-free so it can be unit-tested in Node.

/** The LP forgets an open proposal after 30 s; the signed one must still travel to it. */
export const OPEN_PREPARED_MAX_AGE_MS = 20_000;
/** A close proposal lives 60 s at the LP; its price must not be much older than the click. */
export const CLOSE_PREPARED_MAX_AGE_MS = 30_000;

/**
 * Keeps one fresh preparation, for one `key` (what exactly was prepared).
 * - `prepare(args)` returns the preparation, or null when there is nothing to prepare;
 * - `maxAgeMs`: older ones are not used, counted from the start of `prepare`;
 * - `renewals`: how often it is replaced by a new one without the user doing anything. A proposal
 *   sets a coin of the LP aside for a moment, so an app left open must stop asking;
 * - `delayMs`: wait this long for the user to stop changing the amount.
 */
export function createPreparer({
  prepare,
  maxAgeMs,
  renewals = 0,
  delayMs = 400,
  allowed = () => true,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let current = null; // { key, args, startedAt, job, left }
  let timer = null;

  const stopTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const start = (key, args, left) => {
    timer = null;
    if (!allowed()) {
      current = null;
      return;
    }
    const entry = { key, args, left, startedAt: now() };
    // a failure is no news here: the click then takes the normal way and shows it
    entry.job = Promise.resolve()
      .then(() => prepare(args))
      .catch(() => null)
      .then((value) => value || null);
    current = entry;
    entry.job.then((value) => {
      if (current !== entry || !value) return;
      stopTimer();
      const renew = () => {
        timer = null;
        if (entry.left > 0) start(key, args, entry.left - 1);
        else current = null;
      };
      timer = setTimer(renew, Math.max(0, entry.startedAt + maxAgeMs - now()));
    });
  };
  const usable = (key) => current !== null && current.key === key && now() - current.startedAt < maxAgeMs;

  return {
    /** The user looks at `key`: prepare it, unless that is already done or under way. */
    want(key, args) {
      if (usable(key)) {
        current.left = renewals;
        return;
      }
      stopTimer();
      current = null;
      timer = setTimer(() => start(key, args, renewals), delayMs);
    },
    /**
     * Use up the preparation for `key`: resolves to it, or to null when there is none, it is too
     * old or it failed. One still under way is waited for: it is ahead of a new request.
     */
    async take(key) {
      const entry = usable(key) ? current : null;
      this.clear();
      const value = entry ? await entry.job : null;
      return value && now() - entry.startedAt < maxAgeMs ? value : null;
    },
    clear() {
      stopTimer();
      current = null;
    },
  };
}

/** The amount must stay the same this long before coins are combined for it: no half-typed one. */
export const COMBINE_DELAY_MS = 2_000;

/**
 * Decides when coins are combined before the click. Unlike a preparation this signs something (a
 * send to oneself), so only for what the user chose (`chose`), when the preparation found that it
 * is needed (`split`), once the choice stands for `delayMs`, and at most once until `reset`.
 * `run(split)` does it; `currentKey()` is what the screen shows at that moment.
 */
export function createCombineAhead({
  run,
  currentKey,
  allowed = () => true,
  delayMs = COMBINE_DELAY_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let chosen = null; // { key, at }
  let found = null; // { key, split }
  let used = false;
  let timer = null;
  const stopTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const plan = () => {
    stopTimer();
    if (used || !chosen || chosen.key !== found?.key) return;
    const { key, split } = found;
    timer = setTimer(() => {
      timer = null;
      if (!allowed() || currentKey() !== key) return;
      used = true;
      run(split);
    }, Math.max(0, chosen.at + delayMs - now()));
  };
  return {
    chose(key) {
      if (chosen?.key !== key) chosen = { key, at: now() };
      plan();
    },
    split(key, split) {
      found = { key, split };
      plan();
    },
    reset() {
      stopTimer();
      chosen = found = null;
      used = false;
    },
  };
}
