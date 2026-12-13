import { test } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { coinsToRelease, watchtowerReleaseDigest, watchtowerReleaseMessage, withSpentCoin } from "../web/src/watchtower-release.js";

const COIN = `${"12".repeat(32)}:0`;

test("the release digest matches the watchtower's release_digest", () => {
  // the same vector is checked in watchtower/src/service.rs
  assert.equal(
    hex.encode(watchtowerReleaseDigest(COIN, 1_795_000_000)),
    "da5e5cd15efd9c122b89f8fcc17782b6f1d120287893e38b9071b1e37098b3d4"
  );
  assert.deepEqual(watchtowerReleaseDigest(` ${COIN.toUpperCase()} `, 1_795_000_000), watchtowerReleaseDigest(COIN, 1_795_000_000));
});

test("the release is signed by the user's key over the coin and time", () => {
  const priv = "0b".repeat(32);
  const pub = hex.encode(schnorr.getPublicKey(hex.decode(priv)));
  const msg = watchtowerReleaseMessage(COIN, 1_795_000_000, priv);
  assert.equal(msg.type, "release_coin");
  assert.equal(msg.vtxo_outpoint, COIN);
  assert.equal(msg.released_at, 1_795_000_000);
  assert.ok(schnorr.verify(hex.decode(msg.sig), watchtowerReleaseDigest(COIN, 1_795_000_000), hex.decode(pub)));
  assert.ok(!schnorr.verify(hex.decode(msg.sig), watchtowerReleaseDigest(COIN, 1_795_000_001), hex.decode(pub)));
});

test("only the user's own offchain spends are released, once", () => {
  const me = "aa".repeat(32);
  const now = 1_795_000_000;
  const base = { status: "closed", vtxoTxid: "12".repeat(32), vtxoVout: 0, userPubHex: me, closedAt: now - 3600 };
  const positions = {
    a: { ...base, positionId: "a" },
    onchain: { ...base, positionId: "onchain", settledOnchain: true },
    open: { ...base, positionId: "open", status: "open" },
    done: { ...base, positionId: "done", watchtowerReleasedAt: now - 60 },
    old: { ...base, positionId: "old", closedAt: now - 9 * 86_400 },
    lp: { ...base, positionId: "lp", userPubHex: "bb".repeat(32), spentCoins: [{ outpoint: "cc:0", at: now }] },
    rolled: {
      ...base,
      positionId: "rolled",
      status: "open",
      spentCoins: [
        { outpoint: "dd:0", at: now - 60 },
        { outpoint: "ee:0", at: now - 60, releasedAt: now - 30 },
      ],
    },
  };
  assert.deepEqual(coinsToRelease(positions, me.toUpperCase(), now), [
    { positionId: "a", outpoint: `${"12".repeat(32)}:0`, kind: "close" },
    { positionId: "rolled", outpoint: "dd:0", kind: "roll" },
  ]);
});

test("a roll or renewal remembers the coin it leaves", () => {
  const pos = { vtxoTxid: "aa".repeat(32), vtxoVout: 1 };
  const once = withSpentCoin(pos, "bb".repeat(32), 100);
  assert.deepEqual(once, [{ outpoint: `${"aa".repeat(32)}:1`, at: 100 }]);
  assert.deepEqual(withSpentCoin({ ...pos, spentCoins: once }, "bb".repeat(32), 200), once, "not twice");
  assert.deepEqual(withSpentCoin(pos, "aa".repeat(32), 100), [], "the same coin is not left");
});
