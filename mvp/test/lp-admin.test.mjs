// The operator's commands to a running LP.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askLp, serveAdmin, REQUEST_MAX_AGE_MS } from "../src/lp-admin-channel.mjs";
import { manifestsIn, run } from "../src/lp-admin.mjs";
import { buildOverview } from "../src/lp-overview.mjs";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lp-admin-")), "admin");
const plan = {
  positionId: "pos-1", coinTxid: "cb".repeat(32), side: "short", currency: "USD", notional: 10, collateralSats: 33_382, termEnd: 1_796_000_000,
  expiresAt: 1_796_400_000, spot: 59_000, userSats: 16_900, lpSats: 16_482, steps: 10, costSats: 3_500, possible: true, why: "asked for by the operator",
  alsoOnchain: [{ positionId: "pos-9", coinTxid: "c3".repeat(32), collateralSats: 17_197 }], feeAddress: "tb1lp", feeSats: 100,
};

function lp(commands = {}) {
  const dir = tmp();
  const calls = [];
  const all = { list: async () => ({ positions: [plan], feeAddress: "tb1lp", feeSats: 100 }), plan: async () => plan, exit: async () => ({}), cancel: async () => ({ positionId: "pos-1" }), import: async () => ({ imported: [] }), status: async () => ({ exits: [], feeAddress: "tb1lp", feeSats: 1 }), ...commands };
  const logged = Object.fromEntries(Object.entries(all).map(([k, f]) => [k, async (p) => (calls.push([k, p]), f(p))]));
  const channel = serveAdmin(dir, logged, { pollMs: 20 });
  const out = [];
  return { dir, calls, out, close: channel.close, run: (argv, opts = {}) => run(argv, { dir, print: (t) => out.push(t), ...opts }) };
}

test("a request gets its reply, errors included, and leaves no files", async () => {
  const x = lp({ plan: async () => { throw new Error("no open position"); } });
  assert.deepEqual(await askLp(x.dir, "cancel", { id: "a" }), { positionId: "pos-1" });
  await assert.rejects(askLp(x.dir, "plan", { id: "a" }), /no open position/);
  await assert.rejects(askLp(x.dir, "toString"), /unknown command/);
  assert.deepEqual(fs.readdirSync(x.dir), []);
  x.close();
});

test("without a running LP the request is withdrawn, so it is not carried out later", async () => {
  const dir = tmp();
  await assert.rejects(askLp(dir, "exit"), /no running LP/);
  fs.mkdirSync(dir, { recursive: true });
  await assert.rejects(askLp(dir, "exit", {}, { timeoutMs: 100, pollMs: 20 }), /does not answer/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("an old or broken request is not carried out", async () => {
  const x = lp();
  const put = (id, text) => fs.writeFileSync(path.join(x.dir, `${id}.request`), text);
  put("a".repeat(24), JSON.stringify({ command: "exit", at: Date.now() - REQUEST_MAX_AGE_MS - 1_000 }));
  put("b".repeat(24), "{broken");
  put("c".repeat(23), JSON.stringify({ command: "exit", at: Date.now() }));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(x.calls, []);
  assert.match(fs.readFileSync(path.join(x.dir, `${"a".repeat(24)}.reply`), "utf8"), /too old/);
  x.close();
});

test("exit shows everything and starts only after yes", async () => {
  const x = lp();
  await x.run(["exit", "cbcbcbcb"], { confirm: async () => false });
  const text = x.out.join("\n");
  assert.match(text, /also puts pos-9 onchain \(c3c3c3c3, 17,197 sats\)/);
  assert.match(text, /not enough for the fees/);
  assert.match(text, /Not started/);
  assert.ok(!x.calls.some(([c]) => c === "exit"));
  await x.run(["exit", "cbcbcbcb"], { confirm: async () => true });
  assert.deepEqual(x.calls.at(-1), ["exit", { id: "pos-1", seen: plan.coinTxid, acceptLoss: 0 }]);
  await x.run(["exit", "cbcbcbcb", "--max-fee", "12000"], { confirm: async () => true });
  assert.deepEqual(x.calls.at(-1), ["exit", { id: "pos-1", seen: plan.coinTxid, maxCost: 12_000, acceptLoss: 0 }]);
  for (const bad of [["--max-fee"], ["--max-fee", "x"], ["--max-fee", "-1"], ["--fee", "5"], ["--max-fee", "5", "6"]]) {
    await assert.rejects(x.run(["exit", "cbcbcbcb", ...bad], { confirm: async () => true }), /use: exit/);
  }
  x.close();
});

test("exit does not even ask when it is not possible", async () => {
  const x = lp({ plan: async () => ({ ...plan, possible: false, why: "the term has not ended" }) });
  await assert.rejects(x.run(["exit", "pos-1"], { confirm: async () => assert.fail("asked") }), /term has not ended/);
  x.close();
});

test("the loss of other contracts' exits must be typed", async () => {
  const harmed = { ...plan, losesExit: [{ positionId: "pos-5", coinTxid: "a9".repeat(32), collateralSats: 33_252 }], lossUnknown: 1 };
  const x = lp({ plan: async () => harmed });
  let word;
  await x.run(["exit", "cbcbcbcb"], { confirm: async (_q, w) => ((word = w), false) });
  assert.equal(word, "yes 2");
  assert.match(x.out.join("\n"), /pos-5 \(a9a9a9a9, 33,252 sats\) LOSES ITS OWN EXIT/);
  await x.run(["exit", "cbcbcbcb"], { confirm: async () => true });
  assert.equal(x.calls.at(-1)[1].acceptLoss, 2);
  x.close();
});

test("a refusal for the fees says how to accept them", async () => {
  const x = lp({ plan: async () => ({ ...plan, possible: false, why: "an exit costs about 9153 sats of a 16343 sat share" }) });
  await assert.rejects(x.run(["exit", "pos-1"], {}), /--max-fee/);
  x.close();
});

test("signatures are read from a watchtower's list", async () => {
  const m = { vtxo_outpoint: "aa:0", user_manifest_sig_hex: "bb" };
  assert.deepEqual(manifestsIn([{ package: { dispute: { manifest: m } } }, { package: {} }, m, null]), [m, m]);
  assert.deepEqual(manifestsIn({}), []);
  const x = lp({ import: async ({ manifests }) => ({ imported: manifests.map(() => ({ positionId: "pos-1", coinTxid: plan.coinTxid })) }) });
  await x.run(["import-signatures"], { stdin: async () => JSON.stringify([{ package: { dispute: { manifest: m } } }]) });
  assert.match(x.out.join("\n"), /pos-1 cbcbcbcb: signature added\n1 added, from 1 contracts/);
  x.close();
});

test("lists, status, cancel and help", async () => {
  const x = lp();
  await x.run(["exits"]);
  await x.run(["status"]);
  await x.run(["cancel", "pos-1"]);
  assert.equal(await x.run(["nonsense"]), 1);
  assert.equal(await x.run([]), 0);
  assert.match(x.out.join("\n"), /cbcbcbcb {2}10 USD short .*can exit[\s\S]*No exits[\s\S]*exit cancelled[\s\S]*Usage/);
  x.close();
});

test("the overview adds up, and shows nothing but what a console needs", () => {
  const now = 1_796_000_000;
  const list = {
    feeAddress: "tb1lp",
    feeSats: 5,
    positions: [
      { positionId: "a", currency: "USD", side: "short", notional: 10, collateralSats: 100, lpSats: 40, termEnd: now - 1, expiresAt: now + 86_400, hasUserSignature: true },
      { positionId: "b", currency: "USD", side: "long", notional: 3, collateralSats: 50, lpSats: 20, termEnd: now + 9, expiresAt: now + 9 * 86_400, hasUserSignature: false },
      // swept: expired, but counted apart from the coins about to expire
      { positionId: "e", currency: "USD", side: "short", notional: 0, collateralSats: 0, lpSats: 0, termEnd: now + 9, expiresAt: now - 86_400, hasUserSignature: true, coinState: "swept" },
    ],
  };
  const positions = {
    a: { status: "open", userPubHex: "ab".repeat(32), rollCount: 2, fundingRateBpsPerDay: 3, exitSuite: { secretish: 1 } },
    b: { status: "open" },
    e: { status: "open" },
    c: { status: "closed" },
    d: { status: "submitted" },
  };
  const coins = [
    { txid: "t", vout: 0, value: 7, expiresAt: new Date((now + 2 * 86_400) * 1000), steps: 4 },
    { txid: "u", vout: 1, value: 9, isSpent: true },
  ];
  const o = buildOverview({ lp: { name: "x" }, balance: {}, coins, list, positions, relays: {}, tiers: [], pending: {}, nowSecs: now });
  assert.deepEqual(o.totals, {
    open: 3, collateralSats: 150, lpSats: 60, owed: { USD: { toUsers: 10, fromLongs: 3 } },
    swept: 1, expiringSoon: 1, termEnded: 1, withoutSignature: 1, closed: 1, other: 1,
  });
  assert.deepEqual(o.coins, [{ txid: "t", vout: 0, value: 7, daysLeft: 2, steps: 4 }]);
  assert.deepEqual([o.positions[0].user, o.positions[0].rollCount, o.positions[0].termEnded], ["abababab", 2, true]);
  assert.ok(!JSON.stringify(o).includes("secretish"));
});

test("moving money from Bitcoin to Arkade shows the fee first and starts only after yes", async () => {
  const p = { amountSats: 50_000, feeSats: 210, changeSats: 1_000, leftForFeesSats: 21_000, usesFees: false, coins: [] };
  const x = lp({
    bitcoin: async () => ({ readySats: 71_210, poolSats: 60_000, waitingSats: 9_000, waitingUntil: 1_796_000_000, feeSats: 20_210, feesInUse: true, boardingSats: 5_000 }),
    planToArkade: async () => p,
    toArkade: async () => ({ ...p, txid: "ef".repeat(32) }),
  });
  await x.run(["bitcoin"]);
  assert.match(x.out.join("\n"), /71,210 sats can go[^]*60,000 sats of the pool[^]*9,000 sats of that must wait[^]*20,210 sats at the address[^]*not usable while an exit[^]*5,000 sats on their way/);
  await x.run(["to-arkade", "50000"], { confirm: async () => false });
  assert.match(x.out.join("\n"), /50,000 sats from Bitcoin to the pool on Arkade, fee 210 sats; 21,000 sats stay[^]*Not moved/);
  assert.ok(!x.calls.some(([c]) => c === "toArkade"));
  await x.run(["to-arkade", "50000"], { confirm: async () => true });
  assert.deepEqual(x.calls.at(-1), ["toArkade", { amountSats: 50_000, maxFee: 252, allowFees: false }]);
  await x.run(["to-arkade", "max"], { confirm: async () => true });
  assert.equal(x.calls.at(-1)[1].amountSats, "max");
  for (const bad of ["0", "-1", "1e5", "5.5", "all"]) await assert.rejects(x.run(["to-arkade", bad], { confirm: async () => true }), /use: to-arkade/);
  x.close();
});
