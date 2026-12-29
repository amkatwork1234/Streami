use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::bail;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::http;
use crate::state::{lock, AppState};

const ADDON_FORMAT: u32 = 1;
const MAX_ADDON_BYTES: usize = 2 * 1024 * 1024;
const MAX_ADDON_CODE_BYTES: usize = 1536 * 1024;
const MAX_ADDON_REQUEST_BYTES: usize = 1024 * 1024;
const MAX_ADDON_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const ADDON_EXTENSION: &str = "streami-addon";

fn default_addon_format() -> u32 {
  ADDON_FORMAT
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonPermissions {
  #[serde(default)]
  pub network: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonSettingOption {
  pub value: String,
  pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonSetting {
  pub key: String,
  pub label: String,
  #[serde(rename = "type")]
  pub kind: String,
  #[serde(default)]
  pub default: Value,
  #[serde(default)]
  pub options: Vec<AddonSettingOption>,
  #[serde(default)]
  pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonPackage {
  #[serde(default = "default_addon_format")]
  pub format: u32,
  pub id: String,
  pub name: String,
  #[serde(default)]
  pub version: String,
  #[serde(default)]
  pub description: String,
  #[serde(default)]
  pub author: String,
  #[serde(default)]
  pub hooks: Vec<String>,
  #[serde(default)]
  pub permissions: AddonPermissions,
  #[serde(default)]
  pub settings: Vec<AddonSetting>,
  #[serde(default)]
  pub code: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonInfo {
  pub id: String,
  pub name: String,
  pub version: String,
  pub description: String,
  pub author: String,
  pub hooks: Vec<String>,
  pub permissions: AddonPermissions,
  pub settings: Vec<AddonSetting>,
  pub enabled: bool,
}

fn addons_dir(state: &AppState) -> PathBuf {
  state.data_dir.join("addons")
}

fn addon_path(state: &AppState, id: &str) -> PathBuf {
  addons_dir(state).join(format!("{id}.{ADDON_EXTENSION}"))
}

fn validate_id(id: &str) -> Result<(), String> {
  if id.is_empty()
    || id.len() > 64
    || !id
      .chars()
      .all(|character| character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-' || character == '_')
  {
    return Err("The addon id is not valid.".to_string());
  }
  Ok(())
}

fn valid_host_pattern(pattern: &str) -> bool {
  if pattern.is_empty() || pattern.len() > 253 {
    return false;
  }
  let host = pattern.strip_prefix("*.").unwrap_or(pattern);
  if host.is_empty() || host.starts_with('.') || host.ends_with('.') || host.contains("..") {
    return false;
  }
  host
    .chars()
    .all(|character| character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-' || character == '.')
}

fn validate_package(package: &AddonPackage) -> Result<(), String> {
  validate_id(&package.id)?;
  if package.format != ADDON_FORMAT {
    return Err("This addon format is not supported.".to_string());
  }
  if package.name.trim().is_empty() || package.name.len() > 120 {
    return Err("The addon name is not valid.".to_string());
  }
  if package.code.trim().is_empty() {
    return Err("The addon has no code.".to_string());
  }
  if package.code.len() > MAX_ADDON_CODE_BYTES {
    return Err("The addon code is too large.".to_string());
  }
  for hook in &package.hooks {
    if hook != "subtitle:transform" {
      return Err(format!("Unsupported addon hook: {hook}"));
    }
  }
  for host in &package.permissions.network {
    if !valid_host_pattern(host) {
      return Err(format!("Invalid addon network permission: {host}"));
    }
  }
  let mut setting_keys = std::collections::HashSet::new();
  for setting in &package.settings {
    if setting.key.is_empty()
      || setting.key.len() > 64
      || !setting
        .key
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-')
    {
      return Err("An addon setting key is not valid.".to_string());
    }
    if !setting_keys.insert(setting.key.as_str()) {
      return Err(format!("Duplicate addon setting key: {}", setting.key));
    }
    if setting.label.trim().is_empty() || setting.label.len() > 120 {
      return Err(format!("The addon setting label is not valid: {}", setting.key));
    }
    if !matches!(setting.kind.as_str(), "select" | "toggle" | "text") {
      return Err(format!("Unsupported addon setting type: {}", setting.kind));
    }
    if setting.kind == "select" && setting.options.is_empty() {
      return Err(format!("Addon setting {} has no options.", setting.key));
    }
  }
  Ok(())
}

fn read_package(path: &Path) -> anyhow::Result<AddonPackage> {
  let metadata = std::fs::metadata(path)?;
  if metadata.len() > MAX_ADDON_BYTES as u64 {
    bail!("This addon file is too large.");
  }
  let bytes = std::fs::read(path)?;
  let package: AddonPackage = serde_json::from_slice(&bytes)?;
  Ok(package)
}

fn info_for(package: &AddonPackage, enabled: bool) -> AddonInfo {
  AddonInfo {
    id: package.id.clone(),
    name: package.name.clone(),
    version: package.version.clone(),
    description: package.description.clone(),
    author: package.author.clone(),
    hooks: package.hooks.clone(),
    permissions: package.permissions.clone(),
    settings: package.settings.clone(),
    enabled,
  }
}

fn list_inner(state: &AppState) -> Vec<AddonInfo> {
  let enabled = lock(&state.settings).enabled_addons.clone();
  let Ok(entries) = std::fs::read_dir(addons_dir(state)) else {
    return Vec::new();
  };
  let mut items = Vec::new();
  for entry in entries.flatten() {
    let path = entry.path();
    if path.extension().and_then(|value| value.to_str()) != Some(ADDON_EXTENSION) {
      continue;
    }
    match read_package(&path) {
      Ok(package) => {
        if validate_package(&package).is_ok() {
          items.push(info_for(&package, enabled.iter().any(|id| id == &package.id)));
        }
      }
      Err(error) => eprintln!("[streami] skipping addon {}: {error}", path.display()),
    }
  }
  items.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
  items
}

pub fn list(state: &AppState) -> Vec<AddonInfo> {
  list_inner(state)
}

pub fn read(state: &AppState, id: &str) -> Result<AddonPackage, String> {
  validate_id(id)?;
  let path = addon_path(state, id);
  let package = read_package(&path).map_err(|error| format!("Could not read this addon: {error}"))?;
  validate_package(&package)?;
  Ok(package)
}

pub async fn install(app: &AppHandle, state: Arc<AppState>) -> Result<Value, String> {
  let (sender, receiver) = tokio::sync::oneshot::channel();
  app
    .dialog()
    .file()
    .add_filter("Streami addon", &[ADDON_EXTENSION])
    .pick_file(move |file_path| {
      let _ = sender.send(file_path);
    });
  let Some(file_path) = receiver.await.map_err(|error| error.to_string())? else {
    return Ok(json!({ "canceled": true }));
  };
  let path = file_path.into_path().map_err(|error| error.to_string())?;
  let metadata = std::fs::metadata(&path).map_err(|error| error.to_string())?;
  if metadata.len() > MAX_ADDON_BYTES as u64 {
    return Err("This addon file is too large.".to_string());
  }
  let bytes = std::fs::read(&path).map_err(|error| error.to_string())?;
  let package: AddonPackage = serde_json::from_slice(&bytes)
    .map_err(|error| format!("This is not a valid Streami addon: {error}"))?;
  validate_package(&package)?;
  let dir = addons_dir(&state);
  std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
  let target = dir.join(format!("{}.{ADDON_EXTENSION}", package.id));
  std::fs::write(&target, &bytes).map_err(|error| error.to_string())?;
  let enabled = lock(&state.settings)
    .enabled_addons
    .iter()
    .any(|id| id.as_str() == package.id.as_str());
  Ok(json!({
    "canceled": false,
    "addon": info_for(&package, enabled),
  }))
}

pub fn remove(state: &AppState, id: &str) -> Result<Vec<AddonInfo>, String> {
  validate_id(id)?;
  let path = addon_path(state, id);
  if path.exists() {
    std::fs::remove_file(&path).map_err(|error| error.to_string())?;
  }
  {
    let mut settings = lock(&state.settings);
    settings.enabled_addons.retain(|item| item.as_str() != id);
    settings.save(&state.data_dir).map_err(|error| error.to_string())?;
  }
  Ok(list_inner(state))
}

pub fn set_enabled(state: &AppState, id: &str, enabled: bool) -> Result<Vec<AddonInfo>, String> {
  validate_id(id)?;
  if !addon_path(state, id).exists() {
    return Err("That addon is not installed.".to_string());
  }
  {
    let mut settings = lock(&state.settings);
    if enabled {
      if !settings.enabled_addons.iter().any(|item| item.as_str() == id) {
        settings.enabled_addons.push(id.to_string());
      }
    } else {
      settings.enabled_addons.retain(|item| item.as_str() != id);
    }
    settings.save(&state.data_dir).map_err(|error| error.to_string())?;
  }
  Ok(list_inner(state))
}

fn host_allowed(host: &str, patterns: &[String]) -> bool {
  let host = host.to_ascii_lowercase();
  patterns.iter().any(|pattern| {
    let pattern = pattern.to_ascii_lowercase();
    if let Some(suffix) = pattern.strip_prefix("*.") {
      host == suffix || host.ends_with(&format!(".{suffix}"))
    } else {
      host == pattern
    }
  })
}

pub async fn fetch(
  state: &AppState,
  addon_id: &str,
  url: &str,
  method: &str,
  headers: Option<Value>,
  body: Option<String>,
) -> Result<Value, String> {
  validate_id(addon_id)?;
  let package = read_package(&addon_path(state, addon_id))
    .map_err(|error| format!("Could not read this addon: {error}"))?;
  validate_package(&package)?;
  let parsed = url::Url::parse(url).map_err(|_| "That addon URL is not valid.".to_string())?;
  if parsed.scheme() != "https" {
    return Err("Addons can only contact HTTPS URLs.".to_string());
  }
  let host = parsed
    .host_str()
    .ok_or_else(|| "That addon URL has no host.".to_string())?
    .to_string();
  if !host_allowed(&host, &package.permissions.network) {
    return Err(format!("This addon is not allowed to contact {host}."));
  }
  let method = reqwest::Method::from_bytes(method.to_ascii_uppercase().as_bytes())
    .map_err(|_| "Unsupported request method.".to_string())?;
  if method != reqwest::Method::GET
    && method != reqwest::Method::POST
    && method != reqwest::Method::PUT
    && method != reqwest::Method::PATCH
    && method != reqwest::Method::DELETE
    && method != reqwest::Method::HEAD
  {
    return Err("Unsupported request method.".to_string());
  }
  let client = http::client_builder(Duration::from_secs(20))
    .redirect(reqwest::redirect::Policy::none())
    .build()
    .map_err(|error| error.to_string())?;
  let mut request = client.request(method.clone(), parsed);
  if let Some(headers) = headers.and_then(|value| value.as_object().cloned()) {
    for (name, value) in headers {
      let lower = name.to_ascii_lowercase();
      if !matches!(
        lower.as_str(),
        "accept" | "content-type" | "authorization" | "x-api-key" | "x-goog-api-key" | "user-agent"
      ) {
        continue;
      }
      let Some(value) = value.as_str() else {
        continue;
      };
      if value.contains('\n') || value.contains('\r') {
        continue;
      }
      request = request.header(lower.as_str(), value);
    }
  }
  if method != reqwest::Method::GET && method != reqwest::Method::HEAD {
    if let Some(body) = body {
      if body.len() > MAX_ADDON_REQUEST_BYTES {
        return Err("The addon request is too large.".to_string());
      }
      request = request.body(body);
    }
  }
  let response = request
    .send()
    .await
    .map_err(|error| format!("Could not reach {host}: {error}"))?;
  let status = response.status();
  if let Some(length) = response.content_length() {
    if length > MAX_ADDON_RESPONSE_BYTES as u64 {
      return Err("The addon response is too large.".to_string());
    }
  }
  let bytes = response.bytes().await.map_err(|error| error.to_string())?;
  if bytes.len() > MAX_ADDON_RESPONSE_BYTES {
    return Err("The addon response is too large.".to_string());
  }
  let body = String::from_utf8_lossy(&bytes).to_string();
  Ok(json!({
    "status": status.as_u16(),
    "ok": status.is_success(),
    "body": body,
  }))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn validates_bundled_translation_addon() {
    let raw = include_str!("../../addons/dist/subtitle-translate.streami-addon");
    let package: AddonPackage = serde_json::from_str(raw).expect("addon json");
    validate_package(&package).expect("valid addon");
    assert_eq!(package.id, "subtitle-translate");
    assert_eq!(package.settings.len(), 3);
    assert_eq!(package.settings[0].key, "targetLanguage");
  }
}
