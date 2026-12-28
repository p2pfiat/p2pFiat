//! Crash-safe JSON storage for registered watchtower exit packages and
//! per-contract fee / bounty accounting.
//!
//! Every save rewrites the whole file, so finished contracts move to an append-only archive
//! next to it (`watchtower.archive.jsonl` for `watchtower.json`) and only what is still watched is
//! written each time.

use crate::bounty::BountySpec;
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExitPayout {
    /// Outcome label or binary prefix (e.g. `"BTCUSD-settles-up"` or `"010110"`).
    pub outcome: String,
    /// Unsigned v2 exit transaction hex spending the contract VTXO outpoint.
    pub tx_hex: String,
    /// User's 64/65-byte adaptor signature hex (or completed signature if `precompleted` is true).
    pub user_adaptor_sig: String,
    /// LP's 64/65-byte adaptor signature hex (or completed signature if `precompleted` is true).
    pub lp_adaptor_sig: String,
    #[serde(default)]
    pub precompleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExitRefund {
    /// Unsigned v2 refund transaction hex with `nLockTime == refund_height`.
    pub tx_hex: String,
    /// The refund's nLockTime: a block height, or a unix time from 500,000,000 on.
    pub refund_height: u32,
    /// Full 64-byte Schnorr signature hex from the user.
    pub user_sig: String,
    /// Full 64-byte Schnorr signature hex from the LP.
    pub lp_sig: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DisputeOracleEntry {
    #[serde(default)]
    pub name: Option<String>,
    /// Oracle x-only secp256k1 / Nostr pubkey (64 hex chars).
    pub pubkey: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DisputeQuorum {
    pub threshold: usize,
    pub oracles: Vec<DisputeOracleEntry>,
}

/// 2-party BIP-340 signed Contract Manifest binding immutable contract terms and payout scripts
/// for autonomous Leaf 2 (`k-of-n` Nostracle) On-Demand Mid-Term Disputes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DisputeManifest {
    pub contract_id: String,
    pub vtxo_outpoint: String,
    pub currency: String,
    #[serde(default = "default_dispute_side")]
    pub side: String,
    pub total_collateral_sats: u64,
    pub notional_fiat: f64,
    pub opened_at: u64,
    pub funding_rate_bps_per_day: f64,
    pub user_pubkey_hex: String,
    pub lp_pubkey_hex: String,
    pub vtxo_pk_script_hex: String,
    /// The primary dispute leaf. In a v1 manifest this is the only committed leaf.
    pub dispute_script_hex: String,
    pub user_payout_script_hex: String,
    pub lp_payout_script_hex: String,
    pub user_manifest_sig_hex: String,
    pub lp_manifest_sig_hex: String,
    /// `1` (commits to `dispute_script_hex`), `2` (commits to `dispute_leaf_hashes_hex`), `3`
    /// (v2 plus `ends_at`), `4` (v3, with a party's key in every dispute leaf), or `5` (v4 plus Ark
    /// offchain dispute leaves & scripts).
    #[serde(default = "default_manifest_version")]
    pub manifest_version: u8,
    /// v2..=v5: BIP-341 leaf hashes of every committed k-of-n subset dispute leaf.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dispute_leaf_hashes_hex: Vec<String>,
    /// v3..=v5: unix time at which the term ends. Funding stops there, and the oracles sign for a
    /// watchtower only from then on.
    #[serde(default)]
    pub ends_at: u64,
    /// v5: User DefaultVtxo scriptPubKey hex for offchain Ark dispute payouts.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub user_ark_script_hex: String,
    /// v5: LP DefaultVtxo scriptPubKey hex for offchain Ark dispute payouts.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub lp_ark_script_hex: String,
    /// v5: Arkade server x-only pubkey hex included in v5/v6 offchain dispute leaves.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ark_server_pubkey_hex: String,
    /// v6 Blind Oracles: attestation slot interval in seconds (default 600).
    #[serde(default)]
    pub slot_interval_secs: u64,
    /// v6 Blind Oracles: quorum threshold k.
    #[serde(default)]
    pub oracle_quorum_threshold: u8,
    /// v6 Blind Oracles: sorted lowercase oracle x-only pubkeys in the contract's quorum.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub oracle_pubkeys_hex: Vec<String>,
    /// v6 Blind Oracles: optional early forced-exit fee (0..=100 bps of notional) before `ends_at`.
    #[serde(default)]
    pub early_exit_fee_bps: u16,
    /// v7 Measure #3: maker-set opening fee (0..=200 bps of notional), vests over the term.
    #[serde(default)]
    pub opening_fee_bps: u16,
    /// v7 Measure #3: which role paid the opening fee (`"user"` or `"lp"`).
    #[serde(default = "default_fee_payer_role")]
    pub fee_payer_role: String,
    /// v7 Measure #8: symmetric per-party exit reserve locked inside `total_collateral_sats`.
    #[serde(default)]
    pub exit_reserve_sats: u64,
    /// v7 Measure #2: fixed fee per signing oracle included inside the settlement payout tx.
    #[serde(default)]
    pub oracle_fee_sats: u64,
    /// v7 Measure #2: committed L1 & Ark payout scripts per oracle pubkey.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub oracle_payout_scripts: Vec<OraclePayoutScript>,
    /// v7 Measure #3/#8: equity threshold (bps of base pool) below which counterparty exit is exempt (E7).
    #[serde(default = "default_wipeout_threshold_bps")]
    pub wipeout_threshold_bps: u16,
    /// v8: what a party's dispute pays the watchtower that put the coin onchain (0: nothing).
    #[serde(default)]
    pub watchtower_bounty_sats: u64,
    /// v8: the output script of that bounty.
    #[serde(default)]
    pub watchtower_bounty_script_hex: String,
    /// v8: the wallet the watchtower must have paid the fee from.
    #[serde(default)]
    pub watchtower_fee_script_hex: String,
    /// v8: from when (unix seconds) the coin may go onchain for that bounty.
    #[serde(default)]
    pub watchtower_start_at: u64,
    /// v9: how long the long side's onchain leaves wait (seconds): the rest of the term when the coin
    /// was made. Offchain they open at `ends_at`.
    #[serde(default)]
    pub long_exit_delay_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OraclePayoutScript {
    pub pubkey_hex: String,
    pub l1_script_hex: String,
    pub ark_script_hex: String,
}

fn default_manifest_version() -> u8 {
    1
}

fn default_fee_payer_role() -> String {
    "user".to_string()
}

fn default_wipeout_threshold_bps() -> u16 {
    1_000
}

/// One k-of-n subset dispute leaf and its control block in the contract taptree.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DisputeLeafSpec {
    pub script_hex: String,
    pub control_block_hex: String,
}

fn default_dispute_side() -> String {
    "short".to_string()
}

/// Leaf 2 BIP-342 `k-of-n` Nostracle On-Demand Dispute specification attached to a WatchtowerPackage.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DisputePackageSpec {
    pub script_hex: String,
    pub control_block_hex: String,
    pub csv_sequence: u32,
    pub oracle_quorum: DisputeQuorum,
    #[serde(default)]
    pub manifest: Option<DisputeManifest>,
    /// Every committed dispute leaf (manifest v2). Empty for older packages: then only
    /// `script_hex` / `control_block_hex` is usable.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub leaves: Vec<DisputeLeafSpec>,
}

/// Everything a keyless watchtower receives at contract opening.
/// Contains ZERO user or LP private keys.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WatchtowerPackage {
    pub id: String,
    pub vtxo_outpoint: String,
    pub vtxo_amount_sats: u64,
    pub vtxo_pk_script: String,
    pub ark_indexer_url: Option<String>,
    pub unroll_txs: Vec<String>,
    pub exit_script: String,
    pub exit_control_block: String,
    pub user_pubkey: String,
    pub lp_pubkey: String,
    /// Relative block CSV delay on the contract exit leaf (ignored when `exit_csv_seconds` is set).
    pub exit_csv: u16,
    /// Optional BIP-68 time-based CSV delay in seconds (e.g. `2048` on Arkade Mutinynet,
    /// which enforces time-based CSV on custom exit closures).
    #[serde(default)]
    pub exit_csv_seconds: Option<u32>,
    pub bounty: BountySpec,
    /// External DLC oracle pubkey (hex x-only or npub) whose kind-88/89 events
    /// settle this contract. Keeps the oracle completely separate from the watchtower.
    #[serde(default)]
    pub oracle_pubkey: Option<String>,
    /// DLC oracle event id (e.g. `btcusd-1798000000`).
    pub oracle_event_id: Option<String>,
    #[serde(default)]
    pub payouts: Vec<ExitPayout>,
    pub refund: Option<ExitRefund>,
    /// Optional Leaf 2 BIP-342 `k-of-n` Nostracle On-Demand Mid-Term Dispute package.
    #[serde(default)]
    pub dispute: Option<DisputePackageSpec>,
    #[serde(default)]
    pub trigger_height: u32,
    /// When the coin's batch expires (unix seconds): after that the operator can sweep the coin.
    /// Apps before 2026-12 do not send it; the watchtower then asks the indexer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_expires_at: Option<u64>,
}

/// The parties' time after the term to settle or roll offchain before the watchtower steps in.
const AFTER_TERM_SECS: u64 = 2 * 3_600;
/// With less than this left, the watchtower no longer waits for the end of the term.
const LATEST_START_SECS: u64 = 22 * 3_600;

fn exit_start(expires: u64, ends_at: u64, registered_at: u64, lead_secs: u64) -> u64 {
    let start = expires.saturating_sub(lead_secs).max(ends_at.saturating_add(AFTER_TERM_SECS));
    let latest = expires.saturating_sub(lead_secs.min(LATEST_START_SECS));
    let half = registered_at.saturating_add(expires.saturating_sub(registered_at) / 2);
    start.min(latest).max(half)
}

impl WatchtowerPackage {
    /// v8: the time both parties signed, from which putting the coin onchain is paid. Earlier it is
    /// not, whatever the reason.
    pub fn agreed_start(&self) -> Option<u64> {
        let m = self.dispute.as_ref()?.manifest.as_ref()?;
        (m.manifest_version >= 8 && m.watchtower_bounty_sats > 0).then_some(m.watchtower_start_at)
    }

    /// When to put the coin onchain although the operator answers: `lead_secs` before its batch
    /// expires. A contract may end as late as a day before its coin expires, so the watchtower
    /// waits for the end of the term while at least `LATEST_START_SECS` are left. A coin that was
    /// already old when the contract was registered keeps half of the time it had left.
    pub fn expiry_exit_at(&self, registered_at: u64, lead_secs: u64) -> Option<u64> {
        let expires = self.batch_expires_at?;
        let manifest = self.dispute.as_ref().and_then(|d| d.manifest.as_ref());
        let ends_at = manifest.map_or(0, |m| m.ends_at); // 0 before v3
        Some(exit_start(expires, ends_at, registered_at, lead_secs))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum WatchState {
    Watching,
    Unrolling {
        hops_done: usize,
        #[serde(default)]
        last_cpfp_txid: Option<String>,
    },
    VtxoConfirmed { vtxo_txid: String },
    ExitBroadcast {
        exit_txid: String,
        bounty_vout: u32,
        is_refund: bool,
    },
    BountySwept {
        exit_txid: String,
        sweep_txid: String,
        net_profit_sats: i64,
    },
    SettledOffchain,
    SpentOnchain,
    SkippedUnprofitable { estimated_cost_sats: u64, bounty_sats: u64 },
}

impl WatchState {
    /// Nothing is left to do for the contract, whatever happens.
    pub fn is_final(&self) -> bool {
        matches!(self, Self::BountySwept { .. } | Self::SettledOffchain | Self::SpentOnchain)
    }
}

/// What stays in the live file of a contract that moved to the archive: enough to know the coin
/// when its package is sent again (apps do, and relays hand out old messages), and to count it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchivedContract {
    pub vtxo_outpoint: String,
    #[serde(flatten)]
    pub state: WatchState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchedContract {
    pub package: WatchtowerPackage,
    pub state: WatchState,
    pub registered_at: u64,
    pub updated_at: u64,
    pub cpfp_fees_spent: u64,
    pub cpfp_txs_sent: u32,
    pub sweep_fee_spent: u64,
    pub bounty_earned: u64,
    #[serde(default)]
    pub last_error: Option<String>,
    /// The first dispute attempt's inputs. A Nostracle that signed a dispute tx refuses every
    /// other tx for that coin, so retries must rebuild exactly the same tx from these values.
    #[serde(default)]
    pub pending_dispute: Option<PendingDispute>,
    /// The operator does not answer.
    #[serde(default)]
    pub operator_outage: Option<OperatorOutage>,
    /// Since when too few of the contract's oracles work, while its coin is onchain.
    #[serde(default)]
    pub oracles_gone_since: Option<u64>,
    /// When the user signed that this coin was spent offchain (`ReleaseCoin`).
    #[serde(default)]
    pub released_at: Option<u64>,
    /// The contract's oracles that published a finished offchain exit of this coin (kind 8881).
    #[serde(default)]
    pub exit_records: Vec<String>,
    /// Since when the operator says the coin is spent while nothing proves it. The coin is then
    /// watched as if it were unspent.
    #[serde(default)]
    pub spent_unproven_since: Option<u64>,
    /// An unroll hop waits until then: Bitcoin rejected it because an input's tx is not onchain
    /// yet, or because only an unconfirmed or shallow tx spends that input.
    #[serde(default)]
    pub unroll_retry_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct OperatorOutage {
    pub since: u64,
    pub last_seen: u64,
}

impl OperatorOutage {
    /// The outage including another failed check at `now`. A long gap between two checks means the
    /// watchtower itself was off, so the count starts again.
    pub fn extend(prev: Option<Self>, now: u64, max_gap: u64) -> Self {
        match prev {
            Some(o) if now.saturating_sub(o.last_seen) <= max_gap => Self { last_seen: now, ..o },
            _ => Self { since: now, last_seen: now },
        }
    }
}

/// Inputs that fix the dispute tx (with the package's manifest and bounty).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PendingDispute {
    pub dispute_timestamp: u64,
    pub live_spot: f64,
}

impl WatchedContract {
    pub fn net_profit_sats(&self) -> i64 {
        self.bounty_earned as i64 - self.cpfp_fees_spent as i64 - self.sweep_fee_spent as i64
    }

    /// The contract both parties signed, and when it was opened. A roll keeps the id, on a newer
    /// coin with the same or a later opening.
    fn signed_contract(&self) -> Option<(&str, u64)> {
        let m = self.package.dispute.as_ref()?.manifest.as_ref()?;
        Some((m.contract_id.as_str(), m.opened_at))
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoreState {
    contracts: BTreeMap<String, WatchedContract>,
    /// Contracts moved to the archive file, by package id.
    #[serde(default)]
    archived: BTreeMap<String, ArchivedContract>,
    #[serde(default)]
    total_cpfp_fees_spent: u64,
    #[serde(default)]
    total_sweep_fees_spent: u64,
    #[serde(default)]
    total_bounties_earned: u64,
    /// One-time Mutinynet/testnet faucet claims keyed by requester Nostr pubkey hex -> txid.
    #[serde(default)]
    faucet_claims: BTreeMap<String, String>,
}

pub struct WatchtowerStorage {
    path: PathBuf,
    state: Mutex<StoreState>,
}

impl WatchtowerStorage {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let state = if path.exists() {
            let bytes = std::fs::read(&path).with_context(|| format!("read {path:?}"))?;
            serde_json::from_slice(&bytes).with_context(|| format!("parse {path:?}"))?
        } else {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            StoreState::default()
        };
        Ok(Self { path, state: Mutex::new(state) })
    }

    fn persist(&self, state: &StoreState) -> Result<()> {
        let tmp = self.path.with_extension("json.tmp");
        let bytes = serde_json::to_vec(state)?;
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    /// Store a package; false when this position's coin is known already. A roll or a renewal gives
    /// a position a new coin under the same id: that is another contract to watch. It is kept next
    /// to the old one, as `<id>@<start of the txid>`, so no package ever replaces another.
    pub fn insert(&self, mut package: WatchtowerPackage, now: u64) -> Result<bool> {
        let mut st = self.state.lock().unwrap();
        let same_coin = |id: &str| {
            let live = st.contracts.get(id).map(|c| &c.package.vtxo_outpoint);
            live.or_else(|| st.archived.get(id).map(|a| &a.vtxo_outpoint)).map(|coin| *coin == package.vtxo_outpoint)
        };
        match same_coin(&package.id) {
            None => {}
            Some(true) => return Ok(false),
            Some(false) => {
                let id = format!("{}@{}", package.id, package.vtxo_outpoint.chars().take(16).collect::<String>());
                if same_coin(&id).is_some() {
                    return Ok(false);
                }
                package.id = id;
            }
        }
        let id = package.id.clone();
        st.contracts.insert(
            id,
            WatchedContract {
                package,
                state: WatchState::Watching,
                registered_at: now,
                updated_at: now,
                cpfp_fees_spent: 0,
                cpfp_txs_sent: 0,
                sweep_fee_spent: 0,
                bounty_earned: 0,
                last_error: None,
                pending_dispute: None,
                operator_outage: None,
                oracles_gone_since: None,
                released_at: None,
                exit_records: Vec::new(),
                spent_unproven_since: None,
                unroll_retry_at: None,
            },
        );
        self.persist(&st)?;
        Ok(true)
    }

    pub fn get(&self, id: &str) -> Option<WatchedContract> {
        self.state.lock().unwrap().contracts.get(id).cloned()
    }

    pub fn list(&self) -> Vec<WatchedContract> {
        self.state.lock().unwrap().contracts.values().cloned().collect()
    }

    pub fn update(&self, id: &str, f: impl FnOnce(&mut WatchedContract)) -> Result<WatchedContract> {
        let mut st = self.state.lock().unwrap();
        let (d_cpfp, d_sweep, d_bounty, out) = {
            let c = st
                .contracts
                .get_mut(id)
                .ok_or_else(|| anyhow!("unknown watched contract {id}"))?;
            let old_cpfp = c.cpfp_fees_spent;
            let old_sweep = c.sweep_fee_spent;
            let old_bounty = c.bounty_earned;
            f(c);
            (
                c.cpfp_fees_spent.saturating_sub(old_cpfp),
                c.sweep_fee_spent.saturating_sub(old_sweep),
                c.bounty_earned.saturating_sub(old_bounty),
                c.clone(),
            )
        };
        st.total_cpfp_fees_spent += d_cpfp;
        st.total_sweep_fees_spent += d_sweep;
        st.total_bounties_earned += d_bounty;
        self.persist(&st)?;
        Ok(out)
    }

    /// Change a contract in memory only: the next save of anything takes it along. For values that
    /// change at every look and may be lost in a crash, because the next look finds them again.
    pub fn update_unsaved(&self, id: &str, f: impl FnOnce(&mut WatchedContract)) {
        if let Some(c) = self.state.lock().unwrap().contracts.get_mut(id) {
            f(c);
        }
    }

    pub fn archive_path(&self) -> PathBuf {
        self.path.with_extension("archive.jsonl")
    }

    /// Move contracts that are finished since `cutoff` or longer to the archive file. Returns how
    /// many moved. A finished coin stays while an older coin of the same contract is watched: it may
    /// be the proof that the older one was rolled (`WatchtowerService::spend_proof`).
    pub fn archive_final_before(&self, cutoff: u64) -> Result<usize> {
        let mut st = self.state.lock().unwrap();
        let mut watched_since: BTreeMap<&str, u64> = BTreeMap::new();
        for (id, opened_at) in st.contracts.values().filter(|c| !c.state.is_final()).filter_map(|c| c.signed_contract()) {
            let first = watched_since.entry(id).or_insert(opened_at);
            *first = opened_at.min(*first);
        }
        let may_prove_a_roll = |c: &WatchedContract| {
            c.signed_contract().is_some_and(|(id, at)| watched_since.get(id).is_some_and(|first| at >= *first))
        };
        let done: Vec<String> = st
            .contracts
            .iter()
            .filter(|(_, c)| c.state.is_final() && c.updated_at < cutoff)
            .filter(|(_, c)| !may_prove_a_roll(c))
            .map(|(id, _)| id.clone())
            .collect();
        if done.is_empty() {
            return Ok(0);
        }
        // The archive is safe on disk before anything leaves the live file: a crash in between
        // only means that the same lines are written once more.
        let mut lines = Vec::new();
        for id in &done {
            serde_json::to_writer(&mut lines, &st.contracts[id])?;
            lines.push(b'\n');
        }
        let path = self.archive_path();
        append_lines(&path, &lines).with_context(|| format!("append to {path:?}"))?;

        let mut moved = Vec::new();
        for id in &done {
            let c = st.contracts.remove(id).expect("listed above");
            let kept = ArchivedContract { vtxo_outpoint: c.package.vtxo_outpoint.clone(), state: c.state.clone() };
            st.archived.insert(id.clone(), kept);
            moved.push((id.clone(), c));
        }
        if let Err(e) = self.persist(&st) {
            for (id, c) in moved {
                st.archived.remove(&id);
                st.contracts.insert(id, c);
            }
            return Err(e);
        }
        Ok(done.len())
    }

    /// The final states of the archived contracts.
    pub fn archived_states(&self) -> Vec<WatchState> {
        self.state.lock().unwrap().archived.values().map(|a| a.state.clone()).collect()
    }

    pub fn totals(&self) -> (u64, u64, u64) {
        let st = self.state.lock().unwrap();
        (st.total_cpfp_fees_spent, st.total_sweep_fees_spent, st.total_bounties_earned)
    }

    pub fn get_faucet_claim(&self, sender_hex: &str) -> Option<String> {
        let key = sender_hex.trim().to_lowercase();
        self.state.lock().unwrap().faucet_claims.get(&key).cloned()
    }

    pub fn record_faucet_claim(&self, sender_hex: &str, txid: &str) -> Result<()> {
        let key = sender_hex.trim().to_lowercase();
        let mut st = self.state.lock().unwrap();
        st.faucet_claims.insert(key, txid.to_string());
        self.persist(&st)?;
        Ok(())
    }
}

/// Append whole lines and wait until they are on disk. A line that a crash cut off is closed
/// first, so it cannot spoil the next one.
fn append_lines(path: &Path, lines: &[u8]) -> std::io::Result<()> {
    let mut f = std::fs::OpenOptions::new().create(true).read(true).append(true).open(path)?;
    if f.metadata()?.len() > 0 {
        let mut last = [0u8];
        f.seek(SeekFrom::End(-1))?;
        f.read_exact(&mut last)?;
        if last != *b"\n" {
            f.write_all(b"\n")?;
        }
    }
    f.write_all(lines)?;
    f.sync_all()
}

#[cfg(test)]
mod tests {
    use super::{append_lines, exit_start};

    #[test]
    fn a_cut_off_archive_line_does_not_spoil_the_next_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.jsonl");
        append_lines(&path, b"one\n").unwrap();
        append_lines(&path, b"two\ncut").unwrap();
        append_lines(&path, b"three\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "one\ntwo\ncut\nthree\n");
    }

    #[test]
    fn the_exit_starts_before_the_expiry_and_after_the_term() {
        const H: u64 = 3_600;
        let (t0, lead) = (1_000_000, 36 * H);
        let expires = t0 + 168 * H;
        let before = |ends_at: u64| (expires - exit_start(expires, ends_at, t0, lead)) / H;
        assert_eq!(before(0), 36, "no term known");
        assert_eq!(before(t0 + 24 * H), 36, "the term ended long ago");
        assert_eq!(before(expires - 30 * H), 28, "two hours after the term");
        assert_eq!(before(expires - 20 * H), 22, "the term ends too late to wait for it");
        assert_eq!(before(u64::MAX), 22);
        // a coin with 20 h left at registration is not put onchain at once
        assert_eq!(exit_start(t0 + 20 * H, t0 + 12 * H, t0, lead), t0 + 10 * H);
        // a shorter lead is respected; an expiry in the past starts at once
        assert_eq!(exit_start(expires, u64::MAX, t0, H), expires - H);
        assert_eq!(exit_start(t0 - H, 0, t0, lead), t0);
    }
}
