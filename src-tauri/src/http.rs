use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rustls::RootCertStore;
use serde_json::Value;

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

struct CacheEntry {
  stored_at: Instant,
  value: Value,
}

pub struct TtlCache {
  ttl: Duration,
  max_entries: usize,
  entries: Mutex<HashMap<String, CacheEntry>>,
}

impl TtlCache {
  pub fn new(ttl: Duration, max_entries: usize) -> Self {
    Self {
      ttl,
      max_entries: max_entries.max(1),
      entries: Mutex::new(HashMap::new()),
    }
  }

  pub fn get(&self, key: &str) -> Option<Value> {
    let mut entries = self
      .entries
      .lock()
      .unwrap_or_else(|error| error.into_inner());
    let expired = entries
      .get(key)
      .map(|entry| entry.stored_at.elapsed() >= self.ttl)
      .unwrap_or(false);
    if expired {
      entries.remove(key);
      return None;
    }
    entries.get(key).map(|entry| entry.value.clone())
  }

  pub fn insert(&self, key: String, value: Value) {
    let mut entries = self
      .entries
      .lock()
      .unwrap_or_else(|error| error.into_inner());
    if entries.len() >= self.max_entries && !entries.contains_key(&key) {
      entries.retain(|_, entry| entry.stored_at.elapsed() < self.ttl);
      if entries.len() >= self.max_entries {
        if let Some(oldest) = entries
          .iter()
          .min_by_key(|(_, entry)| entry.stored_at)
          .map(|(key, _)| key.clone())
        {
          entries.remove(&oldest);
        }
      }
    }
    entries.insert(
      key,
      CacheEntry {
        stored_at: Instant::now(),
        value,
      },
    );
  }

  pub fn clear(&self) {
    self
      .entries
      .lock()
      .unwrap_or_else(|error| error.into_inner())
      .clear();
  }

  pub fn len(&self) -> usize {
    self
      .entries
      .lock()
      .unwrap_or_else(|error| error.into_inner())
      .len()
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn ttl_cache_returns_values_until_expired() {
    let cache = TtlCache::new(Duration::from_millis(30), 4);
    cache.insert("key".to_string(), json!({ "value": 1 }));
    assert_eq!(cache.get("key"), Some(json!({ "value": 1 })));
    std::thread::sleep(Duration::from_millis(45));
    assert_eq!(cache.get("key"), None);
    assert_eq!(cache.len(), 0);
  }

  #[test]
  fn ttl_cache_evicts_oldest_entry_when_full() {
    let cache = TtlCache::new(Duration::from_secs(60), 2);
    cache.insert("first".to_string(), json!(1));
    std::thread::sleep(Duration::from_millis(2));
    cache.insert("second".to_string(), json!(2));
    std::thread::sleep(Duration::from_millis(2));
    cache.insert("third".to_string(), json!(3));
    assert_eq!(cache.get("first"), None);
    assert_eq!(cache.get("second"), Some(json!(2)));
    assert_eq!(cache.get("third"), Some(json!(3)));
    assert_eq!(cache.len(), 2);
  }

  #[test]
  fn ttl_cache_clear_removes_entries() {
    let cache = TtlCache::new(Duration::from_secs(60), 4);
    cache.insert("key".to_string(), json!(true));
    cache.clear();
    assert_eq!(cache.get("key"), None);
    assert_eq!(cache.len(), 0);
  }
}
