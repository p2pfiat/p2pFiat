//! Bitcoin chain (Esplora) and Ark indexer HTTP clients, abstracted behind
//! async traits for deterministic testing.

use crate::wallet::WalletUtxo;
use anyhow::{anyhow, Context, Result};
use kormir::bitcoin::{OutPoint, Txid};
use serde::Deserialize;
use std::future::Future;
use std::pin::Pin;
use std::str::FromStr;
use std::time::Duration;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxStatus {
    pub confirmed: bool,
    pub block_height: Option<u32>,
    /// Confirmation block timestamp / MTP (unix seconds), used for BIP-68 time-based CSV.
    pub block_time: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutspendStatus {
    pub spent: bool,
    pub txid: Option<String>,
}

pub trait ChainClient: Send + Sync {
    fn tip_height(&self) -> BoxFuture<'_, u32>;
    /// Median Time Past (unix seconds) of the current chain tip, for BIP-68 time-based CSV.
    fn tip_mediantime(&self) -> BoxFuture<'_, u64>;
    fn get_utxos(&self, address: &str) -> BoxFuture<'_, Vec<WalletUtxo>>;
    fn tx_status(&self, txid: &str) -> BoxFuture<'_, Option<TxStatus>>;
    fn outspend(&self, txid: &str, vout: u32) -> BoxFuture<'_, OutspendStatus>;
    /// Amount and script (hex) of an output of a transaction; None when there is no such output.
    fn tx_output(&self, txid: &str, vout: u32) -> BoxFuture<'_, Option<(u64, String)>>;
    fn fee_rate_sat_vb(&self, target_blocks: u16) -> BoxFuture<'_, Option<f64>>;
    fn broadcast_tx(&self, tx_hex: &str) -> BoxFuture<'_, String>;
    fn broadcast_package(&self, parent_hex: &str, child_hex: &str) -> BoxFuture<'_, String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArkVtxoState {
    Unspent,
    SpentOffchain,
    OperatorUnreachable,
}

pub trait ArkIndexerClient: Send + Sync {
    fn check_vtxo(&self, indexer_url: &str, outpoint: &str) -> BoxFuture<'_, ArkVtxoState>;

    /// When the coin's batch expires (unix seconds), or None when the indexer does not say.
    fn batch_expiry(&self, _indexer_url: &str, _outpoint: &str) -> BoxFuture<'_, Option<u64>> {
        Box::pin(async { Ok(None) })
    }
}

pub struct EsploraClient {
    http: reqwest::Client,
    base_url: String,
}

impl EsploraClient {
    pub fn new(http: reqwest::Client, base_url: impl Into<String>) -> Self {
        Self { http, base_url: base_url.into().trim_end_matches('/').to_string() }
    }
}

#[derive(Deserialize)]
struct EsploraUtxo {
    txid: String,
    vout: u32,
    value: u64,
    status: EsploraStatus,
}

#[derive(Deserialize)]
struct EsploraStatus {
    confirmed: bool,
    block_height: Option<u32>,
    block_time: Option<u64>,
}

#[derive(Deserialize)]
struct EsploraBlock {
    mediantime: Option<u64>,
    timestamp: u64,
}

#[derive(Deserialize)]
struct EsploraOutspend {
    spent: bool,
    txid: Option<String>,
}

#[derive(Deserialize)]
struct EsploraTx {
    vout: Vec<EsploraTxOut>,
}

#[derive(Deserialize)]
struct EsploraTxOut {
    scriptpubkey: String,
    value: u64,
}

impl ChainClient for EsploraClient {
    fn tx_output(&self, txid: &str, vout: u32) -> BoxFuture<'_, Option<(u64, String)>> {
        let url = format!("{}/tx/{txid}", self.base_url);
        Box::pin(async move {
            let resp = self.http.get(&url).timeout(Duration::from_secs(10)).send().await?;
            let tx: EsploraTx = resp.error_for_status()?.json().await?;
            Ok(tx.vout.into_iter().nth(vout as usize).map(|o| (o.value, o.scriptpubkey)))
        })
    }

    fn tip_height(&self) -> BoxFuture<'_, u32> {
        Box::pin(async move {
            let url = format!("{}/blocks/tip/height", self.base_url);
            let text = self
                .http
                .get(&url)
                .timeout(Duration::from_secs(10))
                .send()
                .await?
                .error_for_status()?
                .text()
                .await?;
            text.trim().parse::<u32>().context("parse tip height")
        })
    }

    fn tip_mediantime(&self) -> BoxFuture<'_, u64> {
        Box::pin(async move {
            let url = format!("{}/blocks", self.base_url);
            let blocks: Vec<EsploraBlock> = self
                .http
                .get(&url)
                .timeout(Duration::from_secs(10))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            let tip = blocks.first().ok_or_else(|| anyhow!("empty /blocks response"))?;
            Ok(tip.mediantime.unwrap_or(tip.timestamp))
        })
    }

    fn get_utxos(&self, address: &str) -> BoxFuture<'_, Vec<WalletUtxo>> {
        let addr = address.to_string();
        Box::pin(async move {
            let url = format!("{}/address/{addr}/utxo", self.base_url);
            let rows: Vec<EsploraUtxo> = self
                .http
                .get(&url)
                .timeout(Duration::from_secs(10))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            let mut out = Vec::with_capacity(rows.len());
            for r in rows {
                let txid = Txid::from_str(&r.txid).context("parse utxo txid")?;
                out.push(WalletUtxo {
                    outpoint: OutPoint { txid, vout: r.vout },
                    value_sats: r.value,
                    confirmed: r.status.confirmed,
                    is_v3: false,
                });
            }
            Ok(out)
        })
    }

    fn tx_status(&self, txid: &str) -> BoxFuture<'_, Option<TxStatus>> {
        let txid = txid.to_string();
        Box::pin(async move {
            let url = format!("{}/tx/{txid}/status", self.base_url);
            let resp = self
                .http
                .get(&url)
                .timeout(Duration::from_secs(10))
                .send()
                .await?;
            if resp.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(None);
            }
            let st: EsploraStatus = resp.error_for_status()?.json().await?;
            Ok(Some(TxStatus {
                confirmed: st.confirmed,
                block_height: st.block_height,
                block_time: st.block_time,
            }))
        })
    }

    fn outspend(&self, txid: &str, vout: u32) -> BoxFuture<'_, OutspendStatus> {
        let txid = txid.to_string();
        Box::pin(async move {
            let url = format!("{}/tx/{txid}/outspend/{vout}", self.base_url);
            let resp = self
                .http
                .get(&url)
                .timeout(Duration::from_secs(10))
                .send()
                .await?;
            if resp.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(OutspendStatus { spent: false, txid: None });
            }
            let row: EsploraOutspend = resp.error_for_status()?.json().await?;
            Ok(OutspendStatus { spent: row.spent, txid: row.txid })
        })
    }

    fn fee_rate_sat_vb(&self, target_blocks: u16) -> BoxFuture<'_, Option<f64>> {
        Box::pin(async move {
            let url = format!("{}/fee-estimates", self.base_url);
            let Ok(resp) = self.http.get(&url).timeout(Duration::from_secs(10)).send().await else {
                return Ok(None);
            };
            let Ok(map) = resp.json::<std::collections::HashMap<String, f64>>().await else {
                return Ok(None);
            };
            Ok(map.get(&target_blocks.to_string()).copied().or_else(|| map.get("1").copied()))
        })
    }

    fn broadcast_tx(&self, tx_hex: &str) -> BoxFuture<'_, String> {
        let body = tx_hex.to_string();
        Box::pin(async move {
            let url = format!("{}/tx", self.base_url);
            let resp = self
                .http
                .post(&url)
                .timeout(Duration::from_secs(15))
                .body(body)
                .send()
                .await?;
            let status = resp.status();
            let text = resp.text().await?;
            if !status.is_success() {
                anyhow::bail!("broadcast_tx failed ({status}): {text}");
            }
            Ok(text.trim().to_string())
        })
    }

    fn broadcast_package(&self, parent_hex: &str, child_hex: &str) -> BoxFuture<'_, String> {
        let payload = serde_json::json!([parent_hex, child_hex]);
        Box::pin(async move {
            // No limit on unspendable outputs: Arkade makes one of a remainder below its minimum, and
            // Bitcoin Core refuses that by default. The app asks the same (mvp/web/src/exit-esplora.js).
            let url = format!("{}/txs/package?maxburnamount=21000000", self.base_url);
            let resp = self
                .http
                .post(&url)
                .timeout(Duration::from_secs(15))
                .json(&payload)
                .send()
                .await?;
            let status = resp.status();
            let text = resp.text().await?;
            if !status.is_success() {
                anyhow::bail!("broadcast_package failed ({status}): {text}");
            }
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(msg) = v.get("package_msg").and_then(|m| m.as_str()) {
                    if msg != "success" {
                        anyhow::bail!("package rejected: {text}");
                    }
                }
                if let Some(obj) = v.get("tx-results").and_then(|r| r.as_object()) {
                    if let Some(first_txid) = obj.keys().next() {
                        return Ok(first_txid.clone());
                    }
                }
            }
            Ok(text.trim().to_string())
        })
    }
}

pub struct HttpArkIndexer {
    http: reqwest::Client,
}

impl HttpArkIndexer {
    pub fn new(http: reqwest::Client) -> Self {
        Self { http }
    }
}

#[derive(Deserialize)]
struct ArkVtxosResp {
    #[serde(default)]
    vtxos: Vec<ArkVtxoItem>,
}

impl ArkVtxosResp {
    fn find(&self, outpoint: &str) -> Option<&ArkVtxoItem> {
        self.vtxos
            .iter()
            .find(|v| format!("{}:{}", v.outpoint.txid, v.outpoint.vout).eq_ignore_ascii_case(outpoint.trim()))
    }
}

#[derive(Deserialize)]
struct ArkVtxoItem {
    outpoint: ArkOutpoint,
    #[serde(default, alias = "isSpent")]
    is_spent: bool,
    #[serde(default, alias = "expiresAt")]
    expires_at: Option<String>,
}

/// The expiry on the wire is a string: a unix time, or on some networks a block height. Only a
/// time can be used here.
fn parse_expiry(raw: &str) -> Option<u64> {
    raw.trim().parse::<u64>().ok().filter(|t| *t >= 1_000_000_000)
}

#[derive(Deserialize)]
struct ArkOutpoint {
    txid: String,
    vout: u32,
}

impl ArkIndexerClient for HttpArkIndexer {
    /// Asks for this one coin. Asking by its script also returned every earlier coin of the same
    /// user and LP, up to 94 of them.
    fn check_vtxo(&self, indexer_url: &str, outpoint: &str) -> BoxFuture<'_, ArkVtxoState> {
        let url = format!("{}/v1/indexer/vtxos?outpoints={}", indexer_url.trim_end_matches('/'), outpoint.trim());
        let target = outpoint.to_string();
        Box::pin(async move {
            let resp = match self.http.get(&url).timeout(Duration::from_secs(5)).send().await {
                Ok(r) if r.status().is_success() => r,
                _ => return Ok(ArkVtxoState::OperatorUnreachable),
            };
            let Ok(body) = resp.json::<ArkVtxosResp>().await else {
                return Ok(ArkVtxoState::OperatorUnreachable);
            };
            Ok(match body.find(&target) {
                Some(v) if v.is_spent => ArkVtxoState::SpentOffchain,
                _ => ArkVtxoState::Unspent,
            })
        })
    }

    fn batch_expiry(&self, indexer_url: &str, outpoint: &str) -> BoxFuture<'_, Option<u64>> {
        let url = format!("{}/v1/indexer/vtxos?outpoints={}", indexer_url.trim_end_matches('/'), outpoint.trim());
        let target = outpoint.to_string();
        Box::pin(async move {
            let resp = self.http.get(&url).timeout(Duration::from_secs(5)).send().await?;
            let body: ArkVtxosResp = resp.error_for_status()?.json().await?;
            Ok(body.find(&target).and_then(|v| parse_expiry(v.expires_at.as_deref()?)))
        })
    }
}

pub fn parse_outpoint(s: &str) -> Result<OutPoint> {
    let (txid_s, vout_s) = s
        .split_once(':')
        .ok_or_else(|| anyhow!("outpoint {s:?} must be <txid>:<vout>"))?;
    let txid = Txid::from_str(txid_s.trim()).context("invalid outpoint txid")?;
    let vout = vout_s.trim().parse::<u32>().context("invalid outpoint vout")?;
    Ok(OutPoint { txid, vout })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_expiry_the_indexer_sends() {
        let body = r#"{"vtxos":[{"outpoint":{"txid":"aa","vout":0},"isSpent":false,"expiresAt":"1798000000"},
            {"outpoint":{"txid":"bb","vout":1},"expiresAt":null},{"outpoint":{"txid":"cc","vout":1}}],"page":null}"#;
        let r: ArkVtxosResp = serde_json::from_str(body).unwrap();
        assert_eq!(r.vtxos[0].expires_at.as_deref().and_then(parse_expiry), Some(1_798_000_000));
        assert!(r.vtxos[1].expires_at.is_none() && r.vtxos[2].expires_at.is_none());
        assert_eq!(parse_expiry("3456789"), None, "a block height is no time");
        assert_eq!(parse_expiry("0"), None);
    }

    /// One HTTP answer per entry; returns the base url and the request lines it got.
    fn indexer(answers: Vec<(&'static str, &'static str)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut asked = Vec::new();
            for (status, body) in answers {
                let (mut conn, _) = listener.accept().unwrap();
                let mut lines = BufReader::new(conn.try_clone().unwrap()).lines().map(|l| l.unwrap());
                asked.push(lines.next().unwrap());
                lines.find(|l| l.is_empty());
                let len = body.len();
                write!(conn, "HTTP/1.1 {status}\r\ncontent-length: {len}\r\nconnection: close\r\n\r\n{body}").unwrap();
            }
            asked
        });
        (url, server)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn asks_the_indexer_for_the_one_coin() {
        let (url, server) = indexer(vec![
            ("200 OK", r#"{"vtxos":[{"outpoint":{"txid":"aa","vout":0},"isSpent":true}],"page":null}"#),
            ("200 OK", r#"{"vtxos":[{"outpoint":{"txid":"aa","vout":0},"isSpent":false}],"page":null}"#),
            ("200 OK", r#"{"vtxos":[{"outpoint":{"txid":"aa","vout":1},"isSpent":true}],"page":null}"#),
            ("200 OK", r#"{"vtxos":[],"page":null}"#),
            ("429 Too Many Requests", "error code: 1015"),
            ("200 OK", "not json"),
        ]);
        let client = HttpArkIndexer::new(reqwest::Client::new());
        let mut got = Vec::new();
        for _ in 0..6 {
            got.push(client.check_vtxo(&url, "aa:0").await.unwrap());
        }
        use ArkVtxoState::*;
        assert_eq!(got, [SpentOffchain, Unspent, Unspent, Unspent, OperatorUnreachable, OperatorUnreachable]);
        assert_eq!(server.join().unwrap()[0], "GET /v1/indexer/vtxos?outpoints=aa:0 HTTP/1.1");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_package_goes_out_without_a_limit_on_unspendable_outputs() {
        let (url, server) = indexer(vec![
            ("200 OK", r#"{"package_msg":"success","tx-results":{"w1":{"txid":"t1"}}}"#),
            ("400 Bad Request", "submitpackage RPC error"),
        ]);
        let client = EsploraClient::new(reqwest::Client::new(), url);
        assert_eq!(client.broadcast_package("aa", "bb").await.unwrap(), "w1");
        assert!(client.broadcast_package("aa", "bb").await.is_err());
        assert_eq!(server.join().unwrap()[0], "POST /txs/package?maxburnamount=21000000 HTTP/1.1");
    }
}
