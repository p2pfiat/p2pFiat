import test from "node:test";
import assert from "node:assert/strict";
import { createWarmCache, createDemandWarmer, lpHealthFailureVerdict, resolveLpStatusPill, spotHasPrice } from "../web/src/lp-health-cache.js";
import { NIP17_NO_RELAY } from "../web/src/nip17.js";

test("createWarmCache serves synchronously without blocking, deduplicates refreshes, and retains last value on error", async () => {
  let nowMs = 1_000;
  let calls = 0;
  let shouldFail = false;
  let resolveNext = null;

  const cache = createWarmCache({
    ttlMs: 10_000,
    now: () => nowMs,
    fetcher: () => {
      calls++;
      if (shouldFail) return Promise.reject(new Error("feed timeout"));
      return new Promise((resolve) => {
        resolveNext = resolve;
      });
    },
  });

  // Initial synchronous read returns null immediately and starts 1 background fetch.
  assert.equal(cache.getNonBlocking(), null);
  assert.equal(cache.getNonBlocking(), null);
  assert.equal(calls, 1);

  resolveNext({ price: 95_000, sources: 4 });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(cache.getNonBlocking(), { price: 95_000, sources: 4 });
  assert.equal(calls, 1);

  // Within TTL: no extra fetches.
  nowMs += 5_000;
  assert.deepEqual(cache.getNonBlocking(), { price: 95_000, sources: 4 });
  assert.equal(calls, 1);

  // Past TTL: returns stale cached value synchronously, triggers 1 background refresh.
  nowMs += 6_000;
  assert.deepEqual(cache.getNonBlocking(), { price: 95_000, sources: 4 });
  assert.equal(calls, 2);

  resolveNext({ price: 96_000, sources: 4 });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(cache.peek(), { price: 96_000, sources: 4 });

  // Failure preserves last known value without throwing.
  nowMs += 11_000;
  shouldFail = true;
  assert.deepEqual(cache.getNonBlocking(), { price: 96_000, sources: 4 });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(cache.peek(), { price: 96_000, sources: 4 });
});

test("resolveLpStatusPill shows online on /health (even before spot ready) or live orderbook offer", () => {
  const selected = { lpName: "LP-Home", pubkey: "aa".repeat(32), preferNip17: true };

  // Empty selection
  const none = resolveLpStatusPill({ selected: {}, fallbackText: "No LP yet" });
  assert.equal(none.text, "No LP yet");
  assert.equal(none.cls, "pill muted-pill");

  // Health returned with spotUsd: 0 -> still online!
  const warming = resolveLpStatusPill({
    selected,
    health: { ok: true, lpName: "LP-Home", arkBalance: { available: 50_000 }, spotUsd: 0, spotEur: 0 },
  });
  assert.equal(warming.online, true);
  assert.equal(warming.cls, "pill ok");
  assert.match(warming.text, /LP-Home \(NIP-17\): 50[.,]000 sats · spot warming/);

  // Live orderbook offer while /health still in flight -> already pill ok
  const fromOffer = resolveLpStatusPill({
    selected,
    health: null,
    orderBookHasOffer: true,
    checking: true,
  });
  assert.equal(fromOffer.online, true);
  assert.equal(fromOffer.cls, "pill ok");
  assert.match(fromOffer.text, /checking/);

  // Unreachable and no live offer -> offline
  const off = resolveLpStatusPill({
    selected,
    health: null,
    orderBookHasOffer: false,
    lpOnlineEntry: { online: false },
  });
  assert.equal(off.online, false);
  assert.equal(off.cls, "pill err");
});

test("a failed /health shows the LP offline even when its offer is still in the order book", () => {
  const selected = { lpName: "LP-Home", pubkey: "a".repeat(64), preferNip17: true };
  const failed = resolveLpStatusPill({
    selected,
    health: null,
    orderBookHasOffer: true,
    lpOnlineEntry: { online: false },
    checking: false,
  });
  assert.equal(failed.online, false);
  assert.equal(failed.cls, "pill err");
  assert.match(failed.text, /offline/);

  // a new check is running: the offer may show it as reachable meanwhile
  const rechecking = resolveLpStatusPill({
    selected,
    health: null,
    orderBookHasOffer: true,
    lpOnlineEntry: { online: false },
    checking: true,
  });
  assert.equal(rechecking.online, true);
  assert.match(rechecking.text, /checking/);
});

test("/health on a cold spot cache reports no price instead of throwing", async () => {
  let release;
  const cache = createWarmCache({
    fetcher: () => new Promise((r) => (release = r)),
    ttlMs: 15_000,
  });
  const cold = cache.getNonBlocking();
  assert.equal(cold, null);
  assert.equal(spotHasPrice(cold, 2), false);
  release({ price: 100_000, sources: 3 });
  await cache.refreshNow();
  assert.equal(spotHasPrice(cache.getNonBlocking(), 2), true);
  assert.equal(spotHasPrice({ price: 1, sources: 1 }, 2), false);
});

test("a health check that reached no relay says nothing about the LP", () => {
  const noRelay = Object.assign(new Error("Could not connect to any Nostr relay for NIP-17 RPC"), {
    code: NIP17_NO_RELAY,
  });
  assert.equal(lpHealthFailureVerdict(noRelay), "unknown");
  assert.equal(lpHealthFailureVerdict(new Error("NIP-17 RPC timeout for health")), "offline");
  assert.equal(lpHealthFailureVerdict(new Error("HTTP 502")), "offline");
  assert.equal(lpHealthFailureVerdict(null), "offline");
});

test("createWarmCache with accept preserves last valid spot on unreliable fetch and bounds getFresh", async () => {
  let nowMs = 10_000;
  let nextSpot = { price: 82_000, sources: 3, currency: "USD" };
  const cache = createWarmCache({
    ttlMs: 15_000,
    now: () => nowMs,
    accept: (v) => spotHasPrice(v, 2),
    fetcher: async () => nextSpot,
  });

  // Unaccepted prime/fetch must not populate cache
  cache.prime({ price: 95_000, sources: 0, currency: "USD" });
  assert.equal(cache.peek(), null);

  await cache.refreshNow();
  assert.deepEqual(cache.getFresh(30_000), { price: 82_000, sources: 3, currency: "USD" });

  // A subsequent unreliable reading (0 or 1 source) must not clobber the cached price
  nowMs += 20_000;
  nextSpot = { price: 95_000, sources: 0, currency: "USD" };
  const latest = await cache.refreshNow();
  assert.equal(latest.sources, 0);
  assert.deepEqual(cache.getFresh(30_000), { price: 82_000, sources: 3, currency: "USD" });

  // Past 30s fallback window, getFresh returns null
  nowMs += 15_000;
  assert.equal(cache.getFresh(30_000), null);
});

test("refreshFresh never returns a cached spot older than maxAgeMs, even when the fetcher throws", async () => {
  let nowMs = 10_000;
  let fail = false;
  const cache = createWarmCache({
    ttlMs: 15_000,
    now: () => nowMs,
    accept: (v) => spotHasPrice(v, 2),
    fetcher: async () => {
      if (fail) throw new Error("all feeds down");
      return { price: 82_000, sources: 3, currency: "USD" };
    },
  });

  assert.deepEqual(await cache.refreshFresh(30_000), { price: 82_000, sources: 3, currency: "USD" });

  // Within 30 s, a failing fetch falls back to the last good price.
  fail = true;
  nowMs += 20_000;
  assert.deepEqual(await cache.refreshFresh(30_000), { price: 82_000, sources: 3, currency: "USD" });

  // An hour later, refreshNow() still hands back the old price, but refreshFresh() does not.
  nowMs += 3_600_000;
  assert.equal((await cache.refreshNow()).price, 82_000);
  assert.equal(await cache.refreshFresh(30_000), null);

  // Once the feeds answer again, the new price is served.
  fail = false;
  assert.equal((await cache.refreshFresh(30_000)).price, 82_000);
});

test("prices stay warm only while users are active, and a failed fetch then falls back to them", async () => {
  let t = 0;
  let fail = false;
  let fetches = 0;
  const cache = createWarmCache({
    fetcher: async () => {
      fetches++;
      if (fail) throw new Error("feeds stalled");
      return { price: 50_000 + t, sources: 3 };
    },
    ttlMs: 15_000,
    now: () => t,
    accept: (s) => spotHasPrice(s, 2),
  });
  let tick = null;
  let cleared = 0;
  const warmer = createDemandWarmer([cache], {
    intervalMs: 5_000,
    idleMs: 60_000,
    now: () => t,
    setIntervalFn: (fn) => (tick = fn),
    clearIntervalFn: () => cleared++,
  });
  const flush = () => new Promise((r) => setImmediate(r));
  assert.equal(warmer.active(), false, "nothing fetched before anyone uses the LP");
  assert.equal(fetches, 0);

  warmer.touch();
  await flush();
  assert.equal(fetches, 1, "first request: fetched");
  assert.ok(warmer.active());
  t = 10_000;
  tick();
  await flush();
  assert.equal(fetches, 1, "not yet stale");
  t = 20_000;
  tick();
  await flush();
  assert.equal(fetches, 2, "stale: refreshed in the background");

  // a quote 25 s later whose own fetch fails still gets the background price (at most 30 s old)
  fail = true;
  t = 45_000;
  assert.equal((await cache.refreshFresh(30_000))?.price, 50_000 + 20_000);

  // idle for longer than idleMs: the checks stop and nothing more is fetched
  fail = false;
  t = 61_000;
  tick();
  assert.equal(warmer.active(), false);
  assert.equal(cleared, 1);
  const before = fetches;
  t = 200_000;
  await flush();
  assert.equal(fetches, before);

  // a new request starts it again
  warmer.touch();
  await flush();
  assert.equal(fetches, before + 1);
  assert.ok(warmer.active());
  warmer.stop();
  assert.equal(warmer.active(), false);
});
