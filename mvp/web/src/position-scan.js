// Find contract coins of this wallet that are missing from localStorage and from the Nostr
// positions backup. A contract's script depends only on keys (user, LP or P2P peer, oracle
// quorum, Arkade server) and the server's exit delay, never on its terms. So the wallet can
// rebuild the scripts of every contract it could have opened and look them up. Not those of v9: they
// hold the end of the term and the coin's own delay, so a lost one comes back only from the Nostr
// backup or the LP's record.
//  - route "spent-coins": follow this wallet's own spent coins to the Ark txs that spent them,
//    and match those txs' outputs against the candidate scripts. An output that matches no
//    candidate may still be a contract with a counterparty the wallet does not know any more
//    (an LP that stopped publishing offers): the Ark tx's inputs carry their tapscripts, so the
//    keys of everyone who funded it can be read there and tried as counterparties;
//  - route "script": ask the indexer for coins on each candidate script directly (this also
//    finds a contract coin that was renewed into a new coin on the same script);
//  - route "esplora": with Arkade offline, ask Esplora for unspent L1 outputs on the scripts.
// A found coin carries no terms (notional, entry price, side). The LP that holds the record
// can send those back; without it the coin can still be found and shown.
// Shared by the web wallet and the Node tests. No browser-only imports.
import { VtxoScript, MultisigTapscript, CSVMultisigTapscript } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import { buildDisputeLeaves } from "./dispute-manifest.js";

export const LS_FOUND_CONTRACTS_PREFIX = "p2pfiat_found_contracts_v1_";
export const MAX_SCAN_CANDIDATES = 2_000;
export const MAX_ESPLORA_SCRIPTS = 60;
export const SPENT_COIN_PAGES = 20;
export const OUTPUTS_PER_ARK_TX = 4;

const HEX_64 = /^[0-9a-f]{64}$/;
const low = (v) => String(v ?? "").trim().toLowerCase();

/** The 32-byte x-only key of a 32- or 33-byte hex pubkey, or "" when it is not one. */
export function xOnlyHex(pub) {
  const h = low(pub);
  if (HEX_64.test(h)) return h;
  if (/^0[23][0-9a-f]{64}$/.test(h)) return h.slice(2);
  return "";
}

/**
 * The contract taptree for these keys, exactly as the wallet and the LP build it: the settle
 * leaf (user + LP + server), the exit leaf (CSV + user + LP) and, with a quorum of at least two
 * oracles, the dispute leaves.
 */
export function buildContractScript({
  userPubXOnly,
  lpPubXOnly,
  quorum = null,
  serverXOnly,
  exitDelaySecs,
  offchainDisputeV5 = false,
  blindOracleV6 = false,
  manifestV7 = false,
  longLock = null,
  partyLeaves = true,
}) {
  const settleClosure = MultisigTapscript.encode({ pubkeys: [userPubXOnly, lpPubXOnly, serverXOnly] });
  const exitClosure = CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: BigInt(exitDelaySecs) },
    pubkeys: [userPubXOnly, lpPubXOnly],
  });
  const oracles = Array.isArray(quorum?.oracles) ? quorum.oracles.map((o) => o?.pubkey ?? o) : [];
  const k = Number(quorum?.threshold);
  const disputeClosure =
    oracles.length >= 2 && Number.isInteger(k) && k >= 2 && k <= oracles.length
      ? buildDisputeLeaves(
          oracles,
          k,
          exitDelaySecs,
          partyLeaves ? [userPubXOnly, lpPubXOnly] : null,
          partyLeaves && (offchainDisputeV5 || blindOracleV6 || manifestV7) ? serverXOnly : null,
          blindOracleV6 || manifestV7,
          manifestV7,
          longLock
        )
      : null;
  const leaves = [settleClosure.script, exitClosure.script];
  for (const leaf of disputeClosure?.allLeaves || []) leaves.push(leaf.script);
  return { contractScript: new VtxoScript(leaves), settleClosure, exitClosure, disputeClosure };
}

/** `{ threshold, oracles: [{ pubkey }] }` with x-only lowercase keys, or null when unusable. */
export function normalizeScanQuorum(q) {
  if (!q || !Array.isArray(q.oracles)) return null;
  const oracles = q.oracles.map((o) => xOnlyHex(o?.pubkey ?? o));
  const threshold = Number(q.threshold);
  if (oracles.length < 2 || oracles.some((p) => !p)) return null;
  if (!Number.isInteger(threshold) || threshold < 2 || threshold > oracles.length) return null;
  return { threshold, oracles: oracles.map((pubkey) => ({ pubkey })) };
}

const quorumKey = (q) => (q ? `${q.threshold}:${q.oracles.map((o) => o.pubkey).join(",")}` : "none");

// The dispute-leaf layouts a contract can have: v4 (a party key next to the oracles), v5 (v4 plus
// offchain leaves with the server) and v3 (oracle keys only, contracts from before v4).
const LEAF_VARIANTS = [
  { partyLeaves: true, offchainDisputeV5: false },
  { partyLeaves: true, offchainDisputeV5: true },
  { partyLeaves: false, offchainDisputeV5: false },
];

/**
 * Every contract script this wallet could hold with these counterparties and quorums: both
 * roles (this wallet as user, or as LP / P2P maker), each dispute-leaf layout, and without
 * dispute leaves at all. Returns a Map pkScriptHex -> candidate.
 */
export function buildScanCandidates({
  myPubHex,
  counterparties = [],
  quorums = [],
  serverXOnlyHex,
  exitDelaySecs,
  maxCandidates = MAX_SCAN_CANDIDATES,
}) {
  const me = xOnlyHex(myPubHex);
  const server = xOnlyHex(serverXOnlyHex);
  if (!me || !server || !(Number(exitDelaySecs) > 0)) throw new Error("Scan needs the wallet key, server key and exit delay");

  const cps = new Map();
  for (const c of counterparties) {
    const pub = xOnlyHex(c?.pubkey ?? c);
    if (!pub || pub === me || pub === server || cps.has(pub)) continue;
    cps.set(pub, { pubkey: pub, name: String(c?.name || ""), kind: c?.kind === "p2p" ? "p2p" : c?.kind || "lp" });
  }
  const qs = new Map([["none", null]]);
  for (const q of quorums) {
    const n = normalizeScanQuorum(q);
    if (n) qs.set(quorumKey(n), n);
  }

  const out = new Map();
  const meBytes = hex.decode(me);
  const serverBytes = hex.decode(server);
  outer: for (const cp of cps.values()) {
    const cpBytes = hex.decode(cp.pubkey);
    for (const myRole of ["user", "lp"]) {
      const userPubXOnly = myRole === "user" ? meBytes : cpBytes;
      const lpPubXOnly = myRole === "user" ? cpBytes : meBytes;
      for (const quorum of qs.values()) {
        for (const variant of quorum ? LEAF_VARIANTS : LEAF_VARIANTS.slice(0, 1)) {
          if (out.size >= maxCandidates) break outer;
          const { contractScript } = buildContractScript({
            userPubXOnly,
            lpPubXOnly,
            quorum,
            serverXOnly: serverBytes,
            exitDelaySecs,
            ...variant,
          });
          const pkScriptHex = hex.encode(contractScript.pkScript);
          if (out.has(pkScriptHex)) continue;
          out.set(pkScriptHex, {
            pkScriptHex,
            tapTreeHex: hex.encode(contractScript.encode()),
            myRole,
            userPubHex: hex.encode(userPubXOnly),
            lpPubHex: hex.encode(lpPubXOnly),
            counterpartyPubHex: cp.pubkey,
            counterpartyName: cp.name,
            counterpartyKind: cp.kind,
            oracleQuorum: quorum,
            offchainDisputeV5: variant.offchainDisputeV5,
            partyLeaves: variant.partyLeaves,
          });
        }
      }
    }
  }
  return out;
}

/** Every x-only key pushed in the tapscripts of an Ark tx's inputs (a base64 or raw PSBT). */
export function keysInArkTxInputs(psbt) {
  const tx = btc.Transaction.fromPSBT(typeof psbt === "string" ? base64.decode(psbt) : psbt, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    allowUnknown: true,
  });
  const keys = new Set();
  for (let i = 0; i < tx.inputsLength; i++) {
    for (const [, scriptWithVersion] of tx.getInput(i).tapLeafScript || []) {
      const script = scriptWithVersion.subarray(0, scriptWithVersion.length - 1); // last byte: leaf version
      let ops = [];
      try {
        ops = btc.Script.decode(script);
      } catch {
        continue;
      }
      for (const op of ops) if (op instanceof Uint8Array && op.length === 32) keys.add(hex.encode(op));
    }
  }
  return [...keys];
}

const outpointOf = (txid, vout) => `${low(txid)}:${Number(vout || 0)}`;

/** Electrum-style script hash (reversed sha256 of the script), as Esplora's /scripthash wants it. */
export function esploraScriptHash(pkScriptHex) {
  return hex.encode(sha256(hex.decode(low(pkScriptHex))).reverse());
}

async function allPages(fetchPage, maxPages) {
  const coins = [];
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const r = await fetchPage(pageIndex);
    coins.push(...(r?.vtxos || []));
    const next = r?.page?.next;
    const total = r?.page?.total;
    if (!Number.isInteger(next) || next <= pageIndex) break;
    if (Number.isInteger(total) && next >= total) break;
  }
  return coins;
}

function stateOfCoin(v) {
  if (v?.isUnrolled) return "l1";
  if (v?.isSpent) return "spent";
  if (v?.isSwept) return "swept";
  return "ark";
}

/**
 * Look for contract coins on the candidate scripts. `indexer` is the SDK IndexerProvider
 * (`getVtxos`); `esploraGet(path)` returns parsed JSON from Esplora. Coins in `knownOutpoints`
 * (already in localStorage) are left out, and so are coins that were spent: a spent contract
 * coin was closed or renewed, and a renewed one shows up again on its script.
 * Returns { found: [...], checked: { arkTxs, scripts, esploraScripts }, errors: [...] }.
 */
export async function scanForContractCoins({
  indexer = null,
  esploraGet = null,
  arkOnline = true,
  ownScriptsHex = [],
  candidates: initialCandidates,
  candidatesForKeys = null,
  knownOutpoints = new Set(),
  maxEsploraScripts = MAX_ESPLORA_SCRIPTS,
}) {
  const candidates = new Map(initialCandidates);
  const found = new Map();
  const errors = [];
  const checked = { arkTxs: 0, scripts: 0, esploraScripts: 0, keysFromTxs: 0 };
  const known = new Set([...knownOutpoints].map((o) => low(o)));
  const add = (coin, source) => {
    const cand = candidates.get(low(coin.script));
    if (!cand) return;
    const op = outpointOf(coin.txid, coin.vout);
    if (known.has(op)) return;
    const state = coin.state || stateOfCoin(coin);
    if (state === "spent") return;
    const prev = found.get(op);
    if (prev) {
      if (!prev.sources.includes(source)) prev.sources.push(source);
      return;
    }
    found.set(op, {
      outpoint: op,
      txid: low(coin.txid),
      vout: Number(coin.vout || 0),
      valueSats: Number(coin.value || 0),
      state,
      expiresAt: coin.expiresAt || null,
      sources: [source],
      ...cand,
    });
  };

  if (arkOnline && indexer) {
    // Route 1: this wallet's spent coins -> the Ark txs that spent them -> their outputs.
    try {
      const own = ownScriptsHex.map(low).filter(Boolean);
      const spent = own.length
        ? await allPages(
            (pageIndex) => indexer.getVtxos({ scripts: own, spentOnly: true, pageIndex, pageSize: 100 }),
            SPENT_COIN_PAGES
          )
        : [];
      const arkTxids = [...new Set(spent.map((v) => low(v.arkTxId || v.spentBy)).filter((t) => HEX_64.test(t)))];
      checked.arkTxs = arkTxids.length;
      const outpoints = arkTxids.flatMap((txid) =>
        Array.from({ length: OUTPUTS_PER_ARK_TX }, (_, vout) => ({ txid, vout }))
      );
      const outputs = [];
      for (let i = 0; i < outpoints.length; i += 20) {
        const part = outpoints.slice(i, i + 20);
        let r = null;
        try {
          r = await indexer.getVtxos({ outpoints: part });
        } catch {
          // an indexer that refuses the whole batch over one missing output: ask one by one
          const one = await Promise.all(part.map((o) => indexer.getVtxos({ outpoints: [o] }).catch(() => null)));
          r = { vtxos: one.flatMap((x) => x?.vtxos || []) };
        }
        outputs.push(...(r?.vtxos || []));
      }
      // Outputs that are neither this wallet's nor a known contract: read the funders' keys
      // from those Ark txs and add them as counterparties.
      const ownSet = new Set(own);
      const unknownTxids = [
        ...new Set(
          outputs
            .filter((v) => !candidates.has(low(v.script)) && !ownSet.has(low(v.script)) && stateOfCoin(v) !== "spent")
            .map((v) => low(v.txid))
        ),
      ];
      if (unknownTxids.length && candidatesForKeys && indexer.getVirtualTxs) {
        try {
          const keys = new Set();
          for (let i = 0; i < unknownTxids.length; i += 20) {
            const r = await indexer.getVirtualTxs(unknownTxids.slice(i, i + 20));
            for (const psbt of r?.txs || []) {
              try {
                for (const k of keysInArkTxInputs(psbt)) keys.add(k);
              } catch {}
            }
          }
          checked.keysFromTxs = keys.size;
          if (keys.size) for (const [s, c] of candidatesForKeys([...keys])) if (!candidates.has(s)) candidates.set(s, c);
        } catch (e) {
          errors.push(`funding txs: ${e?.message || e}`);
        }
      }
      for (const v of outputs) add(v, "spent-coins");
    } catch (e) {
      errors.push(`spent coins: ${e?.message || e}`);
    }

    // Route 2: every candidate script, straight from the indexer.
    const scripts = [...candidates.keys()];
    for (let i = 0; i < scripts.length; i += 20) {
      const part = scripts.slice(i, i + 20);
      try {
        const coins = await allPages((pageIndex) => indexer.getVtxos({ scripts: part, pageIndex, pageSize: 100 }), 5);
        for (const v of coins) add(v, "script");
        checked.scripts += part.length;
      } catch (e) {
        errors.push(`scripts: ${e?.message || e}`);
        break;
      }
    }
  }

  // Route 3: Arkade offline. Only a coin already on L1 can be seen; ask Esplora, a few scripts.
  if (!arkOnline && esploraGet) {
    const scripts = [...candidates.keys()].slice(0, Math.max(0, maxEsploraScripts));
    for (const s of scripts) {
      try {
        const utxos = await esploraGet(`/scripthash/${esploraScriptHash(s)}/utxo`);
        checked.esploraScripts++;
        for (const u of Array.isArray(utxos) ? utxos : []) {
          add({ txid: u.txid, vout: u.vout, value: u.value, script: s, state: "l1" }, "esplora");
        }
      } catch (e) {
        errors.push(`esplora: ${e?.message || e}`);
        break;
      }
    }
  }

  return { found: [...found.values()], checked, errors, candidates };
}

/**
 * Counterparties and quorums worth trying: every LP and P2P maker in the offer book, every
 * counterparty and quorum of a position this browser still knows (open or closed), keys the
 * user typed, and the quorums built from the Nostracle pool.
 */
export function collectScanInputs({ offers = [], positions = [], extraPubkeys = [], poolQuorums = [] } = {}) {
  const counterparties = [];
  const quorums = [];
  for (const o of offers) {
    if (o?.pubkey) counterparties.push({ pubkey: o.pubkey, name: o.lpName || "", kind: o.makerType === "p2p" ? "p2p" : "lp" });
    if (o?.oracleQuorum) quorums.push(o.oracleQuorum);
  }
  for (const p of positions) {
    for (const k of [p?.lpPubHex, p?.lpPubkey, p?.userPubHex]) {
      if (k) counterparties.push({ pubkey: k, name: p.lpName || "", kind: p.p2p || p.makerType === "p2p" ? "p2p" : "lp" });
    }
    if (p?.oracleQuorum) quorums.push(p.oracleQuorum);
  }
  for (const k of extraPubkeys) counterparties.push({ pubkey: k, name: "", kind: "manual" });
  quorums.push(...poolQuorums);
  return { counterparties, quorums };
}

export function foundContractsKey(userPubHex) {
  return `${LS_FOUND_CONTRACTS_PREFIX}${low(userPubHex)}`;
}

export function loadFoundContracts(storage, userPubHex) {
  try {
    const raw = storage?.getItem(foundContractsKey(userPubHex));
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveFoundContracts(storage, userPubHex, list) {
  try {
    storage?.setItem(foundContractsKey(userPubHex), JSON.stringify(Array.isArray(list) ? list : []));
  } catch {}
}

/** Drop found coins that are now a known position (e.g. after an LP sent the record back). */
export function pruneFoundContracts(list, knownOutpoints) {
  const known = new Set([...knownOutpoints].map((o) => low(o)));
  return (Array.isArray(list) ? list : []).filter((f) => !known.has(low(f?.outpoint)));
}
