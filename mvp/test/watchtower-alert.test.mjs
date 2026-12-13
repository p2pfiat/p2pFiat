import { test } from "node:test";
import assert from "node:assert/strict";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { alertDigest, getAlertAddress, setAlertAddress, signedAlert } from "../web/src/watchtower-alert.js";
import { applyWatchtowerReply, watchtowerConfirmed, watchtowerSent, watchtowerSyncDue } from "../web/src/watchtower-bounty.js";
import { BUG_REPORT_NPUB, npubToHex } from "../web/src/bug-report-config.js";

const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
};

test("the digest is the one the watchtower checks (same vector in watchtower/src/alerts.rs)", () => {
  assert.equal(
    hex.encode(alertDigest(`${"ab".repeat(32)}:0`, "cd".repeat(32), 1_796_000_000)),
    "67db648d9ffa7c1b3ee715b10a6883eacfde1949c66283834e5278e1618332fe"
  );
});

test("an address is an npub or hex, off is remembered, and each change is newer", () => {
  const s = memory();
  assert.equal(getAlertAddress(s), null);
  assert.equal(setAlertAddress("", s, 5_000), "");
  assert.equal(getAlertAddress(s), null, "never set: nothing to tell the watchtower");
  assert.throws(() => setAlertAddress("npub1nonsense", s), /npub1/);
  assert.equal(setAlertAddress(BUG_REPORT_NPUB, s, 5_000), npubToHex(BUG_REPORT_NPUB));
  assert.equal(getAlertAddress(s).at, 5);
  setAlertAddress(npubToHex(BUG_REPORT_NPUB).toUpperCase(), s, 9_000);
  assert.equal(getAlertAddress(s).at, 5, "the same address is no change");
  setAlertAddress("", s, 1_000);
  assert.deepEqual(getAlertAddress(s), { pubkey: "", at: 6 });
});

test("the contract key signs the address for one coin", () => {
  const sk = new Uint8Array(32).fill(7);
  const a = signedAlert("aa:1", { pubkey: "cd".repeat(32), at: 9 }, (m) => schnorr.sign(m, sk));
  assert.ok(schnorr.verify(hex.decode(a.sig), alertDigest("aa:1", a.pubkey, a.created_at), schnorr.getPublicKey(sk)));
});

test("a changed address is sent again, and only once when the watchtower confirms", () => {
  const wt = "ee".repeat(32);
  const pos = { vtxoTxid: "aa".repeat(32), vtxoVout: 0 };
  const reply = { type: "registered", package_id: "p", vtxo_outpoint: `${pos.vtxoTxid}:0` };
  const confirm = (p) => applyWatchtowerReply({ p }, reply, wt);
  let p = confirm({ ...pos, watchtower: watchtowerSent(pos, wt, 0) });
  assert.equal(watchtowerSyncDue(p, wt, 1), false, "no address set: nothing changes");
  assert.equal(watchtowerSyncDue(p, wt, 1, 50), true);
  assert.equal(watchtowerConfirmed(p, wt), true, "the coin stays protected meanwhile");
  p = { ...p, watchtower: watchtowerSent(p, wt, 1, 50) };
  assert.equal(watchtowerSyncDue(p, wt, 2, 50), false, "wait for the answer first");
  assert.equal(watchtowerSyncDue(p, wt, 1_000_000, 50), true);
  p = confirm(p);
  assert.equal(watchtowerSyncDue(p, wt, 1e12, 50), false);
});
