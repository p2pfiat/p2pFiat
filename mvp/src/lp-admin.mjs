// Commands for the operator of a running LP. On the LP's machine:
//   docker compose -f docker-compose.lp.yml exec p2pfiat-lp node src/lp-admin.mjs <command>
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { askLp } from "./lp-admin-channel.mjs";

const USAGE = `Usage: node src/lp-admin.mjs <command>

  exits                 open positions: term end, expiry, and whether an exit is possible
  exit <id> [--max-fee <sats>]
                        force a position's exit; shows what happens and asks first. With
                        --max-fee it may cost more than half of the LP's share.
  overview              everything a console shows, as JSON
  status                requested, running and finished exits
  cancel <id>           cancel an exit whose first step is not onchain yet
  import-signatures     read a watchtower's list from standard input and keep the user
                        signatures the LP misses

  <id> is a position id, or the first 8 or more characters of its contract coin's txid.`;

const sats = (n) => (n === null || n === undefined ? "?" : `${Number(n).toLocaleString("en-US")} sats`);
const when = (secs) => (secs ? new Date(secs * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "?");

/** One line per position. */
export function positionLine(p) {
  const now = Date.now() / 1000;
  const days = p.expiresAt ? ((p.expiresAt - now) / 86_400).toFixed(1) : "?";
  const state = p.stage && !["closed", "cancelled", "dropped"].includes(p.stage) ? `EXIT ${p.stage}` : p.possible ? "can exit" : `no: ${p.why}`;
  return `${p.positionId.padEnd(18)} ${p.coinTxid.slice(0, 8)}  ${`${p.notional} ${p.currency} ${p.side}`.padEnd(14)} ${sats(p.collateralSats).padStart(13)}  expires ${days} d  ${String(p.steps ?? "?").padStart(3)} steps ${sats(p.costSats).padStart(12)}  ${state}`;
}

/** What the operator must know before saying yes. */
export function planText(p) {
  return [
    `Position ${p.positionId}: ${p.notional} ${p.currency} ${p.side}, ${sats(p.collateralSats)}`,
    `  contract coin   ${p.coinTxid}`,
    `  term ended      ${when(p.termEnd)}`,
    `  expires         ${when(p.expiresAt)}`,
    `  at ${p.spot} now: user about ${sats(p.userSats)}, LP about ${sats(p.lpSats)} (the price when it is signed counts)`,
    `  ${p.steps} transactions onchain, about ${sats(p.costSats)} in fees; the LP has ${sats(p.feeSats)} for that at`,
    `  ${p.feeAddress}`,
    ...(Number(p.feeSats) < Number(p.costSats) ? ["  ! not enough for the fees: it waits until you send more"] : []),
    ...(p.alsoOnchain || []).map(
      (o) => `  ! also puts ${o.positionId} onchain (${o.coinTxid.slice(0, 8)}, ${sats(o.collateralSats)}): it can then only be settled onchain`
    ),
    ...(p.losesExit || []).map(
      (o) => `  ! ${o.positionId} (${o.coinTxid.slice(0, 8)}, ${sats(o.collateralSats)}) LOSES ITS OWN EXIT: it hangs from this chain, and the operator claims what it was made from`
    ),
    ...(p.lossUnknown ? [`  ! for ${p.lossUnknown} other contracts that could not be checked`] : []),
  ].join("\n");
}

/** The manifests in a watchtower's list, or a plain list of manifests. */
export function manifestsIn(json) {
  return (Array.isArray(json) ? json : []).map((x) => x?.package?.dispute?.manifest || x).filter((m) => m?.vtxo_outpoint);
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

export async function run(argv, { dir, print = console.log, confirm, stdin = readStdin } = {}) {
  const [command, id] = argv;
  if (command === "exits") {
    const r = await askLp(dir, "list");
    for (const p of r.positions) print(positionLine(p));
    print(`${r.positions.length} open; ${sats(r.feeSats)} for fees at ${r.feeAddress}`);
  } else if (command === "overview") {
    print(JSON.stringify(await askLp(dir, "overview"), null, 2));
  } else if (command === "exit" && id) {
    let maxCost;
    if (argv.length > 2) {
      maxCost = argv[2] === "--max-fee" && argv.length === 4 && /^[1-9]\d{0,8}$/.test(argv[3]) ? Number(argv[3]) : NaN;
      if (!(maxCost > 0)) throw new Error("use: exit <id> --max-fee <sats>");
    }
    const p = await askLp(dir, "plan", { id, maxCost });
    print(planText(p));
    if (!p.possible) {
      const tooDear = /^an exit costs/.test(p.why) && !maxCost;
      throw new Error(`not possible: ${p.why}${tooDear ? "; to accept that, add --max-fee <sats>" : ""}`);
    }
    if (p.costSats > p.lpSats) print("  ! the fees are more than the LP's whole share");
    const loss = (p.losesExit?.length || 0) + (p.lossUnknown || 0);
    const word = loss ? `yes ${loss}` : "yes";
    const question = loss
      ? `${loss} other contracts lose, or may lose, their own exit. Renew those first. Type "${word}" to start anyway: `
      : "This cannot be undone once the first step is onchain. Type yes to start: ";
    if (!(await confirm(question, word))) return print("Not started.");
    await askLp(dir, "exit", { id: p.positionId, seen: p.coinTxid, maxCost, acceptLoss: loss });
    print("Requested. Follow it with: status");
  } else if (command === "status") {
    const r = await askLp(dir, "status");
    for (const e of r.exits) {
      print(`${e.positionId.padEnd(18)} ${e.coinTxid.slice(0, 8)}  ${e.stage}, ${e.steps} steps sent${e.message ? `; ${e.message}` : ""}`);
      if (e.closeTxid) print(`  paid: user ${sats(e.userPayoutSats)}, LP ${sats(e.lpPayoutSats)} in ${e.closeTxid}`);
    }
    if (r.exits.length === 0) print("No exits.");
    print(`${sats(r.feeSats)} for fees at ${r.feeAddress}`);
  } else if (command === "cancel" && id) {
    print(`${(await askLp(dir, "cancel", { id })).positionId}: exit cancelled`);
  } else if (command === "import-signatures") {
    const manifests = manifestsIn(JSON.parse(await stdin()));
    const r = await askLp(dir, "import", { manifests });
    for (const p of r.imported) print(`${p.positionId} ${p.coinTxid.slice(0, 8)}: signature added`);
    print(`${r.imported.length} added, from ${manifests.length} contracts in the list`);
  } else {
    print(USAGE);
    return command && !["help", "--help", "-h"].includes(command) ? 1 : 0;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataDir = path.resolve(process.env.LP_DATA_DIR || path.resolve(import.meta.dirname, "../data"));
  const confirm = async (question, word) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(question);
    rl.close();
    return answer.trim().toLowerCase() === word;
  };
  run(process.argv.slice(2), { dir: path.join(dataDir, "admin"), confirm }).then(
    (code) => process.exit(code || 0),
    (err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  );
}
