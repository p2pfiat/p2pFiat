import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

/**
 * What the user signs to tell the watchtower that a coin was spent offchain, for example by a
 * cooperative close. The watchtower believes the operator's "spent" only with such a proof.
 * Must match `release_digest` in `watchtower/src/service.rs`. Only the contract's user key counts there, so
 * between two users the app that took the order also releases the other user's watchtower.
 */
export function watchtowerReleaseDigest(vtxoOutpoint, releasedAt) {
  const msg = `p2pfiat/watchtower-release/v1:${String(vtxoOutpoint).trim().toLowerCase()}:${Number(releasedAt)}`;
  return sha256(new TextEncoder().encode(msg));
}

/** The NIP-17 message that releases the watch on `vtxoOutpoint`, signed with the user's key. */
export function watchtowerReleaseMessage(vtxoOutpoint, releasedAt, privHex) {
  const outpoint = String(vtxoOutpoint).trim().toLowerCase();
  const sig = hex.encode(schnorr.sign(watchtowerReleaseDigest(outpoint, releasedAt), hex.decode(privHex)));
  return { type: "release_coin", vtxo_outpoint: outpoint, released_at: Number(releasedAt), sig };
}

/**
 * Coins of this user's positions that were spent offchain and not yet released: the coin of a
 * position closed offchain, and the old coin of a roll or renewal (`spentCoins`). Each item is
 * `{ positionId, outpoint, kind }`, with `kind` "close" or "roll".
 */
export function coinsToRelease(positions, userPubHex, nowSecs, withinSecs = 8 * 86_400) {
  const mine = String(userPubHex || "").toLowerCase();
  const out = [];
  for (const p of Object.values(positions || {})) {
    if (!p?.positionId || String(p.userPubHex || "").toLowerCase() !== mine) continue;
    for (const c of p.spentCoins || []) {
      if (!c.releasedAt && nowSecs - Number(c.at || 0) < withinSecs) {
        out.push({ positionId: p.positionId, outpoint: c.outpoint, kind: "roll" });
      }
    }
    if (
      p.status === "closed" &&
      !p.settledOnchain &&
      p.vtxoTxid &&
      !p.watchtowerReleasedAt &&
      nowSecs - Number(p.closedAt || 0) < withinSecs
    ) {
      out.push({ positionId: p.positionId, outpoint: `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`, kind: "close" });
    }
  }
  return out;
}

/** `spentCoins` with the coin the position leaves at a roll or renewal. */
export function withSpentCoin(pos, newTxid, nowSecs) {
  const spent = pos?.spentCoins || [];
  if (!pos?.vtxoTxid || pos.vtxoTxid === newTxid) return spent;
  const outpoint = `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`;
  if (spent.some((c) => c.outpoint === outpoint)) return spent;
  return [...spent, { outpoint, at: nowSecs }].slice(-8);
}
