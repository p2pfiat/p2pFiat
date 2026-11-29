/** Oracle status on position cards (`web/src/nostracle-client.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeLastSeen, oracleSeenState } from "../web/src/nostracle-client.js";

const NOW = 1_796_000_000;

test("a missing relay answer never reads as a silent oracle", () => {
  const state = (rep) => oracleSeenState(rep, NOW).state;
  assert.equal(state({ lastSeenAt: NOW - 1_200, relaysFailed: 4 }), "seen");
  assert.equal(state({ lastSeenAt: NOW - 148_000, relaysFailed: 1 }), "unknown");
  assert.equal(state({ lastSeenAt: NOW - 148_000, relaysFailed: 0 }), "quiet");
  assert.equal(state({ lastSeenAt: null, relaysFailed: 0 }), "quiet");
  assert.equal(state(undefined), "unknown");
});

test("a later scan over a slow relay keeps the earlier sighting", () => {
  const prev = { a: { lastSeenAt: NOW - 600 } };
  const next = { a: { lastSeenAt: NOW - 148_000 }, b: { lastSeenAt: null } };
  const m = mergeLastSeen(prev, next);
  assert.equal(m.a.lastSeenAt, NOW - 600);
  assert.equal(m.b.lastSeenAt, null);
  assert.equal(mergeLastSeen(prev, { a: { lastSeenAt: NOW } }).a.lastSeenAt, NOW);
});
