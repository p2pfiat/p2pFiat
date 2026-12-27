//! Core keyless watchtower state machine (p2pFiat Experiment 13).

use crate::adaptor::{attestation_outcome_string, finalize_exit_tx, sum_attestation_scalars, AdaptorSig};
use crate::bounty::{parse_xonly, BountyScript, WatchtowerRole};
use crate::client::{parse_outpoint, ArkIndexerClient, ArkVtxoState, ChainClient, TxStatus};
use crate::config::Config;
use crate::dispute::{check_v8_binding, verify_dispute_manifest};
use crate::storage::{OperatorOutage, WatchState, WatchedContract, WatchtowerPackage, WatchtowerStorage};
use crate::wallet::WatchtowerWallet;
use anyhow::{anyhow, ensure, Context, Result};
use kormir::bitcoin::consensus::encode::{deserialize, serialize_hex};
use kormir::bitcoin::taproot::ControlBlock;
use kormir::bitcoin::{OutPoint, ScriptBuf, Transaction, Txid};
use kormir::OracleAttestation;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const CPFP_CHILD_VBYTES: f64 = 165.0;
/// A backup watchtower steps in this long after the primary would have.
pub const BACKUP_DELAY_SECS: u64 = 6 * 3_600;
const REFUND_PARENT_VBYTES: f64 = 250.0;
const SWEEP_TX_VBYTES: f64 = 140.0;
/// An nLockTime below this is a block height, from here on a unix time.
const LOCKTIME_THRESHOLD: u32 = 500_000_000;
/// How deep a tx that spends an input of an unroll hop must be before the coin counts as lost.
/// A shallower one could still be undone by a reorg.
pub const UNROLL_SPENT_CONFIRMATIONS: u32 = 6;
/// How long an unroll hop waits after Bitcoin rejected it for an input that is not onchain yet.
pub const UNROLL_RETRY_SECS: u64 = 600;
/// How long the last fee rate counts when the chain server gives none.
const FEE_RATE_KEPT: Duration = Duration::from_secs(3_600);
/// Most transactions remembered as settled onchain; at the limit the list starts over.
const MAX_SETTLED_TXS: usize = 10_000;

/// What the chain says about the inputs of an unroll hop that Bitcoin rejected.
enum UnrollInputs {
    /// A confirmed tx other than the hop spends one: the coin cannot come onchain any more.
    Spent(String),
    /// An input's tx is not onchain yet, or only an unconfirmed or shallow tx spends the input.
    NotYet(String),
    /// Every input is onchain and unspent: the rejection has another cause.
    Available,
}

/// Nostracles sign a price every hour, so one that did not for this long does not work.
pub const ORACLE_SEEN_SECS: u64 = 3 * 3_600;
/// The refund goes only after too few oracles worked for this long.
pub const ORACLES_GONE_SECS: u64 = 24 * 3_600;
/// A finished contract stays in the live file for this long, then moves to the archive.
pub const ARCHIVE_AFTER_SECS: u64 = 24 * 3_600;

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

/// Messages sent to a watchtower over NIP-17 private messages.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WatchtowerRequest {
    RegisterPackage { package: Box<WatchtowerPackage> },
    /// Multi-part chunked delivery for packages whose unroll chain exceeds NIP-44's ~45 KB
    /// single-message ceiling (e.g. deep preconfirmed Arkade VTXO chains).
    RegisterPackageChunk {
        package_id: String,
        chunk_index: usize,
        total_chunks: usize,
        data: String,
    },
    /// One-time Mutinynet/testnet onboarding faucet (20,000 sats to the user's Arkade boarding or L1 address).
    /// Strictly rejected on Bitcoin mainnet.
    RequestFaucet {
        address: String,
    },
    /// The user says that this coin was spent offchain, for example by a cooperative close. Signed
    /// by the user's contract key over [`release_digest`].
    ReleaseCoin {
        vtxo_outpoint: String,
        released_at: u64,
        sig: String,
    },
}

/// What the user signs to release the watch on a coin that was spent offchain:
/// `sha256("p2pfiat/watchtower-release/v1:" || outpoint || ":" || released_at)`.
pub fn release_digest(vtxo_outpoint: &str, released_at: u64) -> [u8; 32] {
    use kormir::bitcoin::hashes::{sha256, Hash};
    let msg = format!(
        "p2pfiat/watchtower-release/v1:{}:{released_at}",
        vtxo_outpoint.trim().to_lowercase()
    );
    sha256::Hash::hash(msg.as_bytes()).to_byte_array()
}

/// Replies sent by a watchtower over NIP-17 private messages.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WatchtowerReply {
    /// Also sent when the coin was registered before. `vtxo_outpoint` is the coin it is about: a
    /// position gets a new one at every roll.
    Registered {
        package_id: String,
        role: String,
        bounty_sats: u64,
        #[serde(default)]
        vtxo_outpoint: String,
    },
    FaucetSent { txid: String, amount_sats: u64, address: String },
    Rejected {
        package_id: String,
        reason: String,
        #[serde(default)]
        vtxo_outpoint: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct WatchtowerStatus {
    pub pubkey: String,
    pub address: String,
    pub packages_total: usize,
    pub watching: usize,
    pub unrolling: usize,
    pub waiting_exit: usize,
    pub waiting_sweep: usize,
    pub swept: usize,
    pub settled_offchain: usize,
    pub skipped_unprofitable: usize,
    pub total_cpfp_fees_spent: u64,
    pub total_sweep_fees_spent: u64,
    pub total_bounties_earned: u64,
    pub total_net_profit_sats: i64,
}

pub struct WatchtowerService {
    pub cfg: Config,
    pub wallet: WatchtowerWallet,
    pub storage: WatchtowerStorage,
    chain: Arc<dyn ChainClient>,
    indexer: Arc<dyn ArkIndexerClient>,
    /// Messages that got their answer: relays hand them out again at every look.
    pub answered: Mutex<HashSet<String>>,
    /// When each oracle last signed a price, as seen on the relays.
    oracle_seen: Mutex<HashMap<String, u64>>,
    /// Transactions with enough confirmations to stay onchain: their status is not asked again.
    settled_txs: Mutex<HashSet<Txid>>,
    /// Answers that are the same for every contract, asked once per round. `None` between rounds:
    /// whoever asks then gets a fresh answer.
    round: Mutex<Option<RoundCache>>,
    /// The last fee rate the chain server gave, and when.
    last_fee_rate: Mutex<Option<(f64, Instant)>>,
}

#[derive(Default)]
struct RoundCache {
    mediantime: Option<u64>,
    /// `Some(None)`: asked, and the server had none.
    fee_rate: Option<Option<f64>>,
}

/// What the rest of an exit costs, see [`WatchtowerService::estimate_cost`].
#[derive(Debug, Clone)]
pub struct ExitCost {
    pub hops_left: usize,
    /// The first unroll transaction that is not onchain yet.
    pub next_hop: Option<Transaction>,
    pub next_hop_fee: u64,
    /// Priced as the refund package (refund + bounty sweep), the dearest way the watchtower may have
    /// to bring its bounty in.
    pub last_step_fee: u64,
    pub total: u64,
    /// The count stopped because `total` passed the limit: the hops and the total are at least this.
    pub over_limit: bool,
}

impl WatchtowerService {
    pub fn new(
        cfg: Config,
        wallet: WatchtowerWallet,
        storage: WatchtowerStorage,
        chain: Arc<dyn ChainClient>,
        indexer: Arc<dyn ArkIndexerClient>,
    ) -> Self {
        Self {
            cfg,
            wallet,
            storage,
            chain,
            indexer,
            answered: Mutex::default(),
            oracle_seen: Mutex::default(),
            settled_txs: Mutex::default(),
            round: Mutex::default(),
            last_fee_rate: Mutex::default(),
        }
    }

    pub fn register_package(&self, pkg: WatchtowerPackage, now: u64) -> Result<WatchtowerRole> {
        Ok(self.register_new_package(pkg, now)?.0)
    }

    /// The watchtower's role, and whether the package is new.
    pub fn register_new_package(&self, pkg: WatchtowerPackage, now: u64) -> Result<(WatchtowerRole, bool)> {
        ensure!(!pkg.id.trim().is_empty(), "package id must not be empty");
        ensure!(!pkg.id.contains('@'), "package id must not contain '@'");
        ensure!(!pkg.unroll_txs.is_empty(), "unroll_txs must not be empty");
        ensure!(
            !pkg.payouts.is_empty() || pkg.refund.is_some() || pkg.dispute.is_some(),
            "package must contain at least one payout, refund, or Leaf 2 dispute specification"
        );
        parse_outpoint(&pkg.vtxo_outpoint)?;
        parse_xonly(&pkg.user_pubkey)?;
        parse_xonly(&pkg.lp_pubkey)?;
        hex::decode(&pkg.vtxo_pk_script).context("invalid vtxo_pk_script hex")?;
        hex::decode(&pkg.exit_script).context("invalid exit_script hex")?;
        let ctrl_bytes = hex::decode(&pkg.exit_control_block).context("invalid exit_control_block hex")?;
        ControlBlock::decode(&ctrl_bytes).map_err(|e| anyhow!("invalid exit control block: {e}"))?;

        let compiled = BountyScript::compile(pkg.bounty.clone())?;
        let role = compiled
            .role_of(&self.wallet.xonly_pubkey)
            .ok_or_else(|| anyhow!("watchtower pubkey {} is not in bounty script", self.wallet.xonly_pubkey))?;
        ensure!(
            pkg.bounty.amount_sats >= self.cfg.min_bounty_sats,
            "bounty {} sats is below configured minimum {} sats",
            pkg.bounty.amount_sats,
            self.cfg.min_bounty_sats
        );

        for (idx, raw) in pkg.unroll_txs.iter().enumerate() {
            let _: Transaction = decode_tx_hex(raw)
                .with_context(|| format!("invalid unroll_txs[{idx}]"))?;
        }

        let verify_exit_bounty = |label: &str, tx_hex: &str| -> Result<()> {
            let tx = decode_tx_hex(tx_hex).with_context(|| format!("invalid {label} tx"))?;
            let out = tx
                .output
                .get(pkg.bounty.vout as usize)
                .ok_or_else(|| anyhow!("{label} tx missing bounty output vout {}", pkg.bounty.vout))?;
            ensure!(
                out.value.to_sat() == pkg.bounty.amount_sats,
                "{label} tx bounty value {} != expected {}",
                out.value.to_sat(),
                pkg.bounty.amount_sats
            );
            ensure!(
                out.script_pubkey == compiled.script_pubkey,
                "{label} tx bounty script_pubkey does not match compiled tiered bounty script"
            );
            Ok(())
        };

        for p in &pkg.payouts {
            verify_exit_bounty(&format!("payout({})", p.outcome), &p.tx_hex)?;
            if !p.precompleted {
                AdaptorSig::from_hex(&p.user_adaptor_sig)?;
                AdaptorSig::from_hex(&p.lp_adaptor_sig)?;
            }
        }
        if let Some(r) = &pkg.refund {
            verify_exit_bounty("refund", &r.tx_hex)?;
        }
        if let Some(d) = &pkg.dispute {
            hex::decode(&d.script_hex).context("invalid dispute.script_hex")?;
            let d_ctrl = hex::decode(&d.control_block_hex).context("invalid dispute.control_block_hex")?;
            ControlBlock::decode(&d_ctrl).map_err(|e| anyhow!("invalid dispute control block: {e}"))?;
            ensure!(
                d.oracle_quorum.threshold >= 1 && d.oracle_quorum.oracles.len() >= d.oracle_quorum.threshold,
                "invalid dispute oracle_quorum ({}/{})",
                d.oracle_quorum.threshold,
                d.oracle_quorum.oracles.len()
            );
            if let Some(m) = &d.manifest {
                verify_dispute_manifest(m).context("invalid dispute manifest")?;
                // the bounty of a dispute is due only to the primary's fee wallet: a backup is paid
                // from the refund alone
                let fee_wallet = matches!(role, WatchtowerRole::Primary).then_some(&self.wallet.script_pubkey);
                check_v8_binding(
                    m,
                    &pkg.vtxo_outpoint,
                    pkg.bounty.amount_sats,
                    &compiled.script_pubkey,
                    fee_wallet,
                )?;
            }
        }

        let new = self.storage.insert(pkg, now)?;
        Ok((role, new))
    }

    /// Send a one-time 20,000-sat onboarding grant on Mutinynet/signet/testnet to `address`.
    /// Strictly disabled on Bitcoin mainnet and limited to 1 claim per Nostr identity.
    pub async fn send_mutinynet_faucet(&self, sender_hex: &str, address: &str) -> Result<(String, u64)> {
        const FAUCET_AMOUNT_SATS: u64 = 20_000;
        const FAUCET_FEE_SATS: u64 = 350;
        const MIN_CPFP_RESERVE_SATS: u64 = 5_000;

        ensure!(
            self.wallet.network != kormir::bitcoin::Network::Bitcoin,
            "faucet is strictly disabled on Bitcoin mainnet"
        );
        if let Some(prev_txid) = self.storage.get_faucet_claim(sender_hex) {
            anyhow::bail!("faucet already claimed for this Nostr identity (txid {prev_txid})");
        }
        let utxos = self
            .chain
            .get_utxos(&self.wallet.address.to_string())
            .await
            .context("fetch watchtower UTXOs for faucet")?;
        let tx = self.wallet.build_faucet_tx(
            &utxos,
            address,
            FAUCET_AMOUNT_SATS,
            FAUCET_FEE_SATS,
            MIN_CPFP_RESERVE_SATS,
        )?;
        let tx_hex = serialize_hex(&tx);
        let txid = self
            .chain
            .broadcast_tx(&tx_hex)
            .await
            .context("broadcast faucet transaction")?;
        self.storage.record_faucet_claim(sender_hex, &txid)?;
        log::info!(
            "faucet: sent {FAUCET_AMOUNT_SATS} sats to {address} for {} (txid {txid})",
            &sender_hex[..sender_hex.len().min(12)]
        );
        Ok((txid, FAUCET_AMOUNT_SATS))
    }

    /// What the rest of the exit costs. Each hop is a package of a zero-fee unroll transaction and
    /// the watchtower's child, so the child pays for both. With a `limit` the count stops as soon as
    /// the total is over it: whether the exit is affordable is then known, and a coin deep in its
    /// batch has dozens of transactions left to ask for.
    pub async fn estimate_cost(&self, pkg: &WatchtowerPackage, tip: u32, limit: Option<u64>) -> Result<ExitCost> {
        let rate = self.fee_rate().await;
        let last_step_fee = match rate {
            Some(r) => (((REFUND_PARENT_VBYTES + SWEEP_TX_VBYTES) * r).ceil() as u64).max(self.sweep_fee(rate)),
            None => self.cfg.sweep_fee_sats,
        };
        let mut cost = ExitCost {
            hops_left: 0,
            next_hop: None,
            next_hop_fee: self.cfg.cpfp_fee_sats,
            last_step_fee,
            total: last_step_fee,
            over_limit: false,
        };
        for raw in &pkg.unroll_txs {
            let tx = decode_tx_hex(raw)?;
            if self.is_confirmed(&tx.compute_txid(), tip).await? {
                continue;
            }
            let fee = self.hop_fee(rate, &tx);
            cost.hops_left += 1;
            cost.total = cost.total.saturating_add(fee);
            if cost.next_hop.is_none() {
                cost.next_hop_fee = fee;
                cost.next_hop = Some(tx);
            }
            if limit.is_some_and(|l| cost.total > l) {
                cost.over_limit = true;
                break;
            }
        }
        Ok(cost)
    }

    /// Whether a transaction is onchain. Once it is deep enough for no reorg to undo it, the answer
    /// is remembered.
    async fn is_confirmed(&self, txid: &Txid, tip: u32) -> Result<bool> {
        if self.settled_txs.lock().unwrap().contains(txid) {
            return Ok(true);
        }
        let Some(status) = self.chain.tx_status(&txid.to_string()).await?.filter(|s| s.confirmed) else {
            return Ok(false);
        };
        if confirmations(&status, tip) >= UNROLL_SPENT_CONFIRMATIONS {
            let mut settled = self.settled_txs.lock().unwrap();
            if settled.len() >= MAX_SETTLED_TXS {
                settled.clear();
            }
            settled.insert(*txid);
        }
        Ok(true)
    }

    /// The fee rate for the next blocks, if the chain server gives a sensible one. When it fails to
    /// answer, its last rate counts for a while: without one an exit is priced at the configured
    /// minimum, so one lost answer could start an exit that is far too expensive, and a started
    /// exit is always finished.
    async fn fee_rate(&self) -> Option<f64> {
        if let Some(rate) = self.round.lock().unwrap().as_ref().and_then(|r| r.fee_rate) {
            return rate;
        }
        let answer = self
            .chain
            .fee_rate_sat_vb(2)
            .await
            .ok()
            .flatten()
            .filter(|r| r.is_finite() && *r > 0.0);
        let now = Instant::now();
        let rate = {
            let mut last = self.last_fee_rate.lock().unwrap();
            if let Some(rate) = answer {
                *last = Some((rate, now));
            }
            recent_rate(*last, now)
        };
        if let Some(round) = self.round.lock().unwrap().as_mut() {
            round.fee_rate = Some(rate);
        }
        rate
    }

    async fn tip_mediantime(&self) -> Result<u64> {
        if let Some(time) = self.round.lock().unwrap().as_ref().and_then(|r| r.mediantime) {
            return Ok(time);
        }
        let time = self.chain.tip_mediantime().await?;
        if let Some(round) = self.round.lock().unwrap().as_mut() {
            round.mediantime = Some(time);
        }
        Ok(time)
    }

    /// The fee of the child that carries `parent`: the vbytes of both at `rate`, at least the
    /// configured minimum. The unroll transactions pay no fee of their own.
    fn hop_fee(&self, rate: Option<f64>, parent: &Transaction) -> u64 {
        match rate {
            Some(r) => (((parent.vsize() as f64 + CPFP_CHILD_VBYTES) * r).ceil() as u64)
                .max(self.cfg.cpfp_fee_sats),
            None => self.cfg.cpfp_fee_sats,
        }
    }

    fn sweep_fee(&self, rate: Option<f64>) -> u64 {
        match rate {
            Some(r) => ((r * SWEEP_TX_VBYTES).ceil() as u64).max(self.cfg.sweep_fee_sats),
            None => self.cfg.sweep_fee_sats,
        }
    }

    async fn current_sweep_fee(&self) -> u64 {
        let rate = self.fee_rate().await;
        self.sweep_fee(rate)
    }

    pub async fn tick(
        &self,
        attestations: &HashMap<String, OracleAttestation>,
        now: u64,
    ) -> Result<()> {
        self.tick_with_disputes(attestations, &HashMap::new(), now).await
    }

    pub fn has_active_contracts(&self) -> bool {
        self.storage.list().iter().any(|c| !c.state.is_final())
    }

    pub async fn tick_with_disputes(
        &self,
        attestations: &HashMap<String, OracleAttestation>,
        dispute_txs: &HashMap<String, Transaction>,
        now: u64,
    ) -> Result<()> {
        // never a reason to skip watching
        match self.storage.archive_final_before(now.saturating_sub(ARCHIVE_AFTER_SECS)) {
            Ok(0) => {}
            Ok(n) => log::info!("moved {n} finished contracts to {:?}", self.storage.archive_path()),
            Err(e) => log::warn!("could not archive finished contracts: {e:#}"),
        }
        if !self.has_active_contracts() {
            return Ok(());
        }
        *self.round.lock().unwrap() = Some(RoundCache::default());
        let done = self.step_all(attestations, dispute_txs, now).await;
        *self.round.lock().unwrap() = None;
        done
    }

    async fn step_all(
        &self,
        attestations: &HashMap<String, OracleAttestation>,
        dispute_txs: &HashMap<String, Transaction>,
        now: u64,
    ) -> Result<()> {
        let tip = self.chain.tip_height().await.context("fetch bitcoin tip height")?;
        for contract in self.storage.list() {
            if let Err(e) = self
                .step_contract(&contract, tip, attestations, dispute_txs, now)
                .await
            {
                log::warn!("watchtower {}: {e:#}", contract.package.id);
                let id = &contract.package.id;
                let error = Some(format!("{e:#}"));
                // the same error at every look is not worth a write each time
                if self.storage.get(id).is_some_and(|c| c.last_error == error) {
                    self.storage.update_unsaved(id, |c| c.updated_at = now);
                } else {
                    let _ = self.storage.update(id, |c| {
                        c.last_error = error;
                        c.updated_at = now;
                    });
                }
            }
        }
        Ok(())
    }

    /// Oracles of contracts that wait onchain with a refund: those are asked for signs of life.
    pub fn oracles_to_watch(&self) -> HashSet<String> {
        self.storage
            .list()
            .iter()
            .filter(|c| matches!(c.state, WatchState::VtxoConfirmed { .. }) && c.package.refund.is_some())
            .filter_map(|c| c.package.dispute.as_ref())
            .flat_map(|d| d.oracle_quorum.oracles.iter().map(|o| o.pubkey.to_lowercase()))
            .collect()
    }

    /// The user's signed release of a coin that was spent offchain. Returns how many watched
    /// contracts hold that coin.
    pub fn release_coin(&self, vtxo_outpoint: &str, released_at: u64, sig_hex: &str, now: u64) -> Result<usize> {
        use kormir::bitcoin::secp256k1::{schnorr::Signature, Message, Secp256k1};
        ensure!(released_at <= now + 600, "release dated in the future");
        let sig = Signature::from_slice(&hex::decode(sig_hex.trim()).context("release sig hex")?)
            .context("release sig")?;
        let msg = Message::from_digest(release_digest(vtxo_outpoint, released_at));
        let secp = Secp256k1::verification_only();
        let target = vtxo_outpoint.trim().to_lowercase();
        let mut n = 0;
        for c in self.storage.list() {
            if c.package.vtxo_outpoint.trim().to_lowercase() != target {
                continue;
            }
            let user = parse_xonly(&c.package.user_pubkey)?;
            secp.verify_schnorr(&sig, &msg, &user)
                .context("the release is not signed by the contract's user")?;
            self.storage.update(&c.package.id, |w| {
                w.released_at = Some(released_at);
                w.updated_at = now;
            })?;
            n += 1;
        }
        Ok(n)
    }

    /// Coins the operator calls spent without proof, with the oracles that may prove it.
    pub fn unproven_spends(&self) -> Vec<(String, Vec<String>)> {
        self.storage
            .list()
            .iter()
            .filter(|c| c.spent_unproven_since.is_some())
            .filter_map(|c| {
                let d = c.package.dispute.as_ref()?;
                let oracles = d.oracle_quorum.oracles.iter().map(|o| o.pubkey.to_lowercase()).collect();
                Some((c.package.vtxo_outpoint.trim().to_lowercase(), oracles))
            })
            .collect()
    }

    /// An oracle of the contract published a finished offchain exit of this coin.
    pub fn note_exit_record(&self, vtxo_outpoint: &str, oracle_pubkey: &str, now: u64) {
        let target = vtxo_outpoint.trim().to_lowercase();
        let oracle = oracle_pubkey.trim().to_lowercase();
        for c in self.storage.list() {
            let in_quorum = c.package.dispute.as_ref().is_some_and(|d| {
                d.oracle_quorum.oracles.iter().any(|o| o.pubkey.to_lowercase() == oracle)
            });
            if c.package.vtxo_outpoint.trim().to_lowercase() != target || !in_quorum || c.exit_records.contains(&oracle) {
                continue;
            }
            let _ = self.storage.update(&c.package.id, |w| {
                w.exit_records.push(oracle.clone());
                w.updated_at = now;
            });
        }
    }

    /// What proves that the coin was spent offchain, next to the operator's word. The operator
    /// alone can say anything, and a coin it calls spent is no longer watched.
    pub fn spend_proof(&self, contract: &WatchedContract) -> Option<&'static str> {
        if contract.released_at.is_some() {
            return Some("the user released it");
        }
        let dispute = contract.package.dispute.as_ref();
        if let Some(d) = dispute {
            if d.oracle_quorum.threshold >= 1 && contract.exit_records.len() >= d.oracle_quorum.threshold {
                return Some("its oracles published the exit");
            }
        }
        // A roll: the same contract on a newer coin, signed again by the user and the LP
        let old = dispute.and_then(|d| d.manifest.as_ref())?;
        let old_coin = contract.package.vtxo_outpoint.trim().to_lowercase();
        let rolled = self.storage.list().iter().any(|c| {
            let coin = c.package.vtxo_outpoint.trim().to_lowercase();
            c.package.dispute.as_ref().and_then(|d| d.manifest.as_ref()).is_some_and(|m| {
                coin != old_coin
                    && m.vtxo_outpoint.trim().to_lowercase() == coin
                    && m.contract_id == old.contract_id
                    && m.user_pubkey_hex.eq_ignore_ascii_case(&old.user_pubkey_hex)
                    && m.lp_pubkey_hex.eq_ignore_ascii_case(&old.lp_pubkey_hex)
                    && m.opened_at >= old.opened_at
                    && verify_dispute_manifest(m).is_ok()
            })
        });
        rolled.then_some("the user signed the contract on a newer coin")
    }

    pub fn note_oracle_seen(&self, pubkey: &str, at: u64) {
        let mut seen = self.oracle_seen.lock().unwrap();
        let last = seen.entry(pubkey.to_lowercase()).or_default();
        *last = (*last).max(at);
    }

    /// The refund pays an old price, so it is only for when too few oracles of the contract are
    /// left: none of them signed a price for hours, and that for a day on end. The coin does not
    /// expire onchain, so waiting costs nothing. Seeing nothing at all counts as gone.
    fn oracles_are_gone(&self, contract: &WatchedContract, now: u64) -> Result<bool> {
        let Some(quorum) = contract.package.dispute.as_ref().map(|d| &d.oracle_quorum) else { return Ok(true) };
        if quorum.threshold == 0 || quorum.oracles.len() < quorum.threshold {
            return Ok(true);
        }
        let id = &contract.package.id;
        let working = {
            let seen = self.oracle_seen.lock().unwrap();
            let pubkeys: HashSet<String> = quorum.oracles.iter().map(|o| o.pubkey.to_lowercase()).collect();
            pubkeys.iter().filter(|p| seen.get(*p).is_some_and(|at| at + ORACLE_SEEN_SECS >= now)).count()
        };
        if working >= quorum.threshold {
            if contract.oracles_gone_since.is_some() {
                self.storage.update(id, |c| c.oracles_gone_since = None)?;
            }
            return Ok(false);
        }
        let Some(since) = contract.oracles_gone_since else {
            log::warn!("{id}: only {working} of the {} oracles it needs work", quorum.threshold);
            self.storage.update(id, |c| c.oracles_gone_since = Some(now))?;
            return Ok(false);
        };
        Ok(now.saturating_sub(since) >= ORACLES_GONE_SECS)
    }

    /// The refund's own delay after the coin confirmed has passed. It is longer than the contract's,
    /// so that a party can settle at an oracle price first.
    async fn refund_delay_passed(&self, refund: &Transaction, vtxo_txid: &str) -> Result<bool> {
        let Some(sequence) = refund.input.first().map(|i| i.sequence) else { return Ok(false) };
        if !sequence.is_time_locked() {
            return Ok(true); // counted in blocks, or not at all: the network decides
        }
        let delay = u64::from(sequence.to_consensus_u32() & 0xffff) * 512;
        let Some(st) = self.chain.tx_status(vtxo_txid).await? else { return Ok(false) };
        let Some(vtxo_time) = st.block_time else { return Ok(false) };
        Ok(self.tip_mediantime().await? >= vtxo_time.saturating_add(delay))
    }

    /// The contract's delay after its coin confirmed has passed. The oracles sign only then.
    async fn exit_delay_passed(&self, pkg: &WatchtowerPackage, vtxo_txid: &str, tip: u32) -> Result<bool> {
        let Some(st) = self.chain.tx_status(vtxo_txid).await? else { return Ok(false) };
        let Some(conf_h) = st.block_height else { return Ok(false) };
        if let Some(csv_secs) = pkg.exit_csv_seconds {
            let Some(vtxo_time) = st.block_time else { return Ok(false) };
            let tip_mtp = self.tip_mediantime().await?;
            return Ok(tip_mtp >= vtxo_time.saturating_add(csv_secs as u64));
        }
        let confs = tip.saturating_sub(conf_h).saturating_add(1);
        Ok(confs >= pkg.exit_csv as u32)
    }

    /// Whether the coin must go onchain now because its batch expires soon. Packages of older apps
    /// lack the expiry: it is asked from the indexer once and kept.
    async fn expiry_is_near(&self, contract: &WatchedContract, indexer_url: Option<&str>, now: u64) -> Result<bool> {
        if self.cfg.expiry_lead_secs == 0 {
            return Ok(false);
        }
        // a backup leaves the primary watchtower its time first
        let lead = self
            .cfg
            .expiry_lead_secs
            .saturating_sub(self.backup_delay_secs(&contract.package))
            .max(1);
        let mut pkg = contract.package.clone();
        if pkg.batch_expires_at.is_none() {
            let Some(url) = indexer_url else { return Ok(false) };
            let Some(expiry) = self.indexer.batch_expiry(url, &pkg.vtxo_outpoint).await? else { return Ok(false) };
            pkg.batch_expires_at = Some(expiry);
            self.storage.update(&pkg.id, |c| c.package.batch_expires_at = Some(expiry))?;
        }
        let due = pkg.expiry_exit_at(contract.registered_at, lead).is_some_and(|at| now >= at);
        if due && contract.state == WatchState::Watching {
            log::warn!("{}: the coin's batch expires at {:?}; exiting onchain", pkg.id, pkg.batch_expires_at);
        }
        Ok(due)
    }

    /// How much later than the primary watchtower this one steps in: 0 as the primary,
    /// `BACKUP_DELAY_SECS` as a backup. Both would otherwise pay for the same exit, and the backup
    /// is paid only from the refund, after `backup_csv` blocks, if the primary did not sweep first.
    fn backup_delay_secs(&self, pkg: &WatchtowerPackage) -> u64 {
        match BountyScript::compile(pkg.bounty.clone()).ok().and_then(|b| b.role_of(&self.wallet.xonly_pubkey)) {
            Some(WatchtowerRole::Backup { .. }) => BACKUP_DELAY_SECS,
            _ => 0,
        }
    }

    /// Whether the coin of a contract is onchain and its delay has passed.
    pub async fn ready_to_exit(&self, contract: &WatchedContract) -> Result<bool> {
        let WatchState::VtxoConfirmed { vtxo_txid } = &contract.state else { return Ok(false) };
        let tip = self.chain.tip_height().await?;
        self.exit_delay_passed(&contract.package, vtxo_txid, tip).await
    }

    /// Why Bitcoin may refuse an unroll hop: what the chain says about the outputs it spends.
    async fn unroll_inputs(&self, hop: &Transaction, tip: u32) -> Result<UnrollInputs> {
        let hop_txid = hop.compute_txid().to_string();
        let mut not_yet = None;
        for input in &hop.input {
            let prev = input.previous_output;
            let prev_txid = prev.txid.to_string();
            let spend = self.chain.outspend(&prev_txid, prev.vout).await?;
            if spend.spent {
                let Some(by) = spend.txid.filter(|t| !t.eq_ignore_ascii_case(&hop_txid)) else { continue };
                let depth = self
                    .chain
                    .tx_status(&by)
                    .await?
                    .map_or(0, |s| confirmations(&s, tip));
                if depth >= UNROLL_SPENT_CONFIRMATIONS {
                    return Ok(UnrollInputs::Spent(format!(
                        "input {prev} of hop {hop_txid} is spent by {by} ({depth} confirmations)"
                    )));
                }
                not_yet.get_or_insert(format!(
                    "input {prev} is spent by {by} with {depth} confirmations; waiting for {UNROLL_SPENT_CONFIRMATIONS}"
                ));
                continue;
            }
            if !self.is_confirmed(&prev.txid, tip).await? {
                not_yet.get_or_insert(format!("input {prev}: its tx is not onchain yet"));
            }
        }
        Ok(not_yet.map_or(UnrollInputs::Available, UnrollInputs::NotYet))
    }

    /// The coin can never come onchain any more: nothing is left to watch.
    fn give_up_unroll(&self, id: &str, why: &str, now: u64) -> Result<()> {
        log::warn!("{id}: the coin cannot come onchain any more: {why}");
        self.storage.update(id, |c| {
            c.state = WatchState::SpentOnchain;
            c.unroll_retry_at = None;
            c.updated_at = now;
            c.last_error = Some(format!("{why}; gave up the unroll"));
        })?;
        Ok(())
    }

    async fn step_contract(
        &self,
        contract: &WatchedContract,
        tip: u32,
        attestations: &HashMap<String, OracleAttestation>,
        dispute_txs: &HashMap<String, Transaction>,
        now: u64,
    ) -> Result<()> {
        let pkg = &contract.package;
        match &contract.state {
            WatchState::BountySwept { .. }
            | WatchState::SettledOffchain
            | WatchState::SpentOnchain => return Ok(()),

            // Unprofitable is not final: fees fall, and the exit may still be needed
            WatchState::Watching | WatchState::SkippedUnprofitable { .. } => {
                // 1. Stale exit guard.
                let indexer_url = pkg
                    .ark_indexer_url
                    .as_deref()
                    .or(self.cfg.ark_indexer_url.as_deref());
                let operator_state = if let Some(url) = indexer_url {
                    self.indexer
                        .check_vtxo(url, &pkg.vtxo_outpoint)
                        .await?
                } else {
                    ArkVtxoState::OperatorUnreachable
                };

                // v8: the contract says from when it is paid. The median time, because the block of
                // the coin must not be older than that, and no block is older than the median.
                let delay = self.backup_delay_secs(pkg);
                let agreed = match pkg.agreed_start() {
                    Some(at) => Some(self.tip_mediantime().await? >= at.saturating_add(delay)),
                    None => None,
                };

                // The operator's word that the coin is spent counts only with a proof. Without
                // one the coin stays watched, and goes onchain before its batch expires.
                let operator_state = match operator_state {
                    ArkVtxoState::SpentOffchain => match self.spend_proof(contract) {
                        Some(why) => {
                            log::info!("{}: settled offchain ({why}); skipping exit", pkg.id);
                            self.storage.update(&pkg.id, |c| {
                                c.state = WatchState::SettledOffchain;
                                c.spent_unproven_since = None;
                                c.updated_at = now;
                                c.last_error = None;
                            })?;
                            return Ok(());
                        }
                        None => {
                            if contract.spent_unproven_since.is_none() {
                                log::warn!(
                                    "{}: the operator says the coin is spent, but nothing proves it; still watching",
                                    pkg.id
                                );
                                self.storage.update(&pkg.id, |c| {
                                    c.spent_unproven_since = Some(now);
                                    c.updated_at = now;
                                })?;
                            }
                            ArkVtxoState::Unspent
                        }
                    },
                    other => {
                        if other == ArkVtxoState::Unspent && contract.spent_unproven_since.is_some() {
                            self.storage.update(&pkg.id, |c| c.spent_unproven_since = None)?;
                        }
                        other
                    }
                };

                match operator_state {
                    // handled above
                    ArkVtxoState::SpentOffchain => return Ok(()),
                    ArkVtxoState::Unspent => {
                        let delay_blocks = u32::try_from(delay / 600).unwrap_or(u32::MAX);
                        let by_height =
                            pkg.trigger_height != 0 && tip >= pkg.trigger_height.saturating_add(delay_blocks);
                        let due = match agreed {
                            Some(reached) => reached,
                            None => by_height || self.expiry_is_near(contract, indexer_url, now).await?,
                        };
                        if contract.operator_outage.is_some() || (!due && contract.state != WatchState::Watching) {
                            self.storage.update(&pkg.id, |c| {
                                c.operator_outage = None;
                                if !due {
                                    c.state = WatchState::Watching;
                                }
                                c.updated_at = now;
                                c.last_error = None;
                            })?;
                        }
                        if !due {
                            return Ok(());
                        }
                    }
                    // an outage alone does not endanger the coin before its batch expires
                    ArkVtxoState::OperatorUnreachable if agreed.is_some() => {
                        if agreed == Some(false) {
                            return Ok(());
                        }
                    }
                    ArkVtxoState::OperatorUnreachable if indexer_url.is_some() => {
                        let wait = self.cfg.operator_outage_secs.saturating_add(delay);
                        let max_gap = (wait / 2).max(600);
                        let outage = OperatorOutage::extend(contract.operator_outage, now, max_gap);
                        if contract.operator_outage.map(|o| o.since) != Some(outage.since) {
                            log::warn!("{}: operator unreachable", pkg.id);
                        }
                        // An outage concerns every contract at every look, and a save writes them
                        // all. After a crash the last look may be a quarter of the gap too old.
                        let saved_as = |o: OperatorOutage| (o.since, o.last_seen / (max_gap / 4));
                        if contract.operator_outage.map(saved_as) == Some(saved_as(outage)) {
                            self.storage.update_unsaved(&pkg.id, |c| c.operator_outage = Some(outage));
                        } else {
                            self.storage.update(&pkg.id, |c| c.operator_outage = Some(outage))?;
                        }
                        if now.saturating_sub(outage.since) < wait {
                            return Ok(());
                        }
                    }
                    ArkVtxoState::OperatorUnreachable => {}
                }

                // 2. Check if already spent onchain.
                let vtxo_op = parse_outpoint(&pkg.vtxo_outpoint)?;
                let outspend = self
                    .chain
                    .outspend(&vtxo_op.txid.to_string(), vtxo_op.vout)
                    .await?;
                if outspend.spent {
                    log::info!("{}: VTXO already spent onchain", pkg.id);
                    self.storage.update(&pkg.id, |c| {
                        c.state = WatchState::SpentOnchain;
                        c.updated_at = now;
                    })?;
                    return Ok(());
                }

                // 3. Profitability guard.
                let budget = self.cfg.exit_budget_sats(pkg.bounty.amount_sats);
                let cost = self.estimate_cost(pkg, tip, Some(budget)).await?;
                let est_cost = cost.total;
                if est_cost > budget {
                    // Nothing to wait for when the coin is gone: the operator sweeps a batch that
                    // expired, and then the unroll can never be sent.
                    if let Some(hop) = &cost.next_hop {
                        if let UnrollInputs::Spent(why) = self.unroll_inputs(hop, tip).await? {
                            return self.give_up_unroll(&pkg.id, &why, now);
                        }
                    }
                    let skipped = WatchState::SkippedUnprofitable {
                        estimated_cost_sats: est_cost,
                        bounty_sats: pkg.bounty.amount_sats,
                    };
                    if contract.state == WatchState::Watching {
                        log::warn!(
                            "{}: unprofitable now ({}{} hops, est cost {est_cost} > {budget} to spend for a bounty of {}); will look again",
                            pkg.id,
                            if cost.over_limit { "at least " } else { "" },
                            cost.hops_left,
                            pkg.bounty.amount_sats
                        );
                    }
                    if matches!(contract.state, WatchState::SkippedUnprofitable { .. }) {
                        // only the estimate moved, as it does with every change of the fee rate
                        self.storage.update_unsaved(&pkg.id, |c| {
                            c.state = skipped;
                            c.updated_at = now;
                            c.last_error = None;
                        });
                    } else {
                        self.storage.update(&pkg.id, |c| {
                            c.state = skipped;
                            c.updated_at = now;
                            c.last_error = None;
                        })?;
                    }
                    return Ok(());
                }

                self.storage.update(&pkg.id, |c| {
                    c.state = WatchState::Unrolling { hops_done: 0, last_cpfp_txid: None };
                    c.updated_at = now;
                    c.last_error = None;
                })?;
                let updated = self.storage.get(&pkg.id).unwrap();
                Box::pin(self.step_contract(&updated, tip, attestations, dispute_txs, now)).await
            }

            WatchState::Unrolling { hops_done, last_cpfp_txid } => {
                if contract.unroll_retry_at.is_some_and(|at| now < at) {
                    return Ok(());
                }
                if let Some(cpfp_txid) = last_cpfp_txid {
                    let confirmed = self
                        .chain
                        .tx_status(cpfp_txid)
                        .await?
                        .is_some_and(|s| s.confirmed);
                    if !confirmed {
                        return Ok(());
                    }
                }

                let mut next_unconfirmed: Option<(usize, String, Transaction)> = None;
                for (i, raw) in pkg.unroll_txs.iter().enumerate() {
                    let tx = decode_tx_hex(raw)?;
                    if !self.is_confirmed(&tx.compute_txid(), tip).await? {
                        next_unconfirmed = Some((i, raw.clone(), tx));
                        break;
                    }
                }

                let Some((hop_idx, parent_hex, parent_tx)) = next_unconfirmed else {
                    let vtxo_op = parse_outpoint(&pkg.vtxo_outpoint)?;
                    log::info!("{}: VTXO {} confirmed onchain", pkg.id, vtxo_op.txid);
                    self.storage.update(&pkg.id, |c| {
                        c.state = WatchState::VtxoConfirmed { vtxo_txid: vtxo_op.txid.to_string() };
                        c.updated_at = now;
                        c.last_error = None;
                    })?;
                    return Ok(());
                };

                let cost = self.estimate_cost(pkg, tip, None).await?;
                let (cpfp_fee, est_remaining) = (cost.next_hop_fee, cost.total);
                // Once started, an exit is finished whatever fees do. Stopping halfway would lose
                // what was spent, and leave a coin that the operator sweeps when its batch expires.
                let most = pkg.bounty.amount_sats.saturating_add(self.cfg.max_loss_sats);
                if contract.cpfp_fees_spent.saturating_add(est_remaining) > most {
                    log::warn!(
                        "{}: fees rose mid-unroll ({} spent, {est_remaining} to go, budget {most}); finishing anyway",
                        pkg.id,
                        contract.cpfp_fees_spent
                    );
                }

                let utxos = self.chain.get_utxos(&self.wallet.address.to_string()).await?;
                let fee_utxo = self.wallet.select_cpfp_utxo(&utxos, cpfp_fee)?;
                let (child_tx, _) = self.wallet.build_cpfp_child(&parent_tx, fee_utxo, cpfp_fee)?;
                let child_hex = serialize_hex(&child_tx);
                let child_txid = child_tx.compute_txid().to_string();

                if let Err(e) = self.chain.broadcast_package(&parent_hex, &child_hex).await {
                    return match self.unroll_inputs(&parent_tx, tip).await? {
                        UnrollInputs::Spent(why) => self.give_up_unroll(&pkg.id, &why, now),
                        UnrollInputs::NotYet(why) => {
                            log::warn!("{}: unroll hop {} waits: {why}", pkg.id, hop_idx + 1);
                            self.storage.update(&pkg.id, |c| {
                                c.unroll_retry_at = Some(now.saturating_add(UNROLL_RETRY_SECS));
                                c.updated_at = now;
                                c.last_error = Some(format!("{e:#}; {why}; retry in {UNROLL_RETRY_SECS} s"));
                            })?;
                            Ok(())
                        }
                        UnrollInputs::Available => Err(e),
                    };
                }
                log::info!(
                    "{}: broadcast unroll hop {}/{} (parent {}, cpfp {}, fee {} sats)",
                    pkg.id,
                    hop_idx + 1,
                    pkg.unroll_txs.len(),
                    parent_tx.compute_txid(),
                    child_txid,
                    cpfp_fee
                );

                self.storage.update(&pkg.id, |c| {
                    c.cpfp_fees_spent += cpfp_fee;
                    c.cpfp_txs_sent += 1;
                    c.state = WatchState::Unrolling {
                        hops_done: (*hops_done).max(hop_idx + 1),
                        last_cpfp_txid: Some(child_txid),
                    };
                    c.unroll_retry_at = None;
                    c.updated_at = now;
                    c.last_error = None;
                })?;
                Ok(())
            }

            WatchState::VtxoConfirmed { vtxo_txid } => {
                let vtxo_op = parse_outpoint(&pkg.vtxo_outpoint)?;
                let outspend = self.chain.outspend(vtxo_txid, vtxo_op.vout).await?;
                if outspend.spent {
                    // A party settled it. Only some transactions pay the bounty: the refund, and a v8
                    // dispute of a coin this watchtower put onchain. Others have another output there.
                    let mut paid = None;
                    if let Some(exit_txid) = outspend.txid {
                        let script = BountyScript::compile(pkg.bounty.clone())?.script_pubkey;
                        let out = self.chain.tx_output(&exit_txid, pkg.bounty.vout).await?;
                        if out.is_some_and(|(sats, s)| {
                            sats == pkg.bounty.amount_sats
                                && s.eq_ignore_ascii_case(&hex::encode(script.as_bytes()))
                        }) {
                            paid = Some(exit_txid);
                        }
                    }
                    if let Some(exit_txid) = paid {
                        self.storage.update(&pkg.id, |c| {
                            c.state = WatchState::ExitBroadcast {
                                exit_txid,
                                bounty_vout: pkg.bounty.vout,
                                is_refund: false,
                            };
                            c.updated_at = now;
                        })?;
                    } else {
                        self.storage.update(&pkg.id, |c| {
                            c.state = WatchState::SpentOnchain;
                            c.updated_at = now;
                        })?;
                    }
                    return Ok(());
                }

                if !self.exit_delay_passed(pkg, vtxo_txid, tip).await? {
                    return Ok(());
                }

                let vtxo_script = ScriptBuf::from_bytes(hex::decode(&pkg.vtxo_pk_script)?);
                let exit_script = ScriptBuf::from_bytes(hex::decode(&pkg.exit_script)?);
                let exit_ctrl = ControlBlock::decode(&hex::decode(&pkg.exit_control_block)?)
                    .map_err(|e| anyhow!("decode exit control block: {e}"))?;
                let u_pub = parse_xonly(&pkg.user_pubkey)?;
                let l_pub = parse_xonly(&pkg.lp_pubkey)?;

                let mut finalized: Option<(Transaction, bool)> = None;
                if let Some(ev_id) = &pkg.oracle_event_id {
                    if let Some(att) = attestations.get(ev_id) {
                        let outcome_str = attestation_outcome_string(att);
                        if let Some(payout) = pkg
                            .payouts
                            .iter()
                            .find(|p| outcome_str.starts_with(&p.outcome))
                        {
                            let unsigned = decode_tx_hex(&payout.tx_hex)?;
                            let (u_sig, l_sig) = if payout.precompleted {
                                (
                                    parse_schnorr_sig(&payout.user_adaptor_sig)?,
                                    parse_schnorr_sig(&payout.lp_adaptor_sig)?,
                                )
                            } else {
                                let prefix_len = if att.outcomes.len() == 1 {
                                    1
                                } else {
                                    payout.outcome.len().min(att.signatures.len())
                                };
                                let scalar = sum_attestation_scalars(att, prefix_len)?;
                                let u_ad = AdaptorSig::from_hex(&payout.user_adaptor_sig)?;
                                let l_ad = AdaptorSig::from_hex(&payout.lp_adaptor_sig)?;
                                (u_ad.complete(&scalar)?, l_ad.complete(&scalar)?)
                            };
                            let tx = finalize_exit_tx(
                                &unsigned,
                                pkg.vtxo_amount_sats,
                                &vtxo_script,
                                &exit_script,
                                &exit_ctrl,
                                &u_pub,
                                &l_pub,
                                &u_sig,
                                &l_sig,
                            )?;
                            finalized = Some((tx, false));
                        }
                    }
                } else if let Some(payout) = pkg.payouts.iter().find(|p| p.precompleted) {
                    let unsigned = decode_tx_hex(&payout.tx_hex)?;
                    let u_sig = parse_schnorr_sig(&payout.user_adaptor_sig)?;
                    let l_sig = parse_schnorr_sig(&payout.lp_adaptor_sig)?;
                    let tx = finalize_exit_tx(
                        &unsigned,
                        pkg.vtxo_amount_sats,
                        &vtxo_script,
                        &exit_script,
                        &exit_ctrl,
                        &u_pub,
                        &l_pub,
                        &u_sig,
                        &l_sig,
                    )?;
                    finalized = Some((tx, false));
                }

                // Priority 2: Autonomous Leaf 2 `k-of-n` Nostracle On-Demand Dispute tx
                // (when pre-signed adaptor payouts are absent or before maturity, and CSV is satisfied).
                if finalized.is_none() {
                    if let Some(dispute_tx) = dispute_txs.get(&pkg.id) {
                        finalized = Some((dispute_tx.clone(), false));
                    }
                }

                // Fallback to the timelocked onchain refund, once the contract's oracles are gone.
                if finalized.is_none() && pkg.refund.is_some() && self.oracles_are_gone(contract, now)? {
                    if let Some(refund) = &pkg.refund {
                        let due = if refund.refund_height >= LOCKTIME_THRESHOLD {
                            self.tip_mediantime().await? > u64::from(refund.refund_height)
                        } else {
                            tip >= refund.refund_height
                        };
                        let unsigned = decode_tx_hex(&refund.tx_hex)?;
                        if due && self.refund_delay_passed(&unsigned, vtxo_txid).await? {
                            let u_sig = parse_schnorr_sig(&refund.user_sig)?;
                            let l_sig = parse_schnorr_sig(&refund.lp_sig)?;
                            let tx = finalize_exit_tx(
                                &unsigned,
                                pkg.vtxo_amount_sats,
                                &vtxo_script,
                                &exit_script,
                                &exit_ctrl,
                                &u_pub,
                                &l_pub,
                                &u_sig,
                                &l_sig,
                            )?;
                            finalized = Some((tx, true));
                        }
                    }
                }

                let Some((exit_tx, is_refund)) = finalized else {
                    return Ok(());
                };
                let exit_hex = serialize_hex(&exit_tx);
                let exit_txid = match self.chain.broadcast_tx(&exit_hex).await {
                    Ok(txid) => txid,
                    Err(first_err) => {
                        // Legacy 0-sat refund txs (or low-fee exits during fee spikes) fail standalone
                        // `POST /tx` (`min relay fee not met`). When we hold the Primary (0-block)
                        // bounty key, submit parent + bounty sweep child together as a 1p1c CPFP package.
                        let compiled = BountyScript::compile(pkg.bounty.clone())?;
                        let role = compiled.role_of(&self.wallet.xonly_pubkey);
                        let valid_bounty_out = exit_tx
                            .output
                            .get(pkg.bounty.vout as usize)
                            .is_some_and(|o| {
                                o.value.to_sat() == pkg.bounty.amount_sats
                                    && o.script_pubkey == compiled.script_pubkey
                            });
                        if matches!(role, Some(WatchtowerRole::Primary)) && valid_bounty_out {
                            let rate = self
                                .chain
                                .fee_rate_sat_vb(2)
                                .await
                                .ok()
                                .flatten()
                                .filter(|r| r.is_finite() && *r > 0.0)
                                .unwrap_or(1.0);
                            let min_sweep_fee = self.current_sweep_fee().await;
                            let pkg_fee = (((REFUND_PARENT_VBYTES + SWEEP_TX_VBYTES) * rate).ceil()
                                as u64)
                                .max(min_sweep_fee);
                            if pkg.bounty.amount_sats > pkg_fee + 546 {
                                let exit_outpoint = OutPoint {
                                    txid: exit_tx.compute_txid(),
                                    vout: pkg.bounty.vout,
                                };
                                let sweep_tx = compiled.build_sweep_tx_for_role(
                                    exit_outpoint,
                                    self.wallet.keypair(),
                                    WatchtowerRole::Primary,
                                    self.wallet.script_pubkey.clone(),
                                    pkg_fee,
                                )?;
                                let sweep_hex = serialize_hex(&sweep_tx);
                                let sweep_txid = sweep_tx.compute_txid().to_string();
                                let exit_txid_str = exit_tx.compute_txid().to_string();
                                if self.chain.broadcast_package(&exit_hex, &sweep_hex).await.is_ok() {
                                    let updated = self.storage.update(&pkg.id, |c| {
                                        c.sweep_fee_spent += pkg_fee;
                                        c.bounty_earned += pkg.bounty.amount_sats;
                                        let net = c.net_profit_sats();
                                        c.state = WatchState::BountySwept {
                                            exit_txid: exit_txid_str.clone(),
                                            sweep_txid: sweep_txid.clone(),
                                            net_profit_sats: net,
                                        };
                                        c.updated_at = now;
                                        c.last_error = None;
                                    })?;
                                    log::info!(
                                        "{}: broadcast {} exit + 1p1c bounty sweep ({exit_txid_str} + {sweep_txid}, fee {pkg_fee} sats, net {:+} sats)",
                                        pkg.id,
                                        if is_refund { "refund" } else { "DLC payout" },
                                        updated.net_profit_sats()
                                    );
                                    return Ok(());
                                }
                            }
                        }
                        return Err(first_err);
                    }
                };
                log::info!(
                    "{}: broadcast {} exit tx {exit_txid}",
                    pkg.id,
                    if is_refund { "refund" } else { "DLC payout" }
                );
                self.storage.update(&pkg.id, |c| {
                    c.state = WatchState::ExitBroadcast {
                        exit_txid,
                        bounty_vout: pkg.bounty.vout,
                        is_refund,
                    };
                    c.updated_at = now;
                    c.last_error = None;
                })?;
                Ok(())
            }

            WatchState::ExitBroadcast { exit_txid, bounty_vout, .. } => {
                let outspend = self.chain.outspend(exit_txid, *bounty_vout).await?;
                if outspend.spent {
                    log::info!("{}: bounty output already spent", pkg.id);
                    self.storage.update(&pkg.id, |c| {
                        c.state = WatchState::SpentOnchain;
                        c.updated_at = now;
                    })?;
                    return Ok(());
                }

                let Some(st) = self.chain.tx_status(exit_txid).await? else { return Ok(()) };
                let Some(conf_h) = st.block_height else { return Ok(()) };
                let confs = tip.saturating_sub(conf_h).saturating_add(1);

                let compiled = BountyScript::compile(pkg.bounty.clone())?;
                let role = compiled
                    .role_of(&self.wallet.xonly_pubkey)
                    .ok_or_else(|| anyhow!("watchtower key not in bounty"))?;
                if let WatchtowerRole::Backup { csv_blocks } = role {
                    if confs < csv_blocks as u32 {
                        return Ok(());
                    }
                }

                let sweep_fee = self.current_sweep_fee().await;
                let bounty_op = OutPoint {
                    txid: exit_txid.parse().context("parse exit txid")?,
                    vout: *bounty_vout,
                };
                let sweep_tx = compiled.build_sweep_tx(
                    bounty_op,
                    self.wallet.keypair(),
                    self.wallet.script_pubkey.clone(),
                    sweep_fee,
                )?;
                let sweep_hex = serialize_hex(&sweep_tx);
                let sweep_txid = self.chain.broadcast_tx(&sweep_hex).await?;

                let exit_txid_owned = exit_txid.clone();
                let updated = self.storage.update(&pkg.id, |c| {
                    c.sweep_fee_spent += sweep_fee;
                    c.bounty_earned += pkg.bounty.amount_sats;
                    let net = c.net_profit_sats();
                    c.state = WatchState::BountySwept {
                        exit_txid: exit_txid_owned,
                        sweep_txid: sweep_txid.clone(),
                        net_profit_sats: net,
                    };
                    c.updated_at = now;
                    c.last_error = None;
                })?;
                log::info!(
                    "{}: swept {} sat bounty ({sweep_txid}), net profit = {:+} sats",
                    pkg.id,
                    pkg.bounty.amount_sats,
                    updated.net_profit_sats()
                );
                Ok(())
            }
        }
    }

    pub fn summary(&self) -> WatchtowerStatus {
        let mut s = WatchtowerStatus {
            pubkey: self.wallet.xonly_pubkey.to_string(),
            address: self.wallet.address.to_string(),
            ..Default::default()
        };
        let states = self.storage.list().into_iter().map(|c| c.state).chain(self.storage.archived_states());
        for state in states {
            s.packages_total += 1;
            match state {
                WatchState::Watching => s.watching += 1,
                WatchState::Unrolling { .. } => s.unrolling += 1,
                WatchState::VtxoConfirmed { .. } => s.waiting_exit += 1,
                WatchState::ExitBroadcast { .. } => s.waiting_sweep += 1,
                WatchState::BountySwept { .. } => s.swept += 1,
                WatchState::SettledOffchain => s.settled_offchain += 1,
                WatchState::SkippedUnprofitable { .. } => s.skipped_unprofitable += 1,
                WatchState::SpentOnchain => {}
            }
        }
        let (cpfp, sweep, bounty) = self.storage.totals();
        s.total_cpfp_fees_spent = cpfp;
        s.total_sweep_fees_spent = sweep;
        s.total_bounties_earned = bounty;
        s.total_net_profit_sats = bounty as i64 - cpfp as i64 - sweep as i64;
        s
    }
}

fn recent_rate(last: Option<(f64, Instant)>, now: Instant) -> Option<f64> {
    last.filter(|(_, at)| now.saturating_duration_since(*at) <= FEE_RATE_KEPT).map(|(rate, _)| rate)
}

fn confirmations(status: &TxStatus, tip: u32) -> u32 {
    match status.block_height {
        Some(h) if status.confirmed => tip.saturating_sub(h).saturating_add(1),
        _ => 0,
    }
}

pub fn decode_tx_hex(tx_hex: &str) -> Result<Transaction> {
    let bytes = hex::decode(tx_hex.trim()).context("tx is not valid hex")?;
    deserialize(&bytes).context("deserialize bitcoin transaction")
}

fn parse_schnorr_sig(hex_str: &str) -> Result<kormir::bitcoin::secp256k1::schnorr::Signature> {
    let bytes = hex::decode(hex_str.trim()).context("schnorr sig is not valid hex")?;
    kormir::bitcoin::secp256k1::schnorr::Signature::from_slice(&bytes)
        .map_err(|e| anyhow!("invalid schnorr sig: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::{BoxFuture, OutspendStatus, TxStatus};
    use kormir::bitcoin::secp256k1::SecretKey;
    use kormir::bitcoin::Network;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingFailChain {
        calls: AtomicUsize,
    }

    impl CountingFailChain {
        fn new() -> Arc<Self> {
            Arc::new(Self { calls: AtomicUsize::new(0) })
        }
    }

    impl ChainClient for CountingFailChain {
        fn tx_output(&self, _: &str, _: u32) -> BoxFuture<'_, Option<(u64, String)>> {
            Box::pin(async { Ok(None) })
        }
        fn tip_height(&self) -> BoxFuture<'_, u32> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("tip_height must not be called when idle")) })
        }
        fn tip_mediantime(&self) -> BoxFuture<'_, u64> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("unexpected call")) })
        }
        fn get_utxos(&self, _: &str) -> BoxFuture<'_, Vec<crate::wallet::WalletUtxo>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("unexpected call")) })
        }
        fn tx_status(&self, _: &str) -> BoxFuture<'_, Option<TxStatus>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("unexpected call")) })
        }
        fn outspend(&self, _: &str, _: u32) -> BoxFuture<'_, OutspendStatus> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("unexpected call")) })
        }
        fn fee_rate_sat_vb(&self, _: u16) -> BoxFuture<'_, Option<f64>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("unexpected call")) })
        }
        fn broadcast_tx(&self, _: &str) -> BoxFuture<'_, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("unexpected call")) })
        }
        fn broadcast_package(&self, _: &str, _: &str) -> BoxFuture<'_, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(anyhow!("unexpected call")) })
        }
    }

    struct DummyIndexer;
    impl ArkIndexerClient for DummyIndexer {
        fn check_vtxo(&self, _: &str, _: &str) -> BoxFuture<'_, ArkVtxoState> {
            Box::pin(async { Ok(ArkVtxoState::Unspent) })
        }
    }

    #[test]
    fn the_last_fee_rate_counts_for_an_hour() {
        let at = Instant::now();
        assert_eq!(recent_rate(None, at), None);
        assert_eq!(recent_rate(Some((20.0, at)), at + FEE_RATE_KEPT), Some(20.0));
        assert_eq!(recent_rate(Some((20.0, at)), at + FEE_RATE_KEPT + Duration::from_secs(1)), None);
    }

    #[tokio::test]
    async fn idle_tick_skips_chain_calls_when_no_active_contracts() {
        let dir = tempfile::tempdir().unwrap();
        let wallet = WatchtowerWallet::from_secret(
            SecretKey::from_slice(&[7u8; 32]).unwrap(),
            Network::Regtest,
        );
        let cfg = Config {
            wallet_key_file: dir.path().join("wt.key"),
            db_file: dir.path().join("wt.json"),
            network: "regtest".into(),
            esplora_url: "http://localhost:3000".into(),
            ark_indexer_url: None,
            relays: vec![],
            cpfp_fee_sats: 600,
            sweep_fee_sats: 400,
            min_bounty_sats: 2_000,
            min_profit_sats: 500,
            max_loss_sats: 0,
            operator_outage_secs: 0,
            expiry_lead_secs: 0,
            tick_secs: 30,
            accept_nostr_packages: true,
        };
        let storage = WatchtowerStorage::open(&cfg.db_file).unwrap();
        let chain = CountingFailChain::new();
        let svc = WatchtowerService::new(cfg, wallet, storage, chain.clone(), Arc::new(DummyIndexer));

        assert!(!svc.has_active_contracts());
        svc.tick(&HashMap::new(), 1_700_000_000).await.unwrap();
        assert_eq!(chain.calls.load(Ordering::SeqCst), 0);
    }

    struct RefundPackageChain {
        packages_sent: Mutex<Vec<(String, String)>>,
        coin_time: u64,
    }

    impl RefundPackageChain {
        fn new() -> Arc<Self> {
            Self::with_coin_at(1_700_000_000)
        }
        fn with_coin_at(coin_time: u64) -> Arc<Self> {
            Arc::new(Self { packages_sent: Mutex::new(Vec::new()), coin_time })
        }
    }

    impl ChainClient for RefundPackageChain {
        fn tx_output(&self, _: &str, _: u32) -> BoxFuture<'_, Option<(u64, String)>> {
            Box::pin(async { Ok(None) })
        }
        fn tip_height(&self) -> BoxFuture<'_, u32> {
            Box::pin(async { Ok(200) })
        }
        fn tip_mediantime(&self) -> BoxFuture<'_, u64> {
            Box::pin(async { Ok(1_800_000_000) })
        }
        fn get_utxos(&self, _: &str) -> BoxFuture<'_, Vec<crate::wallet::WalletUtxo>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn tx_status(&self, _: &str) -> BoxFuture<'_, Option<TxStatus>> {
            let coin_time = self.coin_time;
            Box::pin(async move {
                Ok(Some(TxStatus {
                    confirmed: true,
                    block_height: Some(100),
                    block_time: Some(coin_time),
                }))
            })
        }
        fn outspend(&self, _: &str, _: u32) -> BoxFuture<'_, OutspendStatus> {
            Box::pin(async { Ok(OutspendStatus { spent: false, txid: None }) })
        }
        fn fee_rate_sat_vb(&self, _: u16) -> BoxFuture<'_, Option<f64>> {
            Box::pin(async { Ok(Some(2.0)) })
        }
        fn broadcast_tx(&self, _: &str) -> BoxFuture<'_, String> {
            Box::pin(async { Err(anyhow!("broadcast_tx failed (400): min relay fee not met")) })
        }
        fn broadcast_package(&self, parent_hex: &str, child_hex: &str) -> BoxFuture<'_, String> {
            self.packages_sent
                .lock()
                .unwrap()
                .push((parent_hex.to_string(), child_hex.to_string()));
            Box::pin(async { Ok("pkg-ok".to_string()) })
        }
    }

    fn dummy_contract_and_refund(
        primary_pubkey: String,
        backup_pubkeys: Vec<String>,
    ) -> (WatchtowerPackage, u64) {
        use kormir::bitcoin::absolute::LockTime;
        use kormir::bitcoin::key::Secp256k1;
        use kormir::bitcoin::opcodes::all::{OP_CHECKSIG, OP_CHECKSIGVERIFY, OP_CSV, OP_DROP};
        use kormir::bitcoin::script::Builder;
        use kormir::bitcoin::taproot::TaprootBuilder;
        use kormir::bitcoin::transaction::Version;
        use kormir::bitcoin::{Amount, OutPoint, Sequence, Transaction, TxIn, TxOut, Witness};

        let secp = Secp256k1::new();
        let u_sk = SecretKey::from_slice(&[2u8; 32]).unwrap();
        let l_sk = SecretKey::from_slice(&[3u8; 32]).unwrap();
        let u_kp = kormir::bitcoin::secp256k1::Keypair::from_secret_key(&secp, &u_sk);
        let l_kp = kormir::bitcoin::secp256k1::Keypair::from_secret_key(&secp, &l_sk);
        let (u_pk, _) = u_kp.x_only_public_key();
        let (l_pk, _) = l_kp.x_only_public_key();

        let exit_script = Builder::new()
            .push_int(512)
            .push_opcode(OP_CSV)
            .push_opcode(OP_DROP)
            .push_x_only_key(&u_pk)
            .push_opcode(OP_CHECKSIGVERIFY)
            .push_x_only_key(&l_pk)
            .push_opcode(OP_CHECKSIG)
            .into_script();
        let spend_info = TaprootBuilder::with_huffman_tree([(1u32, exit_script.clone())])
            .unwrap()
            .finalize(&secp, crate::bounty::nums_internal_key())
            .unwrap();
        let vtxo_pk_script = ScriptBuf::new_p2tr_tweaked(spend_info.output_key());
        let exit_ctrl = spend_info
            .control_block(&(exit_script.clone(), kormir::bitcoin::taproot::LeafVersion::TapScript))
            .unwrap();

        let bounty_spec = crate::bounty::BountySpec {
            amount_sats: 3_333,
            vout: 2,
            primary_pubkey,
            backup_pubkeys,
            backup_csv: 4,
        };
        let compiled_bounty = BountyScript::compile(bounty_spec.clone()).unwrap();

        let vtxo_txid = "11".repeat(32);
        let vtxo_amount = 333_334u64;
        let refund_height = 1_750_000_000u32;
        let unsigned = Transaction {
            version: Version::TWO,
            lock_time: LockTime::from_consensus(refund_height),
            input: vec![TxIn {
                previous_output: OutPoint { txid: vtxo_txid.parse().unwrap(), vout: 0 },
                script_sig: ScriptBuf::new(),
                sequence: Sequence::from_seconds_ceil(512).unwrap(),
                witness: Witness::new(),
            }],
            output: vec![
                TxOut {
                    value: Amount::from_sat(165_000),
                    script_pubkey: ScriptBuf::new_p2tr(&secp, u_pk, None),
                },
                TxOut {
                    value: Amount::from_sat(165_001),
                    script_pubkey: ScriptBuf::new_p2tr(&secp, l_pk, None),
                },
                TxOut {
                    value: Amount::from_sat(3_333),
                    script_pubkey: compiled_bounty.script_pubkey,
                },
            ],
        };
        let prevout = TxOut {
            value: Amount::from_sat(vtxo_amount),
            script_pubkey: vtxo_pk_script.clone(),
        };
        let leaf_hash = kormir::bitcoin::taproot::TapLeafHash::from_script(
            &exit_script,
            kormir::bitcoin::taproot::LeafVersion::TapScript,
        );
        let sighash = kormir::bitcoin::sighash::SighashCache::new(&unsigned)
            .taproot_script_spend_signature_hash(
                0,
                &kormir::bitcoin::sighash::Prevouts::All(&[prevout]),
                leaf_hash,
                kormir::bitcoin::sighash::TapSighashType::Default,
            )
            .unwrap();
        let msg = kormir::bitcoin::secp256k1::Message::from_digest_slice(sighash.as_ref()).unwrap();
        let u_sig = secp.sign_schnorr_no_aux_rand(&msg, &u_kp);
        let l_sig = secp.sign_schnorr_no_aux_rand(&msg, &l_kp);

        let unroll_tx = Transaction {
            version: Version::TWO,
            lock_time: LockTime::ZERO,
            input: vec![],
            output: vec![TxOut { value: Amount::from_sat(vtxo_amount), script_pubkey: vtxo_pk_script.clone() }],
        };
        let pkg = WatchtowerPackage {
            id: "pos-refund-pkg".into(),
            vtxo_outpoint: format!("{vtxo_txid}:0"),
            vtxo_amount_sats: vtxo_amount,
            vtxo_pk_script: hex::encode(vtxo_pk_script.as_bytes()),
            ark_indexer_url: None,
            unroll_txs: vec![serialize_hex(&unroll_tx)],
            exit_script: hex::encode(exit_script.as_bytes()),
            exit_control_block: hex::encode(exit_ctrl.serialize()),
            user_pubkey: u_pk.to_string(),
            lp_pubkey: l_pk.to_string(),
            exit_csv: 0,
            exit_csv_seconds: Some(512),
            bounty: bounty_spec,
            oracle_pubkey: None,
            oracle_event_id: None,
            payouts: vec![],
            refund: Some(crate::storage::ExitRefund {
                tx_hex: serialize_hex(&unsigned),
                refund_height,
                user_sig: hex::encode(u_sig.as_ref()),
                lp_sig: hex::encode(l_sig.as_ref()),
            }),
            dispute: None,
            trigger_height: 0,
            batch_expires_at: None,
        };
        (pkg, vtxo_amount)
    }

    /// The refund pays an old price: it waits while enough oracles work, and for a day after that.
    #[tokio::test]
    async fn a_refund_waits_while_the_contracts_oracles_work() {
        const T: u64 = 1_800_000_000;
        let dir = tempfile::tempdir().unwrap();
        let wallet = WatchtowerWallet::from_secret(SecretKey::from_slice(&[7u8; 32]).unwrap(), Network::Regtest);
        let cfg = Config {
            wallet_key_file: dir.path().join("wt.key"),
            db_file: dir.path().join("wt.json"),
            network: "regtest".into(),
            esplora_url: "http://localhost:3000".into(),
            ark_indexer_url: None,
            relays: vec![],
            cpfp_fee_sats: 600,
            sweep_fee_sats: 400,
            min_bounty_sats: 1_000,
            min_profit_sats: 100,
            max_loss_sats: 0,
            operator_outage_secs: 0,
            expiry_lead_secs: 0,
            tick_secs: 30,
            accept_nostr_packages: true,
        };
        let (mut pkg, _) = dummy_contract_and_refund(wallet.xonly_pubkey.to_string(), vec![]);
        let id = pkg.id.clone();
        let storage = WatchtowerStorage::open(&cfg.db_file).unwrap();
        let vtxo_txid = pkg.vtxo_outpoint.split(':').next().unwrap().to_string();
        let svc = WatchtowerService::new(cfg, wallet, storage, RefundPackageChain::with_coin_at(T), Arc::new(DummyIndexer));
        svc.storage.insert(pkg.clone(), T).unwrap();
        let gone = |now| svc.oracles_are_gone(&svc.storage.get(&id).unwrap(), now).unwrap();
        assert!(gone(T), "no oracles in the contract: only the time counts");

        pkg.dispute = Some(
            serde_json::from_value(serde_json::json!({
                "script_hex": "", "control_block_hex": "", "csv_sequence": 1,
                "oracle_quorum": { "threshold": 2, "oracles": [
                    { "name": "a", "pubkey": "AA" }, { "name": "b", "pubkey": "bb" }, { "name": "c", "pubkey": "cc" } ] }
            }))
            .unwrap(),
        );
        svc.storage
            .update(&id, |c| {
                c.package = pkg.clone();
                c.state = WatchState::VtxoConfirmed { vtxo_txid: vtxo_txid.clone() };
            })
            .unwrap();
        assert_eq!(svc.oracles_to_watch().len(), 3);
        svc.note_oracle_seen("aa", T);
        svc.note_oracle_seen("cc", T);
        assert!(!gone(T + ORACLE_SEEN_SECS));
        assert_eq!(svc.storage.get(&id).unwrap().oracles_gone_since, None);

        // one left: the day starts
        svc.note_oracle_seen("aa", T + 20_000);
        assert!(!gone(T + 20_000));
        assert!(!gone(T + 20_000 + ORACLES_GONE_SECS - 1));
        // the second comes back: it starts over
        let back = T + 20_000 + ORACLES_GONE_SECS;
        svc.note_oracle_seen("aa", back);
        svc.note_oracle_seen("bb", back);
        assert!(!gone(back));
        // nobody is seen any more, or the relays are away
        let silent = back + ORACLE_SEEN_SECS + 1;
        assert!(!gone(silent));
        assert!(gone(silent + ORACLES_GONE_SECS));
    }

    /// The exit delay (512 s) is over in both cases; the refund's own, longer, only in one.
    #[tokio::test]
    async fn a_refund_waits_for_its_own_longer_delay() {
        const TIP: u64 = 1_800_000_000; // of the mock chain
        for (age, sent) in [(88_575, 0), (88_576, 1)] {
            let dir = tempfile::tempdir().unwrap();
            let wallet = WatchtowerWallet::from_secret(SecretKey::from_slice(&[7u8; 32]).unwrap(), Network::Regtest);
            let cfg = Config {
                wallet_key_file: dir.path().join("wt.key"),
                db_file: dir.path().join("wt.json"),
                network: "regtest".into(),
                esplora_url: "http://localhost:3000".into(),
                ark_indexer_url: None,
                relays: vec![],
                cpfp_fee_sats: 600,
                sweep_fee_sats: 400,
                min_bounty_sats: 1_000,
                min_profit_sats: 100,
                max_loss_sats: 0,
                operator_outage_secs: 0,
                expiry_lead_secs: 0,
                tick_secs: 30,
                accept_nostr_packages: true,
            };
            let (mut pkg, _) = dummy_contract_and_refund(wallet.xonly_pubkey.to_string(), vec![]);
            let vtxo_txid = pkg.vtxo_outpoint.split(':').next().unwrap().to_string();
            let storage = WatchtowerStorage::open(&cfg.db_file).unwrap();
            storage.insert(pkg.clone(), 1_700_000_000).unwrap();
            // 4 + 169 units of 512 s, as the LP and the wallet build it. The signatures are of the
            // shorter one; nothing here checks them.
            let refund = pkg.refund.as_mut().unwrap();
            let mut tx = decode_tx_hex(&refund.tx_hex).unwrap();
            tx.input[0].sequence = kormir::bitcoin::Sequence::from_consensus((1 << 22) | 173);
            refund.tx_hex = serialize_hex(&tx);
            storage
                .update("pos-refund-pkg", |c| {
                    c.package = pkg.clone();
                    c.state = WatchState::VtxoConfirmed { vtxo_txid: vtxo_txid.clone() };
                })
                .unwrap();
            let chain = RefundPackageChain::with_coin_at(TIP - age);
            let svc = WatchtowerService::new(cfg, wallet, storage, chain.clone(), Arc::new(DummyIndexer));
            assert_eq!(svc.refund_delay_passed(&tx, &vtxo_txid).await.unwrap(), sent == 1);
            svc.tick(&HashMap::new(), TIP + 100).await.unwrap();
            assert_eq!(svc.storage.get("pos-refund-pkg").unwrap().last_error.is_some(), sent == 1, "tries only when due");
        }
    }

    #[tokio::test]
    async fn zero_fee_refund_falls_back_to_1p1c_bounty_package_for_primary_only() {
        let dir = tempfile::tempdir().unwrap();
        let primary_wallet = WatchtowerWallet::from_secret(
            SecretKey::from_slice(&[7u8; 32]).unwrap(),
            Network::Regtest,
        );
        let other_wallet = WatchtowerWallet::from_secret(
            SecretKey::from_slice(&[9u8; 32]).unwrap(),
            Network::Regtest,
        );
        let cfg = Config {
            wallet_key_file: dir.path().join("wt.key"),
            db_file: dir.path().join("wt.json"),
            network: "regtest".into(),
            esplora_url: "http://localhost:3000".into(),
            ark_indexer_url: None,
            relays: vec![],
            cpfp_fee_sats: 600,
            sweep_fee_sats: 400,
            min_bounty_sats: 1_000,
            min_profit_sats: 100,
            max_loss_sats: 0,
            operator_outage_secs: 0,
            expiry_lead_secs: 0,
            tick_secs: 30,
            accept_nostr_packages: true,
        };

        // Primary watchtower: 0-sat refund fails broadcast_tx -> submits 1p1c package [refund, sweep]
        let (pkg, _) = dummy_contract_and_refund(primary_wallet.xonly_pubkey.to_string(), vec![]);
        let vtxo_txid = pkg.vtxo_outpoint.split(':').next().unwrap().to_string();
        let storage = WatchtowerStorage::open(&cfg.db_file).unwrap();
        storage.insert(pkg, 1_700_000_000).unwrap();
        storage
            .update("pos-refund-pkg", |c| {
                c.state = WatchState::VtxoConfirmed { vtxo_txid: vtxo_txid.clone() };
            })
            .unwrap();
        let chain = RefundPackageChain::new();
        let svc = WatchtowerService::new(cfg.clone(), primary_wallet, storage, chain.clone(), Arc::new(DummyIndexer));
        svc.tick(&HashMap::new(), 1_800_000_100).await.unwrap();
        let sent = chain.packages_sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        let c = svc.storage.get("pos-refund-pkg").unwrap();
        assert!(matches!(c.state, WatchState::BountySwept { .. }));

        // Backup watchtower (CSV delay on bounty leaf): must NOT try unconfirmed 1p1c CPFP
        let dir2 = tempfile::tempdir().unwrap();
        let cfg2 = Config { db_file: dir2.path().join("wt2.json"), ..cfg };
        let (pkg2, _) = dummy_contract_and_refund(
            other_wallet.xonly_pubkey.to_string(),
            vec![WatchtowerWallet::from_secret(SecretKey::from_slice(&[8u8; 32]).unwrap(), Network::Regtest).xonly_pubkey.to_string()],
        );
        let backup_wallet = WatchtowerWallet::from_secret(SecretKey::from_slice(&[8u8; 32]).unwrap(), Network::Regtest);
        let storage2 = WatchtowerStorage::open(&cfg2.db_file).unwrap();
        storage2.insert(pkg2, 1_700_000_000).unwrap();
        storage2
            .update("pos-refund-pkg", |c| {
                c.state = WatchState::VtxoConfirmed { vtxo_txid };
            })
            .unwrap();
        let chain2 = RefundPackageChain::new();
        let svc2 = WatchtowerService::new(cfg2, backup_wallet, storage2, chain2.clone(), Arc::new(DummyIndexer));
        svc2.tick(&HashMap::new(), 1_800_000_100).await.unwrap();
        assert_eq!(chain2.packages_sent.lock().unwrap().len(), 0);
        assert!(svc2.storage.get("pos-refund-pkg").unwrap().last_error.is_some());
    }
}
