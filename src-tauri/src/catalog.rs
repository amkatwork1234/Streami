use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::http::TtlCache;

const CINEMETA_BASE: &str = "https://v3-cinemeta.strem.io";
const TORRENTIO_BASE: &str = "https://torrentio.strem.fun";
const RESPONSE_CACHE_TTL: Duration = Duration::from_secs(300);
const RESPONSE_CACHE_MAX_ENTRIES: usize = 256;

pub(crate) fn cinemeta_base() -> String {
  std::env::var("STREAMI_CINEMETA_BASE").unwrap_or_else(|_| CINEMETA_BASE.to_string())
}

fn torrentio_base() -> String {
  std::env::var("STREAMI_TORRENTIO_BASE").unwrap_or_else(|_| TORRENTIO_BASE.to_string())
}
const MAX_OPTIONS: usize = 300;
const CATALOG_PAGE_SIZE: usize = 50;

#[derive(Debug, Deserialize)]
pub struct CatalogPageOptions {
  pub skip: Option<u32>,
}

fn client() -> &'static reqwest::Client {
  static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
  CLIENT.get_or_init(|| {
    crate::http::client_builder(Duration::from_secs(20))
      .build()
      .unwrap_or_else(|_| reqwest::Client::new())
  })
}

pub(crate) fn response_cache() -> &'static TtlCache {
  static CACHE: OnceLock<TtlCache> = OnceLock::new();
  CACHE.get_or_init(|| TtlCache::new(RESPONSE_CACHE_TTL, RESPONSE_CACHE_MAX_ENTRIES))
}

pub fn clear_response_cache() {
  response_cache().clear();
}

pub(crate) async fn fetch_json(url: &str) -> Result<Value, String> {
  if let Some(value) = response_cache().get(url) {
    return Ok(value);
  }
  let response = client()
    .get(url)
    .header("accept", "application/json")
    .header("user-agent", "Streami/1.0")
    .send()
    .await
    .map_err(|error| {
      if error.is_timeout() {
        "The service took too long to answer. Check your connection and try again.".to_string()
      } else {
        format!("Could not reach the catalog service: {error}")
      }
    })?;
  let status = response.status();
  if !status.is_success() {
    return Err(format!("The service answered with HTTP {}.", status.as_u16()));
  }
  let value = response
    .json::<Value>()
    .await
    .map_err(|error| format!("The catalog service sent an invalid response: {error}"))?;
  response_cache().insert(url.to_string(), value.clone());
  Ok(value)
}

pub(crate) fn encode_component(value: &str) -> String {
  percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

pub(crate) fn is_imdb_id(value: &str) -> bool {
  static RE: OnceLock<Regex> = OnceLock::new();
  RE.get_or_init(|| Regex::new(r"^tt\d{5,}$").unwrap()).is_match(value)
}

fn is_episode_id(value: &str) -> bool {
  static RE: OnceLock<Regex> = OnceLock::new();
  RE.get_or_init(|| Regex::new(r"^tt\d{5,}:\d+:\d+$").unwrap()).is_match(value)
}

fn is_video_id(value: &str) -> bool {
  static RE: OnceLock<Regex> = OnceLock::new();
  RE.get_or_init(|| Regex::new(r"^tt\d{5,}(:\d+:\d+)?$").unwrap()).is_match(value)
}

fn is_info_hash(value: &str) -> bool {
  static RE: OnceLock<Regex> = OnceLock::new();
  RE.get_or_init(|| Regex::new(r"^[a-f0-9]{40}$").unwrap()).is_match(value)
}

fn require_media_type(value: &str) -> Result<&str, String> {
  match value {
    "movie" | "series" => Ok(value),
    _ => Err("That media type is not valid.".to_string()),
  }
}

fn require_catalog_id(value: &str) -> Result<(), String> {
  match value {
    "top" | "imdbRating" => Ok(()),
    _ => Err("That catalog does not exist.".to_string()),
  }
}

pub(crate) fn require_genre(value: &str) -> Result<String, String> {
  let genre: String = value.trim().chars().take(40).collect();
  if genre.is_empty() {
    return Ok(genre);
  }
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"(?i)^[a-z0-9 &+.-]+$").unwrap());
  if !re.is_match(&genre) {
    return Err("That genre is not valid.".to_string());
  }
  Ok(genre)
}

fn require_imdb_id(value: &str) -> Result<String, String> {
  if !is_imdb_id(value) {
    return Err("That movie id is not valid.".to_string());
  }
  Ok(value.to_string())
}

fn require_video_id(value: &str) -> Result<String, String> {
  if !is_video_id(value) {
    return Err("That video id is not valid.".to_string());
  }
  Ok(value.to_string())
}

fn value_to_string(value: Option<&Value>) -> Option<String> {
  match value? {
    Value::String(text) if !text.is_empty() => Some(text.clone()),
    Value::Number(number) => Some(number.to_string()),
    _ => None,
  }
}

fn normalize_list_meta(meta: &Value) -> Option<Value> {
  let id = meta
    .get("imdb_id")
    .and_then(Value::as_str)
    .or_else(|| meta.get("id").and_then(Value::as_str))
    .unwrap_or("");
  if !is_imdb_id(id) {
    return None;
  }
  let kind = if meta.get("type").and_then(Value::as_str) == Some("series") {
    "series"
  } else {
    "movie"
  };
  let name = meta.get("name").and_then(Value::as_str).unwrap_or("Untitled");
  let year = meta
    .get("releaseInfo")
    .and_then(Value::as_str)
    .or_else(|| meta.get("year").and_then(Value::as_str))
    .unwrap_or("");
  let poster = meta.get("poster").and_then(Value::as_str);
  let rating = value_to_string(meta.get("imdbRating"));
  Some(json!({
    "id": id,
    "type": kind,
    "name": name,
    "year": year,
    "poster": poster,
    "rating": rating,
  }))
}

fn normalize_videos(videos: Option<&Value>) -> Vec<Value> {
  let Some(array) = videos.and_then(Value::as_array) else {
    return Vec::new();
  };
  let mut result: Vec<(i64, i64, Value)> = Vec::new();
  for video in array {
    let id = video.get("id").and_then(Value::as_str).unwrap_or("");
    if !is_episode_id(id) {
      continue;
    }
    let Some(season) = video.get("season").and_then(Value::as_i64) else {
      continue;
    };
    let episode = video
      .get("episode")
      .and_then(Value::as_i64)
      .or_else(|| video.get("number").and_then(Value::as_i64));
    let Some(episode) = episode else {
      continue;
    };
    let name = video
      .get("name")
      .and_then(Value::as_str)
      .map(|value| value.to_string())
      .unwrap_or_else(|| format!("Episode {episode}"));
    let released = video
      .get("released")
      .and_then(Value::as_str)
      .or_else(|| video.get("firstAired").and_then(Value::as_str))
      .unwrap_or("");
    result.push((
      season,
      episode,
      json!({
        "id": id,
        "season": season,
        "episode": episode,
        "name": name,
        "released": released,
      }),
    ));
  }
  result.sort_by(|left, right| left.0.cmp(&right.0).then(left.1.cmp(&right.1)));
  result.into_iter().map(|(_, _, value)| value).collect()
}

fn catalog_url(media_type: &str, catalog_id: &str, genre: &str, search: &str, skip: u32) -> String {
  let mut extras = Vec::new();
  if !genre.is_empty() {
    extras.push(format!("genre={}", encode_component(genre)));
  }
  if !search.is_empty() {
    extras.push(format!("search={}", encode_component(search)));
  }
  if skip > 0 {
    extras.push(format!("skip={skip}"));
  }
  let suffix = if extras.is_empty() {
    String::new()
  } else {
    format!("/{}", extras.join("&"))
  };
  format!("{}/catalog/{media_type}/{catalog_id}{suffix}.json", cinemeta_base())
}

pub async fn list_page(
  media_type: &str,
  catalog_id: &str,
  genre: &str,
  skip: u32,
) -> Result<Value, String> {
  let media_type = require_media_type(media_type)?;
  require_catalog_id(catalog_id)?;
  let genre = require_genre(genre)?;
  let payload = fetch_json(&catalog_url(media_type, catalog_id, &genre, "", skip)).await?;
  let metas = payload
    .get("metas")
    .and_then(Value::as_array)
    .cloned()
    .unwrap_or_default();
  let items: Vec<Value> = metas.iter().filter_map(normalize_list_meta).collect();
  let has_more = payload
    .get("hasMore")
    .and_then(Value::as_bool)
    .unwrap_or(metas.len() >= CATALOG_PAGE_SIZE);
  let next_skip = skip + metas.len() as u32;
  Ok(json!({
    "items": items,
    "hasMore": has_more,
    "nextSkip": next_skip,
  }))
}

pub async fn list(media_type: &str, catalog_id: &str, genre: &str) -> Result<Value, String> {
  let page = list_page(media_type, catalog_id, genre, 0).await?;
  Ok(page.get("items").cloned().unwrap_or_else(|| Value::Array(Vec::new())))
}

pub async fn search(media_type: &str, query: &str, genre: &str) -> Result<Value, String> {
  let media_type = require_media_type(media_type)?;
  let text: String = query.trim().chars().take(120).collect();
  if text.is_empty() {
    return Err("Type something to search for.".to_string());
  }
  let genre = require_genre(genre)?;
  let payload = fetch_json(&catalog_url(media_type, "top", &genre, &text, 0)).await?;
  let metas = payload
    .get("metas")
    .and_then(Value::as_array)
    .cloned()
    .unwrap_or_default();
  let items: Vec<Value> = metas.iter().filter_map(normalize_list_meta).collect();
  Ok(Value::Array(items))
}

pub async fn meta(media_type: &str, imdb_id: &str) -> Result<Value, String> {
  let media_type = require_media_type(media_type)?;
  let id = require_imdb_id(imdb_id)?;
  let payload = fetch_json(&format!("{}/meta/{media_type}/{id}.json", cinemeta_base())).await?;
  let meta = payload
    .get("meta")
    .filter(|value| value.is_object())
    .ok_or_else(|| "This title has no details.".to_string())?;

  let genres: Vec<String> = meta
    .get("genres")
    .or_else(|| meta.get("genre"))
    .and_then(Value::as_array)
    .map(|values| {
      values
        .iter()
        .filter_map(Value::as_str)
        .map(|value| value.to_string())
        .take(6)
        .collect()
    })
    .unwrap_or_default();
  let cast: Vec<String> = meta
    .get("cast")
    .and_then(Value::as_array)
    .map(|values| {
      values
        .iter()
        .filter_map(Value::as_str)
        .map(|value| value.to_string())
        .take(6)
        .collect()
    })
    .unwrap_or_default();
  let director: Vec<String> = meta
    .get("director")
    .and_then(Value::as_array)
    .map(|values| {
      values
        .iter()
        .filter_map(Value::as_str)
        .map(|value| value.to_string())
        .take(3)
        .collect()
    })
    .unwrap_or_default();

  Ok(json!({
    "id": id,
    "type": media_type,
    "name": meta.get("name").and_then(Value::as_str).unwrap_or("Untitled"),
    "year": meta.get("releaseInfo").and_then(Value::as_str).or_else(|| meta.get("year").and_then(Value::as_str)).unwrap_or(""),
    "poster": meta.get("poster").and_then(Value::as_str),
    "background": meta.get("background").and_then(Value::as_str),
    "description": meta.get("description").and_then(Value::as_str).unwrap_or(""),
    "runtime": meta.get("runtime").and_then(Value::as_str).unwrap_or(""),
    "rating": value_to_string(meta.get("imdbRating")),
    "genres": genres,
    "cast": cast,
    "director": director,
    "videos": normalize_videos(meta.get("videos")),
  }))
}

fn quality_of(label: &str) -> &'static str {
  static RE_4K: OnceLock<Regex> = OnceLock::new();
  static RE_1080: OnceLock<Regex> = OnceLock::new();
  static RE_720: OnceLock<Regex> = OnceLock::new();
  static RE_SD: OnceLock<Regex> = OnceLock::new();
  let re_4k = RE_4K.get_or_init(|| {
    Regex::new(r"(?i)(?:^|[^a-z0-9])(?:2160p|4k|uhd)(?:[^a-z0-9]|$)").unwrap()
  });
  let re_1080 = RE_1080.get_or_init(|| {
    Regex::new(r"(?i)(?:^|[^a-z0-9])1080p(?:[^a-z0-9]|$)").unwrap()
  });
  let re_720 = RE_720.get_or_init(|| {
    Regex::new(r"(?i)(?:^|[^a-z0-9])720p(?:[^a-z0-9]|$)").unwrap()
  });
  let re_sd = RE_SD.get_or_init(|| {
    Regex::new(r"(?i)(?:^|[^a-z0-9])(?:480p|360p|sd)(?:[^a-z0-9]|$)").unwrap()
  });
  if re_4k.is_match(label) {
    "4K"
  } else if re_1080.is_match(label) {
    "1080p"
  } else if re_720.is_match(label) {
    "720p"
  } else if re_sd.is_match(label) {
    "SD"
  } else {
    "Other"
  }
}

fn parse_seeders(title: &str) -> u64 {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"👤\s*(\d+)").unwrap());
  re.captures(title)
    .and_then(|capture| capture.get(1))
    .and_then(|value| value.as_str().parse::<u64>().ok())
    .unwrap_or(0)
}

fn parse_size(title: &str) -> String {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"💾\s*([^👤⚙\u{fe0f}\n]+)").unwrap());
  re.captures(title)
    .and_then(|capture| capture.get(1))
    .map(|value| value.as_str().trim().to_string())
    .unwrap_or_default()
}

fn parse_provider(title: &str) -> String {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"⚙\u{fe0f}?\s*([^👤💾\n]+)").unwrap());
  re.captures(title)
    .and_then(|capture| capture.get(1))
    .map(|value| value.as_str().trim().to_string())
    .unwrap_or_default()
}

fn build_magnet(info_hash: &str, display_name: &str, trackers: &[String]) -> String {
  let mut parts = vec![format!("xt=urn:btih:{info_hash}")];
  if !display_name.is_empty() {
    parts.push(format!("dn={}", encode_component(display_name)));
  }
  for tracker in trackers {
    parts.push(format!("tr={}", encode_component(tracker)));
  }
  format!("magnet:?{}", parts.join("&"))
}

pub async fn streams(video_id: &str) -> Result<Value, String> {
  let id = require_video_id(video_id)?;
  let kind = if id.contains(':') { "series" } else { "movie" };
  let payload = fetch_json(&format!("{}/stream/{kind}/{id}.json", torrentio_base())).await?;
  let streams = payload
    .get("streams")
    .and_then(Value::as_array)
    .cloned()
    .unwrap_or_default();

  let mut options = Vec::new();
  let mut seen = HashSet::new();
  for stream in streams {
    let Some(info_hash) = stream.get("infoHash").and_then(Value::as_str) else {
      continue;
    };
    let info_hash = info_hash.to_ascii_lowercase();
    if !is_info_hash(&info_hash) {
      continue;
    }
    let file_idx = stream.get("fileIdx").and_then(Value::as_i64);
    let key = format!(
      "{info_hash}:{}",
      file_idx.map(|value| value.to_string()).unwrap_or_default()
    );
    if !seen.insert(key.clone()) {
      continue;
    }

    let title = stream.get("title").and_then(Value::as_str).unwrap_or("");
    let lines: Vec<&str> = title
      .split('\n')
      .map(str::trim)
      .filter(|line| !line.is_empty())
      .collect();
    let stream_name = stream.get("name").and_then(Value::as_str).unwrap_or("");
    let release_name = lines
      .first()
      .copied()
      .or_else(|| {
        stream_name
          .split('\n')
          .map(str::trim)
          .filter(|line| !line.is_empty())
          .last()
      })
      .unwrap_or("Torrent")
      .to_string();
    let seeders = parse_seeders(title);
    let size_text = parse_size(title);
    let provider = parse_provider(title);
    let file_name = stream
      .get("behaviorHints")
      .and_then(|value| value.get("filename"))
      .and_then(Value::as_str)
      .unwrap_or("")
      .to_string();
    let quality = quality_of(&format!("{stream_name} {release_name} {file_name}"));
    let trackers: Vec<String> = stream
      .get("sources")
      .and_then(Value::as_array)
      .map(|sources| {
        sources
          .iter()
          .filter_map(Value::as_str)
          .filter_map(|source| source.strip_prefix("tracker:"))
          .take(12)
          .map(|source| source.to_string())
          .collect()
      })
      .unwrap_or_default();
    let magnet = build_magnet(
      &info_hash,
      if file_name.is_empty() {
        &release_name
      } else {
        &file_name
      },
      &trackers,
    );

    options.push(json!({
      "key": key,
      "infoHash": info_hash,
      "fileIdx": file_idx,
      "releaseName": release_name,
      "fileName": file_name,
      "quality": quality,
      "seeders": seeders,
      "sizeText": size_text,
      "provider": provider,
      "magnet": magnet,
    }));
    if options.len() >= MAX_OPTIONS {
      break;
    }
  }

  options.sort_by(|left, right| {
    let left = left.get("seeders").and_then(Value::as_u64).unwrap_or(0);
    let right = right.get("seeders").and_then(Value::as_u64).unwrap_or(0);
    right.cmp(&left)
  });
  Ok(Value::Array(options))
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::atomic::{AtomicUsize, Ordering};
  use std::sync::Arc;

  use axum::extract::State;
  use axum::routing::get;
  use axum::{Json, Router};

  async fn mock_json(State(hits): State<Arc<AtomicUsize>>) -> Json<Value> {
    hits.fetch_add(1, Ordering::SeqCst);
    Json(json!({ "ok": true }))
  }

  #[tokio::test]
  async fn fetch_json_caches_successful_responses() {
    let hits = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new()
      .route("/data.json", get(mock_json))
      .with_state(hits.clone());
    let server = tokio::spawn(async move {
      let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://{address}/data.json");
    let first = fetch_json(&url).await.unwrap();
    let second = fetch_json(&url).await.unwrap();
    assert_eq!(first, second);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    server.abort();
  }
}
