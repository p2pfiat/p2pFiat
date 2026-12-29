// When Arkade changes its signing key.
//
// Every contract names the server's key in the leaves that spend it on Arkade. A new key makes the
// old one deprecated, with a cutoff date or (0) without one yet. Until the cutoff Arkade signs for
// the old key as before; after it, it refuses to, both offchain and in a batch, except to recover a
// coin it swept. On Bitcoin nothing changes: the leaves used there do not name the server.
//
// So a contract moves to the new key while the old one still works: a renewal pays the coin into the
// same contract with the new key, which both parties build from what their own Arkade server says.
// One that was not moved in time leaves through Bitcoin before its coin expires.
import { DefaultVtxo } from "@arkade-os/sdk";
import { hex } from "@scure/base";

const low = (v) => String(v ?? "").trim().toLowerCase();
/** The 32-byte x-only form of a 32- or 33-byte hex key. */
const xOnly = (k) => (low(k).length === 66 ? low(k).slice(2) : low(k));

export const KEY_CLOSED_TEXT =
  "Arkade has a new key and no longer signs for this contract: it can only be closed through Bitcoin";

/** A cutoff in unix seconds, 0 without one. One that cannot be read counts as past: 1. */
function cutoffSecs(date) {
  const secs = Number(date || 0);
  return Number.isFinite(secs) && secs >= 0 ? secs : 1;
}

let known = null; // { active, old: Map(x-only hex -> cutoff in unix seconds, 0 without one) }

/** What the Arkade server says about its keys (`/v1/info`); the wallet and the LP each call it. */
export function setServerKeys(info) {
  known = info?.signerPubkey
    ? {
        active: xOnly(info.signerPubkey),
        old: new Map((info.deprecatedSigners || []).filter((s) => s?.pubkey).map((s) => [xOnly(s.pubkey), cutoffSecs(s.cutoffDate)])),
      }
    : null;
}

/** The server key in the contract of `pos`, or null (a contract from before manifest v5). */
export function contractServerKey(pos) {
  return low(pos?.disputeManifest?.ark_server_pubkey_hex) || null;
}

/**
 * What Arkade does for the contract of `pos`: "current"; "old", the key was replaced and still signs;
 * or "closed", it signs no more. On Bitcoin the key does not matter, so there it is always "current".
 */
export function contractKeyState(pos, nowSecs = Date.now() / 1000) {
  const key = contractServerKey(pos);
  if (!known || !key || pos.onchain || key === known.active) return "current";
  if (!known.old.has(key)) return "closed";
  const cutoff = known.old.get(key);
  return cutoff && nowSecs > cutoff ? "closed" : "old";
}

/**
 * True when no forced exit on Arkade can start for `pos` any more. One that a Nostracle signed
 * already (`pendingDispute`) may still be finished: Arkade can have accepted it before the cutoff.
 */
export const arkExitClosed = (pos, nowSecs) => contractKeyState(pos, nowSecs) === "closed" && !pos.pendingDispute;

/** Until when Arkade signs for the old key of `pos`, in unix seconds; 0 when it gave no date. */
export function keyCutoffAt(pos) {
  return known?.old.get(contractServerKey(pos)) || 0;
}

/** Those of a party's own `coins` that sit on `arkScript`, its script under the present server key. */
export function onScript(coins, arkScript) {
  const own = hex.encode(arkScript.pkScript);
  return coins.filter((c) => !c.script || low(c.script) === own);
}

/** How many sats the SDK's `migrateDeprecatedSignerVtxos` moved to the new key; throws when it failed. */
export function movedSats(report) {
  if (report?.vtxos?.error) throw new Error(`moving coins to Arkade's new key failed: ${report.vtxos.error}`);
  return (report?.vtxos?.migrated || []).reduce((sum, c) => sum + Number(c.value || 0), 0);
}

const arkScriptHex = (pubHex, serverHex, exitDelaySecs) =>
  hex.encode(
    new DefaultVtxo.Script({
      pubKey: hex.decode(pubHex),
      serverPubKey: hex.decode(serverHex),
      csvTimelock: { type: "seconds", value: BigInt(exitDelaySecs) },
    }).pkScript
  );

/**
 * `pos` with the oracles' Arkade addresses for the server key `serverHex`: those hold that key too.
 * Only the standard ones follow; an address an oracle chose itself stays. The same `pos` when its
 * contract has this key already.
 */
export function onServerKey(pos, serverHex, exitDelaySecs) {
  const from = contractServerKey(pos);
  const to = xOnly(serverHex);
  const list = pos?.disputeManifest?.oracle_payout_scripts;
  if (!from || from === to || !list?.length) return pos;
  const oldDelay = pos.exitDelaySecs || exitDelaySecs;
  const oracle_payout_scripts = list.map((s) => {
    const pub = xOnly(s.pubkey_hex);
    return low(s.ark_script_hex) === arkScriptHex(pub, from, oldDelay) ? { ...s, ark_script_hex: arkScriptHex(pub, to, exitDelaySecs) } : s;
  });
  return { ...pos, disputeManifest: { ...pos.disputeManifest, oracle_payout_scripts } };
}
