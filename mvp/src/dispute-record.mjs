// The oracles publish every dispute signature they give (nostracle, Nostr kind 8881). When somebody
// else asked them first and does not broadcast the payout, the LP finishes that same transaction
// with the published signatures: no oracle signs another one for the coin.
import * as btc from "@scure/btc-signer";
import { Transaction, toXOnly } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { computeEventId } from "./offerbook.mjs";
import { buildDisputeTx } from "../web/src/dispute-exit.js";
import { computeDisputeManifestHash, computeExitRequestHash } from "../web/src/dispute-manifest.js";
import { hasValidSignatureFrom, tapLeafHashOf } from "../web/src/pending-recovery.js";

export const DISPUTE_RECORD_KIND = 8881;
export const EXIT_REQUEST_RECORD_KIND = 8882;

/** The records in `events` that a quorum oracle signed itself, for this coin. */
export function parseDisputeRecords(events, outpoint, oracles) {
  const keys = new Set(oracles.map((o) => String(o.pubkey).toLowerCase()));
  const out = [];
  for (const ev of events || []) {
    try {
      if (ev.kind !== DISPUTE_RECORD_KIND || !keys.has(ev.pubkey) || computeEventId(ev) !== ev.id) continue;
      if (!schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(ev.pubkey))) continue;
      const r = JSON.parse(ev.content);
      if (r.type !== "p2pfiat-dispute-signature" || r.oracle_pubkey_hex !== ev.pubkey || r.vtxo_outpoint !== outpoint) continue;
      out.push(r);
    } catch {
      // not a record
    }
  }
  return out;
}

/** What a signed transaction pays the watchtower: output 2 before v4; v4 to v7 pay none. */
function bountyIn(manifest, tx) {
  const version = Number(manifest.manifest_version || 1);
  if (tx.outputsLength < 3 || (version >= 4 && version < 8)) return 0;
  const out = tx.getOutput(2);
  if (version >= 8 && hex.encode(out.script) !== String(manifest.watchtower_bounty_script_hex).toLowerCase()) return 0;
  return Number(out.amount);
}

/**
 * The transactions the oracles are bound to, each as `{ built, request, partySig }` for
 * collectDisputeSigs: `request` answers with a published signature where there is one and asks the
 * oracle otherwise; `partySig(sighash, leafScript)` is the published signature of a v4 leaf's party.
 * Only transactions that pay the manifest's two addresses and that an oracle really signed.
 */
export function boundTransactions(manifest, records, ask) {
  const byTx = new Map();
  for (const r of records) {
    try {
      const tx = btc.Transaction.fromRaw(hex.decode(r.raw_tx_hex), { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true });
      const input = tx.getInput(0);
      if (tx.inputsLength !== 1 || `${hex.encode(input.txid)}:${input.index}` !== manifest.vtxo_outpoint) continue;
      const script = (i) => hex.encode(tx.getOutput(i).script);
      if (script(0) !== manifest.user_payout_script_hex || script(1) !== manifest.lp_payout_script_hex) continue;
      const total = BigInt(manifest.total_collateral_sats);
      const pkScript = hex.decode(manifest.vtxo_pk_script_hex);
      const leafSighash = (leaf) => tx.preimageWitnessV1(0, [pkScript], btc.SigHash.DEFAULT, [total], undefined, leaf, 0xc0);
      const sighash = leafSighash(hex.decode(r.dispute_script_hex));
      if (!schnorr.verify(hex.decode(r.signature_hex), sighash, hex.decode(r.oracle_pubkey_hex))) continue;
      if (!byTx.has(tx.id)) {
        const amounts = Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i).amount);
        const { params } = buildDisputeTx(manifest, { disputeTimestamp: Number(r.dispute_timestamp), spot: 1, csvSequence: input.sequence });
        byTx.set(tx.id, {
          sigs: new Map(),
          partySigs: new Map(),
          built: {
            tx,
            leafSighash,
            userSats: amounts[0],
            lpSats: amounts[1],
            params: {
              ...params,
              raw_tx_hex: r.raw_tx_hex,
              bounty_sats: bountyIn(manifest, tx),
              miner_fee_sats: Number(total - amounts.reduce((a, b) => a + b, 0n)),
            },
          },
        });
      }
      byTx.get(tx.id).sigs.set(`${r.oracle_pubkey_hex}|${r.dispute_script_hex}`, r.signature_hex);
      if (r.party_sig_hex) byTx.get(tx.id).partySigs.set(r.dispute_script_hex, hex.decode(r.party_sig_hex));
    } catch {
      // an unusable record
    }
  }
  return [...byTx.values()].map(({ built, sigs, partySigs }) => ({
    built,
    partySig: (_sighash, leafScript) => partySigs.get(hex.encode(leafScript)) || null,
    request: async (pub, params) => {
      const sig = sigs.get(`${String(pub).toLowerCase()}|${params.dispute_script_hex}`);
      return sig ? { signature_hex: sig } : ask(pub, params);
    },
  }));
}

/**
 * Verified Phase-1 `kind: 8882` Blind Exit locks published by quorum oracles for `outpoint`.
 * Validates Nostr event id & sig, manifest hash, and the requester's BIP-340 exit request sig.
 */
export function parseBlindExitRequests(events, outpoint, oracles, manifest) {
  const keys = new Set((oracles || []).map((o) => String(o.pubkey).toLowerCase()));
  const targetOutpoint = String(outpoint || "").trim().toLowerCase();
  const manifestHashHex = manifest ? hex.encode(computeDisputeManifestHash(manifest)) : null;
  const userPk = manifest ? String(manifest.user_pubkey_hex || "").trim().toLowerCase() : null;
  const lpPk = manifest ? String(manifest.lp_pubkey_hex || "").trim().toLowerCase() : null;
  const out = [];
  for (const ev of events || []) {
    try {
      const evPub = String(ev.pubkey || "").toLowerCase();
      if (ev.kind !== EXIT_REQUEST_RECORD_KIND || !keys.has(evPub) || computeEventId(ev) !== ev.id) continue;
      if (!schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(evPub))) continue;
      const r = JSON.parse(ev.content);
      if (
        r.type !== "p2pfiat-exit-request" ||
        String(r.oracle_pubkey_hex || "").trim().toLowerCase() !== evPub ||
        String(r.vtxo_outpoint || "").trim().toLowerCase() !== targetOutpoint
      ) {
        continue;
      }
      const reqPub = String(r.requester_pubkey_hex || "").trim().toLowerCase();
      if (userPk && lpPk && reqPub !== userPk && reqPub !== lpPk) continue;
      const mHash = String(r.manifest_hash_hex || "").trim().toLowerCase();
      if (manifestHashHex && mHash !== manifestHashHex) continue;
      const slot = Number(r.target_slot_epoch);
      if (!Number.isInteger(slot) || slot <= 0) continue;
      const exitDigest = computeExitRequestHash(mHash, reqPub, slot);
      if (!schnorr.verify(hex.decode(String(r.exit_request_sig_hex || "").trim()), exitDigest, hex.decode(reqPub))) {
        continue;
      }
      out.push({
        ...r,
        vtxo_outpoint: targetOutpoint,
        oracle_pubkey_hex: evPub,
        requester_pubkey_hex: reqPub,
        target_slot_epoch: slot,
        manifest_hash_hex: mHash,
      });
    } catch {
      // ignore malformed or unverified record
    }
  }
  return out;
}

async function fetchRecordsByKind(kind, outpoint, relays, authors, timeoutMs) {
  const found = new Map();
  if (!relays?.length || !authors?.length) return [];
  const normalizedOutpoint = String(outpoint || "").trim().toLowerCase();
  const normalizedAuthors = authors.map((a) => String(a).trim().toLowerCase());
  await Promise.all(
    relays.map(
      (url) =>
        new Promise((resolve) => {
          let ws;
          const done = () => {
            clearTimeout(timer);
            try {
              ws?.close();
            } catch {}
            resolve();
          };
          const timer = setTimeout(done, timeoutMs);
          try {
            ws = new WebSocket(url);
            ws.onopen = () =>
              ws.send(
                JSON.stringify([
                  "REQ",
                  `rec-${kind}`,
                  { kinds: [kind], authors: normalizedAuthors, "#x": [normalizedOutpoint], limit: 100 },
                ])
              );
            ws.onerror = done;
            ws.onclose = done;
            ws.onmessage = (msg) => {
              const m = JSON.parse(msg.data);
              if (m[0] === "EVENT") found.set(m[2].id, m[2]);
              else if (m[0] === "EOSE" || m[0] === "CLOSED") done();
            };
          } catch {
            done();
          }
        })
    )
  );
  return [...found.values()];
}

/** Read the record events of a coin from the relays; unreachable relays are skipped. */
export async function fetchDisputeRecords(outpoint, relays, authors, timeoutMs = 8_000) {
  return fetchRecordsByKind(DISPUTE_RECORD_KIND, outpoint, relays, authors, timeoutMs);
}

/** Read Phase-1 `kind: 8882` Blind Exit lock events of a coin from the relays. */
export async function fetchBlindExitRequests(outpoint, relays, authors, timeoutMs = 4_000) {
  return fetchRecordsByKind(EXIT_REQUEST_RECORD_KIND, outpoint, relays, authors, timeoutMs);
}

/** Coins per question, and records per answer: relays limit both. */
export const COINS_PER_REQ = 20;
const RECORDS_PER_REQ = 500;
/** The longest one relay may take for all questions together, however busily it answers. */
const RELAY_MAX_MS = 20_000;
/** A relay that says this wants fewer questions, not smaller ones. */
const REFUSES_US = /rate.?limit|auth-required|restricted|blocked/i;

/**
 * The records of many coins, over one connection per relay: `Map` of outpoint -> events. A new
 * connection per coin costs far more than the question (a TLS handshake each).
 *
 * A relay that refuses a question about several coins, or may have cut off its answer, is asked
 * again about half of them, down to one coin. As with one coin, unreachable relays are skipped.
 * `timeoutMs` is the longest silence of a relay: one that keeps answering gets through its list.
 */
async function fetchRecordsByCoin(kind, outpoints, relays, authors, timeoutMs, maxMs = RELAY_MAX_MS) {
  const byCoin = new Map(outpoints.map((o) => [String(o).trim().toLowerCase(), new Map()]));
  const coins = [...byCoin.keys()];
  const normalizedAuthors = [...new Set(authors.map((a) => String(a).trim().toLowerCase()))];
  if (!relays?.length || !normalizedAuthors.length || !coins.length) return new Map();
  const groups = [];
  for (let i = 0; i < coins.length; i += COINS_PER_REQ) groups.push(coins.slice(i, i + COINS_PER_REQ));

  const askRelay = (url) =>
    new Promise((resolve) => {
      const todo = [...groups];
      let ws;
      let asked = null; // { id, coins, got }
      let n = 0;
      let silence;
      const done = () => {
        clearTimeout(silence);
        clearTimeout(cap);
        try {
          ws?.close();
        } catch {}
        resolve();
      };
      const cap = setTimeout(done, maxMs);
      const heard = () => {
        clearTimeout(silence);
        silence = setTimeout(done, timeoutMs);
      };
      heard();
      const next = () => {
        const group = todo.shift();
        if (!group) return done();
        heard();
        const limit = group.length === 1 ? 100 : RECORDS_PER_REQ;
        asked = { id: `recs-${kind}-${n++}`, coins: group, got: 0, limit };
        ws.send(JSON.stringify(["REQ", asked.id, { kinds: [kind], authors: normalizedAuthors, "#x": group, limit }]));
      };
      const halve = () => {
        const half = Math.ceil(asked.coins.length / 2);
        if (asked.coins.length > 1) todo.unshift(asked.coins.slice(0, half), asked.coins.slice(half));
      };
      try {
        ws = new WebSocket(url);
        ws.onopen = next;
        ws.onerror = done;
        ws.onclose = done;
        ws.onmessage = (msg) => {
          try {
            const m = JSON.parse(msg.data);
            if (m[0] === "EVENT" && m[1] === asked?.id) {
              asked.got++;
              heard();
              for (const t of m[2].tags || []) {
                if (t[0] === "x") byCoin.get(String(t[1]).toLowerCase())?.set(m[2].id, m[2]);
              }
            } else if (m[0] === "EOSE" && m[1] === asked?.id) {
              ws.send(JSON.stringify(["CLOSE", asked.id]));
              // a relay can have a lower limit than ours: a round number of records is suspect too
              if (asked.got >= asked.limit || (asked.got > 0 && asked.got % 100 === 0)) halve();
              next();
            } else if (m[0] === "CLOSED" && m[1] === asked?.id) {
              if (REFUSES_US.test(String(m[2] || ""))) return done();
              halve();
              next();
            } else if (m[0] === "NOTICE" && asked) {
              // Some relays refuse a question this way only. It does not name the question, so that
              // one may still be open; about one coin it may be just a message.
              if (REFUSES_US.test(String(m[1] || ""))) return done();
              if (asked.coins.length === 1) return;
              ws.send(JSON.stringify(["CLOSE", asked.id]));
              halve();
              next();
            }
          } catch {
            done();
          }
        };
      } catch {
        done();
      }
    });
  await Promise.all(relays.map(askRelay));
  return new Map([...byCoin].map(([coin, events]) => [coin, [...events.values()]]));
}

/** Phase-1 `kind: 8882` Blind Exit lock events of many coins: `Map` of outpoint -> events. */
export async function fetchBlindExitRequestsByCoin(outpoints, relays, authors, timeoutMs = 6_000) {
  return fetchRecordsByCoin(EXIT_REQUEST_RECORD_KIND, outpoints, relays, authors, timeoutMs);
}

/**
 * Parse and verify `kind: 8881` offchain Ark dispute records containing a server-signed
 * `final_ark_tx_b64` so the counterparty or watchtower can broadcast `finalArkTx` on L1 if the
 * initiator broadcasts `ck` and withholds `arkTx`.
 */
export function parseOffchainDisputeArkTxs(
  events,
  outpoint,
  oracles,
  manifest,
  { serverXOnly = null, deprecatedServerPubkeys = [] } = {}
) {
  const keys = new Set((oracles || []).map((o) => String(o.pubkey).toLowerCase()));
  const targetOutpoint = String(outpoint || "").trim().toLowerCase();
  const userArkHex = String(manifest?.user_ark_script_hex || "").trim().toLowerCase();
  const lpArkHex = String(manifest?.lp_ark_script_hex || "").trim().toLowerCase();
  const committedLeaves = Array.isArray(manifest?.dispute_leaf_hashes_hex)
    ? new Set(manifest.dispute_leaf_hashes_hex.map((h) => String(h).trim().toLowerCase()))
    : null;
  const rawServerKeys = [
    serverXOnly || manifest?.ark_server_pubkey_hex,
    ...(deprecatedServerPubkeys || []),
  ].filter(Boolean);
  const serverKeys = rawServerKeys.map((k) =>
    toXOnly(typeof k === "string" ? hex.decode(k.trim()) : k, "server key")
  );
  if (!userArkHex || !lpArkHex || serverKeys.length === 0) return [];

  const out = [];
  for (const ev of events || []) {
    try {
      const evPub = String(ev.pubkey || "").toLowerCase();
      if (ev.kind !== DISPUTE_RECORD_KIND || !keys.has(evPub) || computeEventId(ev) !== ev.id) continue;
      if (!schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(evPub))) continue;
      const r = JSON.parse(ev.content);
      if (
        r.type !== "p2pfiat-dispute-signature" ||
        String(r.oracle_pubkey_hex || "").trim().toLowerCase() !== evPub ||
        String(r.vtxo_outpoint || "").trim().toLowerCase() !== targetOutpoint ||
        String(r.dispute_mode || "").trim().toLowerCase() !== "ark" ||
        typeof r.final_ark_tx_b64 !== "string" ||
        !r.final_ark_tx_b64.trim()
      ) {
        continue;
      }
      const finalArkTx = Transaction.fromPSBT(base64.decode(r.final_ark_tx_b64.trim()), {
        allowUnknown: true,
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
      });
      if (finalArkTx.inputsLength !== 1 || finalArkTx.outputsLength < 2) continue;
      if (
        hex.encode(finalArkTx.getOutput(0).script) !== userArkHex ||
        hex.encode(finalArkTx.getOutput(1).script) !== lpArkHex
      ) {
        continue;
      }
      const inp0 = finalArkTx.getInput(0);
      if (BigInt(inp0?.witnessUtxo?.amount ?? -1n) !== BigInt(manifest.total_collateral_sats)) continue;
      const leafWithVer = inp0?.tapLeafScript?.[0]?.[1];
      if (!leafWithVer || leafWithVer.length < 2) continue;
      const leafScript = leafWithVer.subarray(0, -1);
      const leafHashHex = hex.encode(tapLeafHashOf(leafScript));
      if (committedLeaves && !committedLeaves.has(leafHashHex)) continue;
      if (!hasValidSignatureFrom(finalArkTx, hex.decode(evPub))) continue;
      if (!serverKeys.some((k) => hasValidSignatureFrom(finalArkTx, k))) continue;

      out.push({
        arkTxid: finalArkTx.id,
        finalArkTxB64: r.final_ark_tx_b64.trim(),
        oraclePubkeyHex: evPub,
        disputeScriptHex: r.dispute_script_hex || hex.encode(leafScript),
        disputeTimestamp: Number(r.dispute_timestamp || 0),
        userSats: finalArkTx.getOutput(0).amount,
        lpSats: finalArkTx.getOutput(1).amount,
      });
    } catch {
      // ignore malformed or unverified record
    }
  }
  return out;
}
