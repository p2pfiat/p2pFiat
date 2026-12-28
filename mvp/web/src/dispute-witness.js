// Tapscript witness assembly for the k-of-n Nostracle dispute leaf.
// Kept free of browser-only imports so the Node test suite can exercise it.
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";

/**
 * Parse a dispute leaf script into its kind and its oracle x-only pubkeys, in script order.
 *  - "checksigadd": legacy `<csv> CSV DROP <pk_1> CHECKSIG <pk_2> CHECKSIGADD ... <k> GREATERTHANOREQUAL`
 *  - "csvmultisig": arkd-native `<csv> CSV DROP <pk_1> CHECKSIGVERIFY ... <pk_k> CHECKSIG`
 * Opcodes are read from the decoded script, never by searching raw bytes: a pubkey
 * can contain the byte 0xba (OP_CHECKSIGADD), which made byte search misclassify
 * about a third of 3-key CSVMultisig leaves.
 */
const SIG_OPS = new Set(["CHECKSIG", "CHECKSIGVERIFY", "CHECKSIGADD"]);

function parseKeySigList(ops, startIdx, minKeys, unrecognised) {
  const pubkeysHex = [];
  const sigOps = [];
  for (let i = startIdx; i < ops.length; i++) {
    const op = ops[i];
    if (op instanceof Uint8Array && op.length === 32) {
      if (!SIG_OPS.has(ops[i + 1])) throw unrecognised();
      pubkeysHex.push(hex.encode(op));
      sigOps.push(ops[++i]);
    } else if (SIG_OPS.has(op)) {
      throw unrecognised();
    }
  }
  if (pubkeysHex.length < minKeys) throw new Error(`Dispute leaf has fewer than ${minKeys} keys`);
  return { pubkeysHex, sigOps };
}

/** The number a script pushes, as scure decodes it: a small number, or little-endian bytes. */
function scriptNum(op) {
  if (typeof op === "number") return op;
  if (op instanceof Uint8Array && op.length > 0 && op.length <= 5) return Number(btc.ScriptNum(5).decode(op));
  return null;
}

export function parseDisputeLeaf(disputeScript) {
  const ops = btc.Script.decode(disputeScript);
  const unrecognised = () => new Error("Unrecognised dispute leaf script");
  if (ops[1] !== "CHECKSEQUENCEVERIFY" || ops[2] !== "DROP") throw unrecognised();
  const { pubkeysHex, sigOps } = parseKeySigList(ops, 3, 2, unrecognised);
  const csvSequence = scriptNum(ops[0]);
  if (csvSequence === null) throw unrecognised();
  const last = ops.length - 1;
  if (sigOps.includes("CHECKSIGADD")) {
    // <pk_1> CHECKSIG <pk_i> CHECKSIGADD ... <k> GREATERTHANOREQUAL
    if (sigOps[0] !== "CHECKSIG" || sigOps.slice(1).some((op) => op !== "CHECKSIGADD")) throw unrecognised();
    if (ops[last] !== "GREATERTHANOREQUAL" || last !== 3 + 2 * pubkeysHex.length + 1) throw unrecognised();
    return { kind: "checksigadd", pubkeysHex, csvSequence };
  }
  // <pk_1> CHECKSIGVERIFY ... <pk_k> CHECKSIG, nothing after
  if (sigOps.slice(0, -1).some((op) => op !== "CHECKSIGVERIFY") || sigOps.at(-1) !== "CHECKSIG") throw unrecognised();
  if (last !== 3 + 2 * pubkeysHex.length - 1) throw unrecognised();
  return { kind: "csvmultisig", pubkeysHex, csvSequence };
}

/**
 * Parse a v5 offchain Ark dispute leaf (`<party> CHECKSIGVERIFY <O_1> CHECKSIGVERIFY ... <O_k> CHECKSIGVERIFY <server> CHECKSIG`)
 * with no CSV timelock, in v9 behind `<ends_at> CLTV DROP` for the long side (`opensAt`, else 0). Throws unless syntax, key count (>= 4), and optional trailing `expectedServerPubHex` match.
 */
export function parseOffchainDisputeLeaf(disputeScript, expectedServerPubHex = null) {
  const ops = btc.Script.decode(disputeScript);
  const unrecognised = () => new Error("Unrecognised offchain Ark dispute leaf script");
  if (ops.includes("CHECKSEQUENCEVERIFY") || ops.includes("CHECKSIGADD")) throw unrecognised();
  let opensAt = 0;
  if (ops[1] === "CHECKLOCKTIMEVERIFY") {
    opensAt = scriptNum(ops[0]);
    if (ops[2] !== "DROP" || !(opensAt >= 500_000_000)) throw unrecognised();
    ops.splice(0, 3);
  }
  const { pubkeysHex, sigOps } = parseKeySigList(ops, 0, 4, unrecognised);
  if (sigOps.slice(0, -1).some((op) => op !== "CHECKSIGVERIFY") || sigOps.at(-1) !== "CHECKSIG") throw unrecognised();
  if (ops.length !== 2 * pubkeysHex.length) throw unrecognised();
  const serverPubHex = pubkeysHex.at(-1);
  if (expectedServerPubHex && serverPubHex !== String(expectedServerPubHex).trim().toLowerCase()) {
    throw new Error("Offchain dispute leaf does not end with expected Arkade server pubkey");
  }
  return { kind: "arkmultisig", pubkeysHex, serverPubHex, opensAt };
}

/**
 * Build the signature part of the dispute witness (everything before script + control block).
 * `sigsByPubkeyHex` maps lowercase x-only oracle pubkey hex to a verified 64-byte signature.
 * The first key in the script is checked first, so its signature goes on top of the stack
 * (pushed last).
 *  - checksigadd: one slot per key, empty for oracles that did not sign.
 *  - csvmultisig: exactly one signature per leaf key, no empty slots (an empty sig fails
 *    CHECKSIGVERIFY); throws naming the leaf oracles that did not sign.
 */
export function buildDisputeWitnessSigs(disputeScript, sigsByPubkeyHex) {
  const { kind, pubkeysHex } = parseDisputeLeaf(disputeScript);
  if (kind === "csvmultisig") {
    const missing = pubkeysHex.filter((pk) => !sigsByPubkeyHex.get(pk));
    if (missing.length) {
      throw new Error(
        `Dispute leaf needs all ${pubkeysHex.length} of its oracles to sign; missing ${missing
          .map((pk) => pk.slice(0, 8))
          .join(", ")}`
      );
    }
  }
  const stack = [];
  for (let i = pubkeysHex.length - 1; i >= 0; i--) {
    stack.push(sigsByPubkeyHex.get(pubkeysHex[i]) || new Uint8Array(0));
  }
  return { kind, pubkeysHex, sigs: stack };
}

/**
 * Positions opened before the switch to arkd-native `CSVMultisigTapscript` dispute leaves
 * carry a legacy `OP_CHECKSIGADD` leaf. arkd cannot parse such a taptree, so it rejects every
 * offchain spend of the VTXO (roll, close) with "failed to parse taptree field". Those
 * positions can only exit on L1.
 */
export const LEGACY_POSITION_TEXT =
  "Opened with the old dispute-script format (OP_CHECKSIGADD), which the Ark server cannot parse: " +
  "this position cannot be rolled or closed through Ark. It can only be exited on L1 (unilateral exit).";

/** True when the position's dispute leaf is the legacy `OP_CHECKSIGADD` form. */
export function hasLegacyDisputeLeaf(pos) {
  if (!pos?.disputeScriptHex) return false;
  try {
    return parseDisputeLeaf(hex.decode(pos.disputeScriptHex)).kind === "checksigadd";
  } catch {
    return false;
  }
}
