import test from "node:test";
import assert from "node:assert/strict";
import { createWarmCache, resolveLpStatusPill } from "../web/src/lp-health-cache.js";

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
