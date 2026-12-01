// The oracles publish every dispute signature they give (nostracle, Nostr kind 8881). When somebody
// else asked them first and does not broadcast the payout, the LP finishes that same transaction
// with the published signatures: no oracle signs another one for the coin.
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { computeEventId } from "./offerbook.mjs";
import { buildDisputeTx } from "../web/src/dispute-exit.js";

export const DISPUTE_RECORD_KIND = 8881;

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
              bounty_sats: Number(amounts[2] || 0n),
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

/** Read the record events of a coin from the relays; unreachable relays are skipped. */
export async function fetchDisputeRecords(outpoint, relays, authors, timeoutMs = 8_000) {
  const found = new Map();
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
            ws.onopen = () => ws.send(JSON.stringify(["REQ", "rec", { kinds: [DISPUTE_RECORD_KIND], authors, "#x": [outpoint], limit: 100 }]));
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
