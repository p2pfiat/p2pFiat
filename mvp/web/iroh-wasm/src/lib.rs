//! iroh for p2pFiat, compiled to WebAssembly and used by both the web app and the LP (Node).
//!
//! Relay only, on purpose: the endpoint has no IP transports and no address lookup, so it never
//! learns, sends or publishes an IP address. Peers only see each other's endpoint id and relay URL;
//! the relay sees both IPs. Each request is one bidirectional QUIC stream: the request bytes, then
//! the response bytes. What goes over it is a NIP-17 gift wrap, signed and encrypted as on Nostr.
use std::{cell::RefCell, collections::HashMap, rc::Rc, str::FromStr};

use iroh::{
    endpoint::{presets, Connection},
    Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, RelayUrl,
};
use js_sys::{Function, Promise, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{future_to_promise, spawn_local, JsFuture};

/// Protocol name both sides must speak.
pub const ALPN: &[u8] = b"p2pfiat/rpc/1";
/// Largest request or response accepted on a stream.
pub const MAX_MESSAGE_BYTES: usize = 1_000_000;

fn js_err(e: impl std::fmt::Display) -> JsValue {
    JsError::new(&e.to_string()).into()
}

#[wasm_bindgen]
pub struct IrohRpc {
    ep: Endpoint,
    conns: Rc<RefCell<HashMap<String, Connection>>>,
}

/// Bind a relay-only endpoint with a fresh key. `relay_urls` empty means iroh's public relays.
#[wasm_bindgen(js_name = bindIrohRpc)]
pub async fn bind_iroh_rpc(relay_urls: Vec<String>) -> Result<IrohRpc, JsValue> {
    let relay_mode = if relay_urls.is_empty() {
        RelayMode::Default
    } else {
        let urls = relay_urls
            .iter()
            .map(|u| RelayUrl::from_str(u).map_err(js_err))
            .collect::<Result<Vec<_>, _>>()?;
        RelayMode::Custom(RelayMap::from_iter(urls))
    };
    // Minimal: ring crypto, no address lookup (nothing is published). In WebAssembly iroh has no
    // IP transports at all, so the relay is the only path.
    let ep = Endpoint::builder(presets::Minimal)
        .relay_mode(relay_mode)
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await
        .map_err(js_err)?;
    Ok(IrohRpc { ep, conns: Rc::new(RefCell::new(HashMap::new())) })
}

#[wasm_bindgen]
impl IrohRpc {
    /// This endpoint's id (its public key).
    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.ep.id().to_string()
    }

    /// The home relay, once connected to one.
    #[wasm_bindgen(js_name = relayUrl)]
    pub fn relay_url(&self) -> Option<String> {
        self.ep.addr().relay_urls().next().map(|u| u.to_string())
    }

    /// The IP addresses this endpoint would share with peers: always empty (relay only).
    #[wasm_bindgen(js_name = sharedIpAddrs)]
    pub fn shared_ip_addrs(&self) -> Vec<String> {
        self.ep.addr().ip_addrs().map(|a| a.to_string()).collect()
    }

    /// Resolves once connected to a home relay.
    pub fn online(&self) -> Promise {
        let ep = self.ep.clone();
        future_to_promise(async move {
            ep.online().await;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Send `body` to `endpoint_id` through `relay_url` and resolve with the reply.
    pub fn request(&self, endpoint_id: String, relay_url: String, body: Vec<u8>) -> Promise {
        let ep = self.ep.clone();
        let conns = self.conns.clone();
        future_to_promise(async move {
            let id = EndpointId::from_str(&endpoint_id).map_err(js_err)?;
            let relay = RelayUrl::from_str(&relay_url).map_err(js_err)?;
            let key = format!("{endpoint_id}@{relay_url}");
            let mut attempt = 0;
            loop {
                attempt += 1;
                let cached = conns.borrow().get(&key).cloned();
                let conn = match cached {
                    Some(c) if c.close_reason().is_none() => c,
                    _ => {
                        let addr = EndpointAddr::new(id).with_relay_url(relay.clone());
                        let c = ep.connect(addr, ALPN).await.map_err(js_err)?;
                        conns.borrow_mut().insert(key.clone(), c.clone());
                        c
                    }
                };
                let res: Result<Vec<u8>, String> = async {
                    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
                    send.write_all(&body).await.map_err(|e| e.to_string())?;
                    send.finish().map_err(|e| e.to_string())?;
                    recv.read_to_end(MAX_MESSAGE_BYTES).await.map_err(|e| e.to_string())
                }
                .await;
                match res {
                    Ok(bytes) => return Ok(Uint8Array::from(bytes.as_slice()).into()),
                    Err(e) => {
                        conns.borrow_mut().remove(&key);
                        if attempt >= 2 {
                            return Err(js_err(e));
                        }
                    }
                }
            }
        })
    }

    /// Answer incoming requests: `handler(requestBytes, remoteId)` returns a Promise of reply bytes.
    pub fn serve(&self, handler: Function) {
        let ep = self.ep.clone();
        spawn_local(async move {
            while let Some(incoming) = ep.accept().await {
                let handler = handler.clone();
                spawn_local(async move {
                    let Ok(conn) = (async { incoming.accept()?.await }).await else {
                        return;
                    };
                    let remote = conn.remote_id().to_string();
                    while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                        let handler = handler.clone();
                        let remote = remote.clone();
                        spawn_local(async move {
                            let Ok(req) = recv.read_to_end(MAX_MESSAGE_BYTES).await else {
                                return;
                            };
                            let arg = Uint8Array::from(req.as_slice());
                            let Ok(ret) = handler.call2(&JsValue::NULL, &arg, &JsValue::from_str(&remote)) else {
                                return;
                            };
                            let Ok(reply) = JsFuture::from(Promise::resolve(&ret)).await else {
                                let _ = send.finish();
                                return;
                            };
                            if let Some(bytes) = reply.dyn_ref::<Uint8Array>() {
                                let bytes = bytes.to_vec();
                                if bytes.len() <= MAX_MESSAGE_BYTES {
                                    let _ = send.write_all(&bytes).await;
                                }
                            }
                            let _ = send.finish();
                        });
                    }
                });
            }
        });
    }

    /// Close all connections and the endpoint.
    pub fn close(&self) -> Promise {
        let ep = self.ep.clone();
        self.conns.borrow_mut().clear();
        future_to_promise(async move {
            ep.close().await;
            Ok(JsValue::UNDEFINED)
        })
    }
}
