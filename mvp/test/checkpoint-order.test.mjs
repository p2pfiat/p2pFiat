import test from "node:test";
import assert from "node:assert/strict";
import { Transaction } from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { serverCheckpointFor } from "../web/src/ark-tx-verify.js";

function ck(fill) {
  const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: new Uint8Array(32).fill(fill), index: 0 });
  tx.addOutput({ script: new Uint8Array([0x51, 0x20, ...new Uint8Array(32).fill(fill)]), amount: 1000n });
  return tx;
}

test("server checkpoints are matched by txid, whatever order Arkade returns them in", () => {
  const userCk = ck(1);
  const lpCk = ck(2);
  const b64 = (tx) => base64.encode(tx.toPSBT());
  const swapped = [b64(lpCk), b64(userCk)];
  assert.equal(Transaction.fromPSBT(base64.decode(serverCheckpointFor(swapped, userCk, 0))).id, userCk.id);
  assert.equal(Transaction.fromPSBT(base64.decode(serverCheckpointFor(swapped, lpCk, 1))).id, lpCk.id);
  const inOrder = [b64(userCk), b64(lpCk)];
  assert.equal(Transaction.fromPSBT(base64.decode(serverCheckpointFor(inOrder, lpCk, 1))).id, lpCk.id);
});

test("when no server checkpoint matches, the one at the index is returned so the check reports it", () => {
  const other = base64.encode(ck(9).toPSBT());
  assert.equal(serverCheckpointFor([other], ck(1), 0), other);
  assert.equal(serverCheckpointFor(undefined, ck(1), 0), undefined);
});
