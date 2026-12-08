import test from "node:test";
import assert from "node:assert/strict";
import { createNetMonitor, parseNetDev } from "../src/net-monitor.mjs";

const HEADER = "Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets\n";
const line = (name, rx, tx) => `${name}: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0`;
const netDev = (rows) => HEADER + rows.map(([n, rx, tx]) => line(n, rx, tx)).join("\n") + "\n";

test("parseNetDev reads receive and transmit bytes per interface", () => {
  const parsed = parseNetDev(netDev([["lo", 5, 5], ["eth0", 1000, 200], ["veth3d3522f", 7, 9000]]));
  assert.deepEqual(parsed.eth0, { rx: 1000, tx: 200 });
  assert.deepEqual(parsed.veth3d3522f, { rx: 7, tx: 9000 });
  // the kernel writes "name:bytes" without a space for long counters
  assert.deepEqual(parseNetDev(HEADER + "  end0:123 0 0 0 0 0 0 0 456 0\n").end0, { rx: 123, tx: 456 });
});

test("network monitor: LP rates, host card, named services, heavy unnamed bridges and alerts", () => {
  let t = 1_000_000;
  let self = { eth0: [0, 0] };
  let host = {};
  const mon = createNetMonitor({
    readSelf: () => netDev(Object.entries(self).map(([n, [rx, tx]]) => [n, rx, tx])),
    readHost: () => netDev(Object.entries(host).map(([n, [rx, tx]]) => [n, rx, tx])),
    nowSecs: () => t,
    alertKBps: 200,
  });
  const KB = 1024;
  // 11 samples a minute apart: LP 5 KB/s in; watchtower downloads 900 KB/s (bridge tx);
  // the nostracles 15 KB/s; an unnamed bridge 50 KB/s; a quiet one 1 KB/s
  for (let i = 0; i <= 10; i++) {
    const s = i * 60;
    self = { lo: [9e9, 9e9], eth0: [5 * KB * s, 2 * KB * s] };
    host = {
      lo: [1, 1],
      end0: [1000 * KB * s, 40 * KB * s],
      tailscale0: [KB * s, KB * s],
      "p2pf-watchtower": [10 * KB * s, 900 * KB * s],
      "p2pf-nostracle": [12 * KB * s, 15 * KB * s],
      "br-d21d59b40234": [3 * KB * s, 50 * KB * s],
      "br-quiet": [KB * s, KB * s],
      veth3d3522f: [10 * KB * s, 900 * KB * s],
    };
    t = 1_000_000 + s;
    mon.sample();
  }
  const snap = mon.snapshot();
  assert.equal(snap.available, true);
  assert.equal(snap.lp.now.rxKBps, 5);
  assert.equal(snap.lp.now.txKBps, 2);
  assert.equal(snap.host.avg10m.rxKBps, 1000, "only the network card, not tailscale or bridges");
  assert.deepEqual(
    snap.services.map((s) => [s.name, s.avg10m.rxKBps, s.avg10m.txKBps]),
    [["nostracle", 15, 12], ["watchtower", 900, 10]],
    "a bridge's transmit is what its containers download"
  );
  assert.deepEqual(snap.otherBridges.map((b) => b.name), ["br-d21d59b40234"]);
  assert.equal(snap.lp.totalMB.rx, Math.round(((5 * 600) / 1024) * 10) / 10);
  assert.equal(snap.alerts.length, 1);
  assert.match(snap.alerts[0], /^watchtower: 900 KB\/s in/);
});

test("network monitor: a counter reset gives no rate, and missing counters are reported", () => {
  let t = 0;
  let rx = 10_000_000;
  const mon = createNetMonitor({
    readSelf: () => netDev([["eth0", rx, 0]]),
    readHost: () => {
      throw new Error("ENOENT");
    },
    nowSecs: () => t,
  });
  mon.sample();
  t = 60;
  rx = 100; // container restarted
  mon.sample();
  const snap = mon.snapshot();
  assert.equal(snap.lp.now, null);
  assert.equal(snap.host, null);
  assert.match(snap.errors.join(" "), /host counters: ENOENT/);

  const none = createNetMonitor({ readSelf: () => { throw new Error("no /proc"); }, readHost: null });
  none.sample();
  assert.equal(none.snapshot().available, false);
});
