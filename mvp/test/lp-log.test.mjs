/**
 * The LP prints the Arkade SDK's repeated "Esplora websocket unavailable" warning once, then
 * a summary every interval, while other warnings pass through unchanged (`throttleRepeatedLog`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { throttleRepeatedLog } from "../src/lp.mjs";

test("repeated Esplora warning is printed once, then summarised; other lines pass", () => {
  const out = [];
  let t = 0;
  const warn = throttleRepeatedLog((...a) => out.push(a.join(" ")), {
    match: /^Esplora websocket unavailable/,
    intervalMs: 30 * 60_000,
    now: () => t,
  });
  const esplora = "Esplora websocket unavailable (wss://mutinynet.com/api/v1/ws); falling back to HTTP polling every 15000ms for 2 address(es) while retrying the socket";
  warn(esplora);
  for (let i = 0; i < 40; i++) {
    t += 15_000;
    warn(esplora);
  }
  warn("  LP offers: publish failed: boom");
  assert.equal(out.length, 2, "first warning + the unrelated line only");
  assert.match(out[0], /^Esplora websocket unavailable.*further repeats are summarised/);
  assert.equal(out[1], "  LP offers: publish failed: boom");

  t = 31 * 60_000;
  warn(esplora);
  assert.equal(out.length, 3);
  assert.match(out[2], /^Esplora websocket unavailable \(wss:\/\/mutinynet\.com\/api\/v1\/ws\) - repeated 41 time\(s\) in the last 31 min/);
});
