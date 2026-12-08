// Where bug reports go: the npub of the maintainer's bug-report inbox (the LP shows it in the LP
// console). Empty means reports are only kept in the local log, never sent. A build can override
// it with VITE_BUG_REPORT_NPUB.
import { bech32, hex } from "@scure/base";

export const BUG_REPORT_NPUB = "npub17ut8rydzqgyswhracwre5gx9sc90gcs22hncl6hztuzj67vflt5qw2f2vl";

/** x-only pubkey hex for an npub, or "" when it is missing or invalid. */
export function npubToHex(npub) {
  try {
    const { prefix, words } = bech32.decode(String(npub || "").trim().toLowerCase(), 1000);
    if (prefix !== "npub") return "";
    const bytes = new Uint8Array(bech32.fromWords(words));
    return bytes.length === 32 ? hex.encode(bytes) : "";
  } catch {
    return "";
  }
}

export function bugReportRecipientHex() {
  const fromBuild = typeof import.meta !== "undefined" ? import.meta.env?.VITE_BUG_REPORT_NPUB : "";
  return npubToHex(fromBuild || BUG_REPORT_NPUB);
}
