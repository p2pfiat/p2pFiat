/** Sending the packages of an exit: a small remainder of Arkade in them must not stop it. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ExitEsploraProvider, PACKAGE_QUERY } from "../web/src/exit-esplora.js";

const answer = (status, body) => {
  const asked = [];
  globalThis.fetch = async (url, opts) => (asked.push([String(url), opts?.method, opts?.body, opts?.signal instanceof AbortSignal]), new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
  return asked;
};

test("a package goes out without a limit on unspendable outputs, also through the SDK's own call", async () => {
  const ok = { package_msg: "success", "tx-results": {} };
  const asked = answer(200, ok);
  assert.deepEqual(await new ExitEsploraProvider("http://x.test/api").broadcastTransaction("aa", "bb"), ok);
  assert.deepEqual(asked, [["http://x.test/api/txs/package?maxburnamount=21000000", "POST", '["aa","bb"]', true]]);
});

test("a refused package says why", async () => {
  const p = new ExitEsploraProvider("http://x.test/api");
  answer(200, { package_msg: "transaction failed", "tx-results": { w: { txid: "t1", error: "bad-txns-inputs-missingorspent" }, v: { txid: "t2" } } });
  await assert.rejects(p.broadcastPackage("aa", "bb"), { message: "Package rejected (transaction failed) — t1: bad-txns-inputs-missingorspent" });
  answer(200, { package_msg: "package-not-child-with-unconfirmed-parents", "tx-results": {} });
  await assert.rejects(p.broadcastPackage("aa", "bb"), { message: "Package rejected (package-not-child-with-unconfirmed-parents)" });
  answer(400, "submitpackage RPC error");
  await assert.rejects(p.broadcastPackage("aa", "bb"), { message: "Failed to broadcast package: submitpackage RPC error (400)" });
});

test("the app, the LP and the watchtower all send it like that", () => {
  const read = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8");
  for (const f of ["../web/src/wallet.js", "../src/lp.mjs", "../src/cli.mjs"]) {
    assert.doesNotMatch(read(f), /new EsploraProvider\(/, f);
    assert.match(read(f), /new ExitEsploraProvider\(/, f);
  }
  assert.ok(read("../../watchtower/src/client.rs").includes(`/txs/package${PACKAGE_QUERY}`));
});
