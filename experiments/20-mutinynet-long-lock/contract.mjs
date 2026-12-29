/**
 * The contract under test: the leaves of a v8 contract (2 of 3 oracles) with a timelock on the
 * long's dispute leaves. `longL1` picks how the long's onchain (after unroll) leaves are locked.
 */
import {
  VtxoScript, MultisigTapscript, CSVMultisigTapscript, CLTVMultisigTapscript,
  ConditionCSVMultisigTapscript,
} from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";

/** CSV delays count in steps of 512 s: round up, never below the server's exit delay. */
export const csvDelayFor = (secs, exitDelay) => {
  const wanted = BigInt(Math.ceil(Number(secs) / 512) * 512);
  return wanted > exitDelay ? wanted : exitDelay;
};

/**
 * `longL1`:
 * - "cond-drop": <endsAt> CLTV DROP 1, VERIFY, then CSV multisig. Exact end date, but REFUSED by
 *   the server, which makes the whole coin unspendable offchain. Only for the `badleaf` stage.
 * - "csv":       plain CSV multisig with a delay of the whole remaining term
 */
export function buildContract({ long, short, oracles, serverXOnly, exitDelay, endsAt, longL1, createdAt }) {
  const pairs = [[0, 1], [0, 2], [1, 2]].map((p) => p.map((i) => oracles[i]));
  const csv = { type: "seconds", value: exitDelay };
  const condition = btc.Script.encode([btc.ScriptNum(5).encode(BigInt(endsAt)), "CHECKLOCKTIMEVERIFY", "DROP", "OP_1"]);
  const longL1Leaf = (pair) => {
    const pubkeys = [long, ...pair];
    if (longL1 === "csv") {
      return CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: csvDelayFor(endsAt - createdAt, exitDelay) }, pubkeys });
    }
    return ConditionCSVMultisigTapscript.encode({ conditionScript: condition, timelock: csv, pubkeys });
  };
  const leaves = {
    settle: MultisigTapscript.encode({ pubkeys: [long, short, serverXOnly] }),
    exit: CSVMultisigTapscript.encode({ timelock: csv, pubkeys: [long, short] }),
    shortArk: MultisigTapscript.encode({ pubkeys: [short, ...pairs[0], serverXOnly] }),
    shortL1: CSVMultisigTapscript.encode({ timelock: csv, pubkeys: [short, ...pairs[0]] }),
    longArk: CLTVMultisigTapscript.encode({ absoluteTimelock: BigInt(endsAt), pubkeys: [long, ...pairs[0], serverXOnly] }),
    longL1: longL1Leaf(pairs[0]),
  };
  const rest = pairs.slice(1).flatMap((pair) => [
    MultisigTapscript.encode({ pubkeys: [short, ...pair, serverXOnly] }),
    CSVMultisigTapscript.encode({ timelock: csv, pubkeys: [short, ...pair] }),
    CLTVMultisigTapscript.encode({ absoluteTimelock: BigInt(endsAt), pubkeys: [long, ...pair, serverXOnly] }),
    longL1Leaf(pair),
  ]);
  const vtxoScript = new VtxoScript([...Object.values(leaves), ...rest].map((l) => l.script));
  const leaf = (n) => vtxoScript.findLeaf(hex.encode(leaves[n].script));
  return { vtxoScript, leaves, leaf, pkHex: hex.encode(vtxoScript.pkScript), address: vtxoScript.address("tark", serverXOnly).encode() };
}
