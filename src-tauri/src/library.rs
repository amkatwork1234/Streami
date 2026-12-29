use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ffmpeg;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entity {
  pub id: String,
  #[serde(rename = "type")]
  pub kind: String,
  pub title: Option<String>,
  pub poster: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playback {
  pub position: f64,
  pub duration: Option<f64>,
  pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedTitle {
  pub id: String,
  pub media_type: String,
  pub title: String,
  #[serde(default)]
  pub year: String,
  #[serde(default)]
  pub poster: Option<String>,
  #[serde(default)]
  pub watchlist: bool,
  #[serde(default)]
  pub favorite: bool,
  pub added_at: String,
}

pub fn normalize_saved_title(item: &Value) -> Option<SavedTitle> {
  let object = item.as_object()?;
  let media_type = object.get("mediaType").and_then(Value::as_str).unwrap_or("");
  if !matches!(media_type, "movie" | "series" | "anime") {
    return None;
  }
  let id = object.get("id").and_then(Value::as_str).unwrap_or("");
  let valid_id = if media_type == "anime" {
    let digits = id.strip_prefix("anilist:").unwrap_or(id);
    !digits.is_empty() && digits.chars().all(|character| character.is_ascii_digit())
  } else {
    id.starts_with("tt") && id.len() >= 7 && id[2..].chars().all(|character| character.is_ascii_digit())
  };
  if !valid_id {
    return None;
  }
  let title = object
    .get("title")
    .or_else(|| object.get("name"))
    .and_then(Value::as_str)
    .unwrap_or("")
    .trim();
  if title.is_empty() {
    return None;
  }
  let title: String = title.chars().take(200).collect();
  let year: String = object
    .get("year")
    .and_then(Value::as_str)
    .unwrap_or("")
    .trim()
    .chars()
    .take(20)
    .collect();
  let poster = object
    .get("poster")
    .and_then(Value::as_str)
    .and_then(|value| {
      if value.len() > 500 {
        return None;
      }
      let url = url::Url::parse(value).ok()?;
      if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
      }
      if !matches!(url.host_str(), Some("images.metahub.space") | Some("s4.anilist.co")) {
        return None;
      }
      Some(url.to_string())
    });
  Some(SavedTitle {
    id: id.to_string(),
    media_type: media_type.to_string(),
    title,
    year,
    poster,
    watchlist: false,
    favorite: false,
    added_at: String::new(),
  })
}

pub fn directory_stats(directory: &Path) -> (usize, u64) {
  let mut files = 0usize;
  let mut bytes = 0u64;
  let Ok(entries) = std::fs::read_dir(directory) else {
    return (files, bytes);
  };
  for entry in entries.flatten() {
    let Ok(metadata) = entry.metadata() else {
      continue;
    };
    if metadata.is_file() {
      files += 1;
      bytes += metadata.len();
    }
  }
  (files, bytes)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
  pub index: usize,
  pub file_name: String,
  pub relative_path: String,
  pub length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRecord {
  pub info_hash: String,
  pub name: String,
  pub status: String,
  pub started_at: String,
  pub queued_at: String,
  pub file_indices: Vec<usize>,
  #[serde(default)]
  pub files_meta: Vec<FileMeta>,
  #[serde(default)]
  pub entity: Option<Entity>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryEntry {
  pub id: String,
  pub info_hash: String,
  pub file_index: usize,
  pub title: String,
  pub file_name: String,
  pub relative_path: String,
  pub size: u64,
  pub media_type: String,
  pub added_at: String,
  #[serde(default)]
  pub entity_id: Option<String>,
  #[serde(default)]
  pub entity_type: Option<String>,
  #[serde(default)]
  pub entity_title: Option<String>,
  #[serde(default)]
  pub poster_url: Option<String>,
  #[serde(default)]
  pub poster_path: Option<String>,
  #[serde(default)]
  pub season: Option<u32>,
  #[serde(default)]
  pub episode: Option<u32>,
  #[serde(default)]
  pub progress: Option<f64>,
  #[serde(default)]
  pub duration: Option<f64>,
  #[serde(default)]
  pub last_played_at: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub source: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub local_path: Option<String>,
}

fn default_version() -> u32 {
  1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
  #[serde(default = "default_version")]
  pub version: u32,
  #[serde(default)]
  pub downloads: Vec<DownloadRecord>,
  #[serde(default)]
  pub library: Vec<LibraryEntry>,
  #[serde(default)]
  pub stream_progress: HashMap<String, Playback>,
  #[serde(default)]
  pub saved_titles: Vec<Value>,
}

impl Default for PersistedState {
  fn default() -> Self {
    Self {
      version: 1,
      downloads: Vec::new(),
      library: Vec::new(),
      stream_progress: HashMap::new(),
      saved_titles: Vec::new(),
    }
  }
}

impl PersistedState {
  pub fn load(data_dir: &Path) -> Self {
    let path = data_dir.join("state.json");
    let raw = match std::fs::read_to_string(&path) {
      Ok(raw) => raw,
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::default(),
      Err(error) => {
        eprintln!("[streami] could not read saved state: {error}");
        return Self::default();
      }
    };
    match serde_json::from_str::<PersistedState>(&raw) {
      Ok(mut state) => {
        state.version = 1;
        state
      }
      Err(error) => {
        eprintln!("[streami] could not parse saved state, starting fresh: {error}");
        let broken = data_dir.join(format!("state.json.broken-{}", Utc::now().timestamp_millis()));
        let _ = std::fs::rename(&path, broken);
        Self::default()
      }
    }
  }

  pub fn save(&self, data_dir: &Path) -> anyhow::Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let temp = data_dir.join(format!("state.json.{}.tmp", std::process::id()));
    let text = serde_json::to_string_pretty(self)?;
    std::fs::write(&temp, text)?;
    std::fs::rename(&temp, data_dir.join("state.json"))?;
    Ok(())
  }
}

fn default_max_active_downloads() -> u32 {
  2
}

fn default_auto_match_local() -> bool {
  true
}

fn default_hardware_transcode() -> bool {
  true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
  #[serde(default)]
  pub close_to_tray: bool,
  #[serde(default = "default_max_active_downloads")]
  pub max_active_downloads: u32,
  #[serde(default)]
  pub download_limit_kbps: u32,
  #[serde(default = "default_auto_match_local")]
  pub auto_match_local: bool,
  #[serde(default = "default_hardware_transcode")]
  pub hardware_transcode: bool,
  #[serde(default)]
  pub window_bounds: Option<Value>,
  #[serde(default)]
  pub enabled_addons: Vec<String>,
  #[serde(default)]
  pub addon_settings: HashMap<String, Value>,
}

impl Default for AppSettings {
  fn default() -> Self {
    Self {
      close_to_tray: false,
      max_active_downloads: default_max_active_downloads(),
      download_limit_kbps: 0,
      auto_match_local: default_auto_match_local(),
      hardware_transcode: default_hardware_transcode(),
      window_bounds: None,
      enabled_addons: Vec::new(),
      addon_settings: HashMap::new(),
    }
  }
}

impl AppSettings {
  pub fn load(data_dir: &Path) -> Self {
    let path = data_dir.join("settings.json");
    let Ok(raw) = std::fs::read_to_string(path) else {
      return Self::default();
    };
    serde_json::from_str::<AppSettings>(&raw).unwrap_or_default()
  }

  pub fn save(&self, data_dir: &Path) -> anyhow::Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let temp = data_dir.join(format!("settings.json.{}.tmp", std::process::id()));
    std::fs::write(&temp, serde_json::to_string_pretty(self)?)?;
    std::fs::rename(&temp, data_dir.join("settings.json"))?;
    Ok(())
  }
}

pub fn abs_for_relative(download_dir: &Path, relative_path: &str) -> Option<PathBuf> {
  if relative_path.is_empty() {
    return None;
  }
  let relative = Path::new(relative_path);
  if relative.is_absolute() {
    return None;
  }
  if relative
    .components()
    .any(|component| !matches!(component, Component::Normal(_)))
  {
    return None;
  }
  let full = download_dir.join(relative);
  if full != download_dir && !full.starts_with(download_dir) {
    return None;
  }
  Some(full)
}

pub fn entry_absolute_path(download_dir: &Path, entry: &LibraryEntry) -> Option<PathBuf> {
  if entry.source.as_deref() == Some("local") {
    let local_path = entry.local_path.as_deref()?;
    let path = Path::new(local_path);
    if !path.is_absolute() {
      return None;
    }
    let name = path.file_name()?.to_str()?;
    if !ffmpeg::is_video_file(name) {
      return None;
    }
    return Some(path.to_path_buf());
  }
  abs_for_relative(download_dir, &entry.relative_path)
}

pub fn entry_exists(download_dir: &Path, entry: &LibraryEntry) -> bool {
  entry_absolute_path(download_dir, entry)
    .map(|path| path.is_file())
    .unwrap_or(false)
}

pub fn file_relative_path(
  output_folder: &Path,
  download_dir: &Path,
  relative_filename: &Path,
) -> Option<String> {
  let prefix = output_folder.strip_prefix(download_dir).ok()?;
  let mut combined = PathBuf::new();
  for component in prefix.components().chain(relative_filename.components()) {
    match component {
      Component::Normal(part) => combined.push(part),
      _ => return None,
    }
  }
  if combined.as_os_str().is_empty() {
    return None;
  }
  Some(combined.to_string_lossy().replace('\\', "/"))
}

pub fn encode_component(value: &str) -> String {
  percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

pub fn parse_episode_name(name: &str) -> Option<(u32, u32)> {
  static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
  let re = RE.get_or_init(|| {
    regex::Regex::new(r"(?i)(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,2})(?:[\s._-]*e\d{1,2})*(?:[^a-z0-9]|$)").unwrap()
  });
  let captures = re.captures(name)?;
  let season = captures.get(1)?.as_str().parse().ok()?;
  let episode = captures.get(2)?.as_str().parse().ok()?;
  Some((season, episode))
}

pub fn episode_from_hint(name: &str) -> Option<(u32, u32)> {
  if let Some(known) = parse_episode_name(name) {
    return Some(known);
  }
  static EXT_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
  let ext_re = EXT_RE.get_or_init(|| regex::Regex::new(r"(?i)\.[a-z0-9]{2,5}$").unwrap());
  let text = ext_re.replace(name, "");
  static X_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
  let x_re = X_RE.get_or_init(|| regex::Regex::new(r"(?i)(?:^|[^0-9])(\d{1,2})x(\d{1,2})(?:[^0-9]|$)").unwrap());
  if let Some(captures) = x_re.captures(&text) {
    let season = captures.get(1)?.as_str().parse().ok()?;
    let episode = captures.get(2)?.as_str().parse().ok()?;
    return Some((season, episode));
  }
  static DASH_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
  let dash_re = DASH_RE.get_or_init(|| regex::Regex::new(r"(?:^|[\s._-])-\s*(\d{1,3})(?:\D|$)").unwrap());
  let captures = dash_re.captures(&text)?;
  let episode = captures.get(1)?.as_str().parse().ok()?;
  Some((1, episode))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMediaName {
  pub title: String,
  pub year: Option<u32>,
  pub season: Option<u32>,
  pub episode: Option<u32>,
}

fn year_matches(text: &str) -> Vec<(usize, usize, u32)> {
  static YEAR_RE: OnceLock<regex::Regex> = OnceLock::new();
  let re = YEAR_RE.get_or_init(|| {
    regex::Regex::new(r"(?:^|[^0-9])((?:19|20)\d{2})").unwrap()
  });
  let mut matches = Vec::new();
  for capture in re.captures_iter(text) {
    let Some(matched) = capture.get(1) else {
      continue;
    };
    let followed_by_digit = text[matched.end()..]
      .chars()
      .next()
      .map(|character| character.is_ascii_digit())
      .unwrap_or(false);
    if followed_by_digit {
      continue;
    }
    if let Ok(value) = matched.as_str().parse::<u32>() {
      matches.push((matched.start(), matched.end(), value));
    }
  }
  matches
}

fn fold_latin(character: char) -> char {
  match character {
    'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
    'ç' => 'c',
    'è' | 'é' | 'ê' | 'ë' => 'e',
    'ì' | 'í' | 'î' | 'ï' => 'i',
    'ñ' => 'n',
    'ò' | 'ó' | 'ô' | 'õ' | 'ö' => 'o',
    'ù' | 'ú' | 'û' | 'ü' => 'u',
    'ý' | 'ÿ' => 'y',
    _ => character,
  }
}

pub fn normalize_title(value: &str) -> String {
  static RE: OnceLock<regex::Regex> = OnceLock::new();
  let cleaned = value.replace(['\'', '’'], "");
  let lowered = cleaned.to_lowercase();
  let folded: String = lowered.chars().map(fold_latin).collect();
  let re = RE.get_or_init(|| regex::Regex::new(r"[^\p{L}\p{N}]+").unwrap());
  re.replace_all(&folded, " ").trim().to_string()
}

pub fn title_match_score(wanted: &str, candidate: &str) -> i32 {
  let wanted = normalize_title(wanted);
  let candidate = normalize_title(candidate);
  if wanted.is_empty() || candidate.is_empty() {
    return 0;
  }
  if wanted == candidate {
    return 60;
  }
  let wanted_tokens: Vec<&str> = wanted.split_whitespace().collect();
  let candidate_tokens: Vec<&str> = candidate.split_whitespace().collect();
  let contains_tokens = |haystack: &[&str], needle: &[&str]| {
    !needle.is_empty()
      && haystack
        .windows(needle.len())
        .any(|window| window == needle)
  };
  if contains_tokens(&candidate_tokens, &wanted_tokens)
    || contains_tokens(&wanted_tokens, &candidate_tokens)
  {
    return 30;
  }
  let common = wanted_tokens
    .iter()
    .filter(|token| candidate_tokens.contains(token))
    .count();
  let max_len = wanted_tokens.len().max(candidate_tokens.len());
  if common == wanted_tokens.len() && common > 0 {
    25
  } else if common == candidate_tokens.len() && common > 0 {
    20
  } else if max_len > 0 && common * 10 >= max_len * 6 {
    15
  } else {
    0
  }
}

pub fn score_media_candidate(
  parsed: &ParsedMediaName,
  candidate_name: &str,
  candidate_year: &str,
  candidate_type: &str,
) -> i32 {
  let mut score = title_match_score(&parsed.title, candidate_name);
  if score == 0 {
    return 0;
  }
  if let Some(year) = parsed.year {
    let candidate_year = candidate_year
      .trim()
      .chars()
      .take(4)
      .collect::<String>()
      .parse::<u32>()
      .ok();
    if let Some(candidate_year) = candidate_year {
      if candidate_year == year {
        score += 40;
      } else if candidate_year.abs_diff(year) <= 1 {
        score += 15;
      } else {
        score -= 50;
      }
    }
  }
  let has_episode = parsed.season.is_some() || parsed.episode.is_some();
  if has_episode {
    if candidate_type == "series" {
      score += 15;
    } else {
      score -= 10;
    }
  } else if candidate_type == "movie" {
    score += 5;
  }
  score
}

pub fn parse_media_name(file_name: &str) -> ParsedMediaName {
  static BRACKET_RE: OnceLock<regex::Regex> = OnceLock::new();
  static TAG_RE: OnceLock<regex::Regex> = OnceLock::new();
  static EPISODE_RE: OnceLock<regex::Regex> = OnceLock::new();
  static X_RE: OnceLock<regex::Regex> = OnceLock::new();
  static DASH_EPISODE_RE: OnceLock<regex::Regex> = OnceLock::new();
  static LANG_RE: OnceLock<regex::Regex> = OnceLock::new();

  let stem = Path::new(file_name)
    .file_stem()
    .and_then(|value| value.to_str())
    .unwrap_or(file_name);
  let episode = episode_from_hint(file_name);

  let stem_years = year_matches(stem);
  let year = if stem_years.len() == 1 && stem_years[0].0 == 0 {
    None
  } else {
    stem_years.last().map(|(_, _, value)| *value)
  };

  let bracket_re = BRACKET_RE.get_or_init(|| regex::Regex::new(r"[\[(][^\])]*[\])]").unwrap());
  let mut title = bracket_re.replace_all(stem, " ").to_string();
  title = title.replace(['.', '_'], " ");

  let tag_re = TAG_RE.get_or_init(|| {
    regex::Regex::new(
      r"(?i)(?:^|[^a-z0-9])(?:2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|brrip|bdrip|web-dl|webrip|hdtv|dvdrip|hdrip|remux|x[\s._-]?264|x[\s._-]?265|h[\s._-]?264|h[\s._-]?265|hevc|av1|av01|xvid|divx|10bit|8bit|hdr|hdr10|sdr|dv|atmos|dts[\s._-]?hd|dd\+?5[\s._-]?1|ddp5[\s._-]?1|aac2[\s._-]?0|dd\+|aac|ac3|eac3|dts|ddp|truehd|flac|mp3|opus|5\.1|7\.1|2\.0)(?:$|[^a-z0-9])",
    )
    .unwrap()
  });
  if let Some(found) = tag_re.find(&title) {
    title.truncate(found.start());
  }

  let episode_re = EPISODE_RE.get_or_init(|| {
    regex::Regex::new(r"(?i)(?:^|[^a-z0-9])s\d{1,2}(?:[\s._-]*e\d{1,2})*(?:$|[^a-z0-9])").unwrap()
  });
  title = episode_re.replace_all(&title, " ").to_string();

  let x_re = X_RE.get_or_init(|| {
    regex::Regex::new(r"(?i)(?:^|[^0-9])\d{1,2}x\d{1,2}(?:[^0-9]|$)").unwrap()
  });
  title = x_re.replace_all(&title, " ").to_string();

  if episode.is_some() {
    let dash_re = DASH_EPISODE_RE
      .get_or_init(|| regex::Regex::new(r"(?:^|[\s._-])-\s*\d{1,3}\s*$").unwrap());
    title = dash_re.replace(&title, " ").to_string();
  }

  let title_years = year_matches(&title);
  let remove_year = if title_years.len() == 1 && title_years[0].0 == 0 {
    None
  } else {
    title_years.last().copied()
  };
  if let Some((start, end, _)) = remove_year {
    title.replace_range(start..end, " ");
  }

  let lang_re = LANG_RE.get_or_init(|| {
    regex::Regex::new(
      r"(?i)(?:^|\s)(?:english|chinese|japanese|korean|french|german|spanish|hindi|tamil|telugu|burmese|thai|vietnamese|multi|dual)\s*$",
    )
    .unwrap()
  });
  loop {
    let next = lang_re.replace(&title, " ").to_string();
    if next == title {
      break;
    }
    title = next;
  }

  let title = title
    .split_whitespace()
    .collect::<Vec<_>>()
    .join(" ")
    .trim_matches(|character: char| !character.is_alphanumeric())
    .to_string();
  let title = if title.is_empty() {
    ffmpeg::display_title(file_name)
  } else {
    title
  };
  ParsedMediaName {
    title,
    year,
    season: episode.map(|(season, _)| season),
    episode: episode.map(|(_, episode)| episode),
  }
}

pub fn sanitize_file_name(value: &str) -> String {
  let mut cleaned = String::new();
  for character in value.chars() {
    if character.is_control() || matches!(character, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
      cleaned.push(' ');
    } else {
      cleaned.push(character);
    }
  }
  let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
  let cleaned = cleaned.trim_end_matches(['.', ' ']).to_string();
  cleaned.chars().take(120).collect()
}

pub fn episode_file_name(series_title: &str, season: u32, episode: u32, extension: &str) -> String {
  let title = sanitize_file_name(series_title);
  let title = if title.is_empty() { "Episode".to_string() } else { title };
  format!("{title} S{season:02}E{episode:02}{extension}")
}

pub fn unique_file_path(desired: &Path) -> PathBuf {
  if !desired.exists() {
    return desired.to_path_buf();
  }
  let directory = desired.parent().unwrap_or_else(|| Path::new("."));
  let extension = desired
    .extension()
    .and_then(|value| value.to_str())
    .map(|value| format!(".{value}"))
    .unwrap_or_default();
  let base = desired
    .file_stem()
    .and_then(|value| value.to_str())
    .unwrap_or("file");
  for index in 2..100 {
    let candidate = directory.join(format!("{base} ({index}){extension}"));
    if !candidate.exists() {
      return candidate;
    }
  }
  desired.to_path_buf()
}

pub fn is_allowed_poster_url(value: &str) -> bool {
  let Ok(url) = url::Url::parse(value) else {
    return false;
  };
  if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
    return false;
  }
  matches!(url.host_str(), Some("images.metahub.space") | Some("s4.anilist.co"))
}

pub fn sha1_hex(input: &[u8]) -> String {
  let mut hash: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
  let bit_length = (input.len() as u64).wrapping_mul(8);
  let mut data = input.to_vec();
  data.push(0x80);
  while data.len() % 64 != 56 {
    data.push(0);
  }
  data.extend_from_slice(&bit_length.to_be_bytes());
  for chunk in data.chunks_exact(64) {
    let mut words = [0u32; 80];
    for (index, word) in words.iter_mut().take(16).enumerate() {
      let offset = index * 4;
      *word = u32::from_be_bytes([chunk[offset], chunk[offset + 1], chunk[offset + 2], chunk[offset + 3]]);
    }
    for index in 16..80 {
      words[index] = (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16]).rotate_left(1);
    }
    let (mut a, mut b, mut c, mut d, mut e) = (hash[0], hash[1], hash[2], hash[3], hash[4]);
    for (index, word) in words.iter().enumerate() {
      let (function, constant) = match index {
        0..=19 => ((b & c) | ((!b) & d), 0x5A827999),
        20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
        40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
        _ => (b ^ c ^ d, 0xCA62C1D6),
      };
      let temp = a
        .rotate_left(5)
        .wrapping_add(function)
        .wrapping_add(e)
        .wrapping_add(constant)
        .wrapping_add(*word);
      e = d;
      d = c;
      c = b.rotate_left(30);
      b = a;
      a = temp;
    }
    hash[0] = hash[0].wrapping_add(a);
    hash[1] = hash[1].wrapping_add(b);
    hash[2] = hash[2].wrapping_add(c);
    hash[3] = hash[3].wrapping_add(d);
    hash[4] = hash[4].wrapping_add(e);
  }
  hash.iter().map(|value| format!("{value:08x}")).collect()
}

pub fn collect_video_files(root: &Path) -> Vec<PathBuf> {
  let mut files = Vec::new();
  let mut stack = vec![root.to_path_buf()];
  while let Some(directory) = stack.pop() {
    let Ok(entries) = std::fs::read_dir(&directory) else {
      continue;
    };
    let mut children: Vec<PathBuf> = entries
      .filter_map(|entry| entry.ok().map(|entry| entry.path()))
      .collect();
    children.sort();
    for path in children {
      let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        continue;
      };
      if name.starts_with('.') {
        continue;
      }
      let Ok(file_type) = std::fs::symlink_metadata(&path).map(|metadata| metadata.file_type()) else {
        continue;
      };
      if file_type.is_dir() {
        stack.push(path);
      } else if file_type.is_file() && ffmpeg::is_video_file(name) {
        files.push(path);
      }
    }
  }
  files.sort();
  files
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn sha1_matches_known_vectors() {
    assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
  }

  #[test]
  fn episode_parsing_and_naming() {
    assert_eq!(parse_episode_name("Show.S01E02.mp4"), Some((1, 2)));
    assert_eq!(parse_episode_name("Show S1E2"), Some((1, 2)));
    assert_eq!(parse_episode_name("Show.S01E02.1080p.mkv"), Some((1, 2)));
    assert_eq!(parse_episode_name("Show.2024.mp4"), None);
    assert_eq!(episode_from_hint("Show 1x02.mkv"), Some((1, 2)));
    assert_eq!(episode_from_hint("[Group] Show - 05 [1080p].mkv"), Some((1, 5)));
    assert_eq!(episode_file_name("Test: Show?", 1, 2, ".mp4"), "Test Show S01E02.mp4");
  }

  #[test]
  fn parses_media_names() {
    let parsed = parse_media_name("[Trix] Shingeki no Kyojin S00E07 (OAD1) (BD 1080p AV1) [8D20582B].mkv");
    assert_eq!(parsed.title, "Shingeki no Kyojin");
    assert_eq!(parsed.year, None);
    assert_eq!(parsed.season, Some(0));
    assert_eq!(parsed.episode, Some(7));

    let parsed = parse_media_name("From.Beijing.With.Love.1994.CHINESE.1080p.BluRay.x264.AAC5.1-[YTS.MX].mp4");
    assert_eq!(parsed.title, "From Beijing With Love");
    assert_eq!(parsed.year, Some(1994));
    assert_eq!(parsed.season, None);

    let parsed = parse_media_name("The.Mentalist.S01E07.1080p.BluRay.x265-KONTRAST.mkv");
    assert_eq!(parsed.title, "The Mentalist");
    assert_eq!(parsed.year, None);
    assert_eq!(parsed.season, Some(1));
    assert_eq!(parsed.episode, Some(7));

    let parsed = parse_media_name("Mr.Beans.Holiday.2007.1080p.BRrip.x264.GAZ.mp4");
    assert_eq!(parsed.title, "Mr Beans Holiday");
    assert_eq!(parsed.year, Some(2007));

    let parsed = parse_media_name("Blade.Runner.2049.2017.1080p.BluRay.x264.mp4");
    assert_eq!(parsed.title, "Blade Runner 2049");
    assert_eq!(parsed.year, Some(2017));

    let parsed = parse_media_name("The.English.Patient.1996.1080p.BluRay.x264.mp4");
    assert_eq!(parsed.title, "The English Patient");
    assert_eq!(parsed.year, Some(1996));

    let parsed = parse_media_name("1917.1080p.BluRay.x264.mp4");
    assert_eq!(parsed.title, "1917");
    assert_eq!(parsed.year, None);

    let parsed = parse_media_name("2001.A.Space.Odyssey.1080p.BluRay.x264.mp4");
    assert_eq!(parsed.title, "2001 A Space Odyssey");
    assert_eq!(parsed.year, None);

    let parsed = parse_media_name("Movie.2024.H.264.AAC.mp4");
    assert_eq!(parsed.title, "Movie");
    assert_eq!(parsed.year, Some(2024));

    let parsed = parse_media_name("Movie.2024.DDP5.1.H.264.mp4");
    assert_eq!(parsed.title, "Movie");
    assert_eq!(parsed.year, Some(2024));

    let parsed = parse_media_name("Show.S01E02E03.1080p.mkv");
    assert_eq!(parsed.title, "Show");
    assert_eq!(parsed.season, Some(1));
    assert_eq!(parsed.episode, Some(2));
  }

  #[test]
  fn scores_media_candidates() {
    let parsed = parse_media_name("The.Mentalist.S01E07.1080p.BluRay.x265-KONTRAST.mkv");
    assert!(score_media_candidate(&parsed, "The Mentalist", "2008", "series") >= 70);
    assert!(score_media_candidate(&parsed, "The Mentalist", "2008", "movie") < 70);
    assert_eq!(score_media_candidate(&parsed, "With", "", "movie"), 0);

    let parsed = parse_media_name("Mr.Beans.Holiday.2007.1080p.BRrip.x264.GAZ.mp4");
    assert!(score_media_candidate(&parsed, "Mr. Bean's Holiday", "2007", "movie") >= 100);
    assert!(score_media_candidate(&parsed, "Mr. Bean's Holiday", "1997", "movie") < 50);

    let parsed = parse_media_name("Blade.Runner.2049.2017.1080p.BluRay.x264.mp4");
    assert!(score_media_candidate(&parsed, "Blade Runner 2049", "2017", "movie") >= 100);

    assert_eq!(normalize_title("Léon: The Professional"), "leon the professional");
    assert_eq!(title_match_score("流浪地球", "流浪地球"), 60);
    assert_eq!(title_match_score("Léon: The Professional", "Leon The Professional"), 60);
  }

  #[test]
  fn app_settings_default_auto_match_local() {
    let settings: AppSettings = serde_json::from_str("{}").unwrap();
    assert!(settings.auto_match_local);
    assert!(settings.hardware_transcode);
    assert_eq!(settings.download_limit_kbps, 0);
    let settings: AppSettings = serde_json::from_str(r#"{"downloadLimitKbps":1024}"#).unwrap();
    assert_eq!(settings.download_limit_kbps, 1024);
    let settings: AppSettings = serde_json::from_str(r#"{"autoMatchLocal":false}"#).unwrap();
    assert!(!settings.auto_match_local);
    let settings: AppSettings = serde_json::from_str(r#"{"hardwareTranscode":false}"#).unwrap();
    assert!(!settings.hardware_transcode);
  }

  #[test]
  fn collects_video_files_recursively_and_skips_hidden_entries() {
    let root = std::env::temp_dir().join(format!("streami-folder-scan-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("Season 1")).unwrap();
    std::fs::create_dir_all(root.join(".hidden")).unwrap();
    std::fs::write(root.join("movie.mp4"), b"video").unwrap();
    std::fs::write(root.join("Season 1").join("episode.mkv"), b"video").unwrap();
    std::fs::write(root.join("notes.txt"), b"text").unwrap();
    std::fs::write(root.join(".hidden").join("secret.mp4"), b"video").unwrap();
    std::fs::write(root.join(".hidden.mp4"), b"video").unwrap();
    let files = collect_video_files(&root);
    let names: Vec<String> = files
      .iter()
      .map(|path| path.file_name().unwrap().to_string_lossy().to_string())
      .collect();
    assert_eq!(names, vec!["episode.mkv".to_string(), "movie.mp4".to_string()]);
    let _ = std::fs::remove_dir_all(&root);
  }

  #[test]
  fn relative_paths_stay_inside_download_dir() {
    let root = Path::new("/tmp/streami-downloads");
    assert_eq!(
      abs_for_relative(root, "pack/episode.mp4"),
      Some(root.join("pack/episode.mp4"))
    );
    assert_eq!(abs_for_relative(root, "../escape.mp4"), None);
    assert_eq!(abs_for_relative(root, "/etc/passwd"), None);
    assert_eq!(abs_for_relative(root, ""), None);
    assert_eq!(
      file_relative_path(&root.join("pack"), root, Path::new("episode.mp4")),
      Some("pack/episode.mp4".to_string())
    );
  }
}

pub fn open_directory(path: &Path) -> anyhow::Result<()> {
  #[cfg(target_os = "linux")]
  {
    let status = std::process::Command::new("xdg-open").arg(path).status()?;
    if status.success() {
      return Ok(());
    }
    anyhow::bail!("Could not open the folder.");
  }
  #[cfg(target_os = "macos")]
  {
    let status = std::process::Command::new("open").arg(path).status()?;
    if status.success() {
      return Ok(());
    }
    anyhow::bail!("Could not open the folder.");
  }
  #[cfg(target_os = "windows")]
  {
    let status = std::process::Command::new("explorer").arg(path).status()?;
    if status.success() {
      return Ok(());
    }
    anyhow::bail!("Could not open the folder.");
  }
  #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
  {
    let _ = path;
    anyhow::bail!("Opening folders is not supported on this platform.");
  }
}

pub fn open_in_folder(path: &Path) -> anyhow::Result<()> {
  #[cfg(target_os = "linux")]
  {
    if let Ok(url) = url::Url::from_file_path(path) {
      let status = std::process::Command::new("dbus-send")
        .args([
          "--session",
          "--dest=org.freedesktop.FileManager1",
          "--type=method_call",
          "/org/freedesktop/FileManager1",
          "org.freedesktop.FileManager1.ShowItems",
          &format!("array:string:{url}"),
          "string:",
        ])
        .status();
      if matches!(status, Ok(value) if value.success()) {
        return Ok(());
      }
    }
    let parent = path.parent().unwrap_or(path);
    let status = std::process::Command::new("xdg-open").arg(parent).status()?;
    if status.success() {
      return Ok(());
    }
    anyhow::bail!("Could not open the folder.");
  }
  #[cfg(target_os = "macos")]
  {
    let status = std::process::Command::new("open").args(["-R", &path.to_string_lossy()]).status()?;
    if status.success() {
      return Ok(());
    }
    anyhow::bail!("Could not open the folder.");
  }
  #[cfg(target_os = "windows")]
  {
    let status = std::process::Command::new("explorer")
      .arg(format!("/select,{}", path.to_string_lossy()))
      .status()?;
    if status.success() {
      return Ok(());
    }
    anyhow::bail!("Could not open the folder.");
  }
  #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
  {
    let _ = path;
    anyhow::bail!("Showing files in a folder is not supported on this platform.");
  }
}
