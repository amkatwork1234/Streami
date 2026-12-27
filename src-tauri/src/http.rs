use std::sync::Arc;
use std::time::Duration;

use rustls::RootCertStore;

pub fn client_builder(timeout: Duration) -> reqwest::ClientBuilder {
  let mut roots = RootCertStore::empty();
  roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
  let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
  let config = rustls::ClientConfig::builder_with_provider(provider)
    .with_safe_default_protocol_versions()
    .map(|builder| builder.with_root_certificates(roots).with_no_client_auth());
  let builder = reqwest::Client::builder().timeout(timeout);
  match config {
    Ok(config) => builder.tls_backend_preconfigured(config),
    Err(_) => builder,
  }
}
