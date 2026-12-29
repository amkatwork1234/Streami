use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::catalog::{cinemeta_base, encode_component, fetch_json, is_imdb_id, require_genre};

const ANILIST_API: &str = "https://graphql.anilist.co";
const MAX_EPISODES: i64 = 100;

const LIST_QUERY: &str = r#"
query ($page: Int, $search: String, $sort: [MediaSort], $genre: String) {
  Page(page: $page, perPage: 40) {
    pageInfo { hasNextPage }
    media(type: ANIME, sort: $sort, search: $search, genre: $genre, isAdult: false) {
      id
      title { romaji english }
      startDate { year }
      coverImage { large medium }
      averageScore
      episodes
      format
    }
  }
}"#;

const META_QUERY: &str = r#"
query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    title { romaji english }
    description
    startDate { year }
    coverImage { large medium }
    averageScore
    episodes
    format
    genres
    duration
  }
}"#;

const MATCH_QUERY: &str = r#"
query ($search: String) {
  Page(page: 1, perPage: 10) {
    media(type: ANIME, search: $search, isAdult: false) {
      id
      title { romaji english }
      synonyms
      startDate { year }
      coverImage { large medium }
      averageScore
      episodes
      format
    }
  }
}"#;

#[derive(Debug, Default, Deserialize)]
pub struct AnimeListOptions {
  #[serde(default)]
  pub search: Option<String>,
  #[serde(default)]
  pub sort: Option<String>,
  #[serde(default)]
  pub page: Option<i64>,
  #[serde(default)]
  pub genre: Option<String>,
}

fn anilist_api() -> String {
  std::env::var("STREAMI_ANILIST_API").unwrap_or_else(|_| ANILIST_API.to_string())
}

fn client() -> &'static reqwest::Client {
  static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
  CLIENT.get_or_init(|| {
    crate::http::client_builder(Duration::from_secs(20))
      .build()
      .unwrap_or_else(|_| reqwest::Client::new())
  })
}

async fn graphql(query: &str, variables: Value) -> Result<Value, String> {
  graphql_at(&anilist_api(), query, variables).await
}

async fn graphql_at(api: &str, query: &str, variables: Value) -> Result<Value, String> {
  let cache_key = format!("anilist:{api}:{query}:{variables}");
  if let Some(value) = crate::catalog::response_cache().get(&cache_key) {
    return Ok(value);
  }
  let response = client()
    .post(api)
    .header("accept", "application/json")
    .header("content-type", "application/json")
    .json(&json!({ "query": query, "variables": variables }))
    .send()
    .await
    .map_err(|error| {
      if error.is_timeout() {
        "The anime service took too long to answer.".to_string()
      } else {
        format!("Could not reach the anime service: {error}")
      }
    })?;
  let status = response.status();
  if !status.is_success() {
    let body = response.json::<Value>().await.ok();
    let detail = body
      .as_ref()
      .and_then(|value| value.pointer("/errors/0/message"))
      .and_then(Value::as_str)
      .unwrap_or("");
    return Err(if detail.is_empty() {
      format!("The service answered with HTTP {}.", status.as_u16())
    } else {
      detail.to_string()
    });
  }
  let value = response
    .json::<Value>()
    .await
    .map_err(|error| format!("The anime service sent an invalid response: {error}"))?;
  crate::catalog::response_cache().insert(cache_key, value.clone());
  Ok(value)
}

fn normalize_title(value: &str) -> String {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"[^a-z0-9]+").unwrap());
  re.replace_all(&value.to_lowercase(), " ").trim().to_string()
}

fn title_of(media: &Value) -> String {
  let english = media
    .pointer("/title/english")
    .and_then(Value::as_str)
    .filter(|value| !value.is_empty());
  let romaji = media
    .pointer("/title/romaji")
    .and_then(Value::as_str)
    .filter(|value| !value.is_empty());
  english.or(romaji).unwrap_or("Untitled").to_string()
}

fn strip_html(value: &str) -> String {
  static BR_RE: OnceLock<Regex> = OnceLock::new();
  static TAG_RE: OnceLock<Regex> = OnceLock::new();
  static ENTITY_39_RE: OnceLock<Regex> = OnceLock::new();
  static WS_RE: OnceLock<Regex> = OnceLock::new();
  let br_re = BR_RE.get_or_init(|| Regex::new(r"(?i)<br\s*/?>").unwrap());
  let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").unwrap());
  let entity_39_re = ENTITY_39_RE.get_or_init(|| Regex::new(r"&#0?39;").unwrap());
  let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").unwrap());

  let text = br_re.replace_all(value, " ");
  let text = tag_re.replace_all(&text, "");
  let text = text
    .replace("&amp;", "&")
    .replace("&quot;", "\"")
    .replace("&nbsp;", " ");
  let text = entity_39_re.replace_all(&text, "'");
  ws_re.replace_all(&text, " ").trim().to_string()
}

fn normalize_anime(media: &Value) -> Option<Value> {
  let id = media.get("id").and_then(Value::as_i64)?;
  let format = media.get("format").and_then(Value::as_str);
  let kind = if format == Some("MOVIE") {
    "movie"
  } else {
    "series"
  };
  let year = media
    .pointer("/startDate/year")
    .and_then(Value::as_i64)
    .map(|value| value.to_string())
    .unwrap_or_default();
  let poster = media
    .pointer("/coverImage/large")
    .and_then(Value::as_str)
    .or_else(|| media.pointer("/coverImage/medium").and_then(Value::as_str));
  let rating = media
    .get("averageScore")
    .and_then(Value::as_f64)
    .map(|score| format!("{:.1}", score / 10.0));
  let episodes = media.get("episodes").and_then(Value::as_i64);
  Some(json!({
    "id": format!("anilist:{id}"),
    "type": kind,
    "name": title_of(media),
    "year": year,
    "poster": poster,
    "rating": rating,
    "episodes": episodes,
    "format": format,
  }))
}

pub async fn list_page(options: AnimeListOptions) -> Result<Value, String> {
  let text: String = options
    .search
    .unwrap_or_default()
    .trim()
    .chars()
    .take(120)
    .collect();
  let page = options.page.unwrap_or(1).max(1) as u32;
  let genre = require_genre(options.genre.as_deref().unwrap_or(""))?;
  let sort = if options.sort.as_deref() == Some("score") {
    "SCORE_DESC"
  } else {
    "POPULARITY_DESC"
  };
  let mut variables = json!({
    "page": page,
    "sort": [sort],
  });
  if !text.is_empty() {
    variables["search"] = json!(text);
  }
  if !genre.is_empty() {
    variables["genre"] = json!(genre);
  }

  let payload = graphql(LIST_QUERY, variables).await?;
  let media = payload
    .pointer("/data/Page/media")
    .and_then(Value::as_array)
    .cloned()
    .unwrap_or_default();
  let items: Vec<Value> = media.iter().filter_map(normalize_anime).collect();
  let has_more = payload
    .pointer("/data/Page/pageInfo/hasNextPage")
    .and_then(Value::as_bool)
    .unwrap_or(false);
  Ok(json!({
    "items": items,
    "hasMore": has_more,
    "page": page,
  }))
}

pub async fn list(options: AnimeListOptions) -> Result<Value, String> {
  let page = list_page(options).await?;
  Ok(page.get("items").cloned().unwrap_or_else(|| Value::Array(Vec::new())))
}

async fn resolve_imdb(title: &str, year: Option<i64>, prefer_series: bool) -> Option<Value> {
  let types = if prefer_series {
    ["series", "movie"]
  } else {
    ["movie", "series"]
  };
  let wanted = normalize_title(title);
  let mut best: Option<(String, String, String)> = None;
  let mut best_score = 0;

  for kind in types {
    let url = format!(
      "{}/catalog/{}/top/search={}.json",
      cinemeta_base(),
      kind,
      encode_component(title)
    );
    let Ok(payload) = fetch_json(&url).await else {
      continue;
    };
    let metas = payload
      .get("metas")
      .and_then(Value::as_array)
      .cloned()
      .unwrap_or_default();
    for meta in metas {
      let id = meta
        .get("imdb_id")
        .and_then(Value::as_str)
        .or_else(|| meta.get("id").and_then(Value::as_str))
        .unwrap_or("");
      if !is_imdb_id(id) {
        continue;
      }
      let name = normalize_title(meta.get("name").and_then(Value::as_str).unwrap_or(""));
      let mut score = 0;
      if name == wanted {
        score += 60;
      } else if name.contains(&wanted) || wanted.contains(&name) {
        score += 25;
      } else {
        continue;
      }
      let meta_year = meta
        .get("releaseInfo")
        .and_then(Value::as_str)
        .or_else(|| meta.get("year").and_then(Value::as_str))
        .unwrap_or("");
      if let Some(year) = year {
        if meta_year.starts_with(&year.to_string()) {
          score += 40;
        }
      }
      if score > best_score {
        best_score = score;
        let meta_type = if meta.get("type").and_then(Value::as_str) == Some("series") {
          "series"
        } else {
          kind
        };
        let meta_name = meta.get("name").and_then(Value::as_str).unwrap_or(title);
        best = Some((id.to_string(), meta_type.to_string(), meta_name.to_string()));
      }
    }
    if best_score >= 90 {
      break;
    }
  }

  if best_score >= 25 {
    best.map(|(imdb_id, kind, name)| {
      json!({
        "imdbId": imdb_id,
        "type": kind,
        "name": name,
      })
    })
  } else {
    None
  }
}

fn anime_match_score(query: &str, year: Option<u32>, media: &Value) -> i32 {
  let mut best_title_score = 0;
  let mut titles: Vec<&str> = Vec::new();
  for pointer in ["/title/romaji", "/title/english"] {
    if let Some(value) = media.pointer(pointer).and_then(Value::as_str) {
      if !value.is_empty() {
        titles.push(value);
      }
    }
  }
  if let Some(synonyms) = media.get("synonyms").and_then(Value::as_array) {
    for synonym in synonyms {
      if let Some(value) = synonym.as_str() {
        if !value.is_empty() {
          titles.push(value);
        }
      }
    }
  }
  for title in titles {
    let score = crate::library::title_match_score(query, title);
    if score > best_title_score {
      best_title_score = score;
    }
  }
  if best_title_score == 0 {
    return 0;
  }
  let mut score = best_title_score;
  if let Some(year) = year {
    if let Some(candidate_year) = media.pointer("/startDate/year").and_then(Value::as_i64) {
      let candidate_year = candidate_year as u32;
      if candidate_year == year {
        score += 40;
      } else if candidate_year.abs_diff(year) <= 1 {
        score += 15;
      } else {
        score -= 50;
      }
    }
  }
  score
}

async fn search_anime(query: &str) -> Vec<Value> {
  let text: String = query.trim().chars().take(120).collect();
  if text.is_empty() {
    return Vec::new();
  }
  let Ok(payload) = graphql(MATCH_QUERY, json!({ "search": text })).await else {
    return Vec::new();
  };
  payload
    .pointer("/data/Page/media")
    .and_then(Value::as_array)
    .cloned()
    .unwrap_or_default()
}

pub async fn match_anime(query: &str, year: Option<u32>) -> Option<Value> {
  let media = search_anime(query).await;
  let mut best: Option<(i32, Value)> = None;
  for item in &media {
    let score = anime_match_score(query, year, item);
    if score < 25 {
      continue;
    }
    let Some(normalized) = normalize_anime(item) else {
      continue;
    };
    if best
      .as_ref()
      .map(|(best_score, _)| score > *best_score)
      .unwrap_or(true)
    {
      best = Some((score, normalized));
    }
  }
  best.map(|(_, value)| value)
}

fn parse_anilist_id(raw_id: &str) -> Result<i64, String> {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"^anilist:(\d+)$").unwrap());
  let captures = re
    .captures(raw_id)
    .ok_or_else(|| "That anime id is not valid.".to_string())?;
  captures
    .get(1)
    .and_then(|value| value.as_str().parse::<i64>().ok())
    .ok_or_else(|| "That anime id is not valid.".to_string())
}

pub async fn meta(raw_id: &str) -> Result<Value, String> {
  let id = parse_anilist_id(raw_id)?;
  let payload = graphql(META_QUERY, json!({ "id": id })).await?;
  let media = payload
    .pointer("/data/Media")
    .filter(|value| value.is_object())
    .ok_or_else(|| "This anime has no details.".to_string())?;

  let prefer_series = media.get("format").and_then(Value::as_str) != Some("MOVIE");
  let title = title_of(media);
  let year = media.pointer("/startDate/year").and_then(Value::as_i64);
  let resolved = resolve_imdb(&title, year, prefer_series).await;
  let episodes = media
    .get("episodes")
    .and_then(Value::as_i64)
    .map(|value| value.min(MAX_EPISODES));
  let videos: Vec<Value> = match (&resolved, episodes) {
    (Some(resolved), Some(count))
      if resolved.get("type").and_then(Value::as_str) == Some("series") && count > 0 =>
    {
      let imdb_id = resolved.get("imdbId").and_then(Value::as_str).unwrap_or("");
      (1..=count)
        .map(|episode| {
          json!({
            "id": format!("{imdb_id}:1:{episode}"),
            "season": 1,
            "episode": episode,
            "name": format!("Episode {episode}"),
            "released": "",
          })
        })
        .collect()
    }
    _ => Vec::new(),
  };

  let media_id = media.get("id").and_then(Value::as_i64).unwrap_or(id);
  let genres: Vec<String> = media
    .get("genres")
    .and_then(Value::as_array)
    .map(|values| {
      values
        .iter()
        .filter_map(Value::as_str)
        .take(6)
        .map(|value| value.to_string())
        .collect()
    })
    .unwrap_or_default();
  let rating = media
    .get("averageScore")
    .and_then(Value::as_f64)
    .map(|score| format!("{:.1}", score / 10.0));
  let runtime = media
    .get("duration")
    .and_then(Value::as_i64)
    .map(|minutes| format!("{minutes} min"))
    .unwrap_or_default();

  Ok(json!({
    "id": format!("anilist:{media_id}"),
    "type": if prefer_series { "series" } else { "movie" },
    "name": title,
    "year": year.map(|value| value.to_string()).unwrap_or_default(),
    "poster": media.pointer("/coverImage/large").and_then(Value::as_str).or_else(|| media.pointer("/coverImage/medium").and_then(Value::as_str)),
    "description": strip_html(media.get("description").and_then(Value::as_str).unwrap_or("")),
    "genres": genres,
    "rating": rating,
    "runtime": runtime,
    "imdbId": resolved.as_ref().and_then(|value| value.get("imdbId")).cloned().unwrap_or(Value::Null),
    "imdbType": resolved.as_ref().and_then(|value| value.get("type")).cloned().unwrap_or(Value::Null),
    "videos": videos,
  }))
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::atomic::{AtomicUsize, Ordering};
  use std::sync::Arc;

  use axum::extract::State;
  use axum::routing::post;
  use axum::{Json, Router};

  async fn mock_graphql(State(hits): State<Arc<AtomicUsize>>) -> Json<Value> {
    hits.fetch_add(1, Ordering::SeqCst);
    Json(json!({ "data": { "ok": true } }))
  }

  #[tokio::test]
  async fn graphql_caches_successful_responses() {
    let hits = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new()
      .route("/", post(mock_graphql))
      .with_state(hits.clone());
    let server = tokio::spawn(async move {
      let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://{address}/");
    let first = graphql_at(&url, "query { Page { pageInfo { hasNextPage } } }", json!({ "page": 1 }))
      .await
      .unwrap();
    let second = graphql_at(&url, "query { Page { pageInfo { hasNextPage } } }", json!({ "page": 1 }))
      .await
      .unwrap();
    assert_eq!(first, second);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    server.abort();
  }
}
