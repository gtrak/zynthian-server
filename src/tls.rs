//! HTTPS listener: a `topcoat::router::Listener` that wraps TCP in TLS.
//!
//! Why: the browser needs a *secure context* for `AudioWorklet` and for the
//! output-device picker (`AudioContext.setSinkId` + `enumerateDevices`), both
//! of which are unavailable on plain http://<lan-ip>.  We serve the same
//! router over HTTP (8088) and HTTPS (8443).

use std::io;
use std::net::SocketAddr;
use std::sync::Arc;

use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::TlsAcceptor;
use topcoat::router::Listener;

pub struct TlsListener {
    inner: TcpListener,
    acceptor: TlsAcceptor,
}

impl TlsListener {
    pub fn new(inner: TcpListener, cert_pem: &[u8], key_pem: &[u8]) -> io::Result<Self> {
        let certs: Vec<CertificateDer<'static>> =
            rustls_pemfile::certs(&mut &cert_pem[..]).collect::<Result<_, _>>()?;
        let key: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut &key_pem[..])?
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "no private key in PEM"))?;
        let mut cfg = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Self {
            inner,
            acceptor: TlsAcceptor::from(Arc::new(cfg)),
        })
    }
}

impl Listener for TlsListener {
    type Io = tokio_rustls::server::TlsStream<TcpStream>;

    async fn accept(&mut self) -> io::Result<(Self::Io, Option<SocketAddr>)> {
        // A failed TLS handshake (bad cert warning, plain http client, probe)
        // must never abort the accept loop - skip the connection and wait for
        // the next one.
        loop {
            let (tcp, addr) = self.inner.accept().await?;
            match self.acceptor.accept(tcp).await {
                Ok(tls) => return Ok((tls, Some(addr))),
                Err(e) => {
                    eprintln!("tls handshake from {addr}: {e}");
                    continue;
                }
            }
        }
    }

    fn tcp_addr(&self) -> Option<SocketAddr> {
        self.inner.local_addr().ok()
    }
}
