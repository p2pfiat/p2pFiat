import test from "node:test";
import assert from "node:assert/strict";
import { timeArkadeCalls } from "../src/arkade-timing.mjs";

const TXID = "ab".repeat(32);

function setup(finalize = async () => {}) {
  let t = 0;
  const lines = [];
  class Provider {
    url = "https://ark.test";
    async submitTx(tx, cks) {
      t += 800;
      return { arkTxid: TXID, tx, cks, url: this.url };
    }
    async finalizeTx(...args) {
      t += 27_340;
      return finalize(...args);
    }
  }
  const provider = new Provider();
  assert.equal(timeArkadeCalls(provider, { log: (l) => lines.push(l), now: () => t }), provider);
  return { provider, lines };
}

test("submit and finalize are timed, and their arguments and results pass through", async () => {
  const seen = [];
  const { provider, lines } = setup(async (...a) => seen.push(a));
  assert.deepEqual(await provider.submitTx("tx", ["ck"]), { arkTxid: TXID, tx: "tx", cks: ["ck"], url: "https://ark.test" });
  await provider.finalizeTx(TXID, ["final"]);
  assert.deepEqual(seen, [[TXID, ["final"]]]);
  assert.match(lines[0], /Arkade submit\s*: ababababababab… took 0\.8 s/);
  assert.match(lines[1], /Arkade finalize\s*: ababababababab… took 27\.3 s/);
});

test("a failed call is logged with its time and throws the same error", async () => {
  const boom = new Error("server busy");
  const { provider, lines } = setup(async () => {
    throw boom;
  });
  await assert.rejects(() => provider.finalizeTx(TXID, []), (e) => e === boom);
  assert.match(lines[0], /Arkade finalize\s*: ababababababab… failed after 27\.3 s \(server busy\)/);
});
