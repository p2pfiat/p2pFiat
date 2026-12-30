// The Bitcoin server for the app and the LP, that also takes the packages of an exit with a small remainder.
//
// Arkade turns a payment or change below its minimum (330 sats) into an output that nobody can
// spend. Putting a coin on Bitcoin sends every transaction before it, so also such a one, and
// Bitcoin Core refuses it by default: "Unspendable output exceeds maximum configured by user
// (maxburnamount)". That limit is there against mistakes in a new transaction; these were signed
// long ago, and without them the coin behind them is lost when it expires.
import { EsploraProvider } from "@arkade-os/sdk";

/** All bitcoin there is: no limit. The watchtower asks the same (watchtower/src/client.rs). */
export const PACKAGE_QUERY = "?maxburnamount=21000000";

/** As long as the watchtower waits. After it the step is looked at again, so nothing is sent twice. */
const PACKAGE_TIMEOUT_MS = 15_000;

export class ExitEsploraProvider extends EsploraProvider {
  /** As in the SDK, but for the query. Throws with the reasons when the network refuses the package. */
  async broadcastPackage(parent, child) {
    const res = await fetch(`${this.baseUrl}/txs/package${PACKAGE_QUERY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([parent, child]),
      signal: AbortSignal.timeout(PACKAGE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Failed to broadcast package: ${await res.text().catch(() => "")} (${res.status})`);
    const result = await res.json();
    const msg = result?.package_msg;
    if (typeof msg !== "string" || msg === "success") return result;
    const reasons = Object.values(result["tx-results"] || {}).filter((r) => r?.error !== undefined).map((r) => `${r.txid || "unknown tx"}: ${r.error}`);
    throw new Error(`Package rejected (${msg})${reasons.length ? ` — ${reasons.join("; ")}` : ""}`);
  }
}
