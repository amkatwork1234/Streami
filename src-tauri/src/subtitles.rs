use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{anyhow, bail};
use librqbit::ManagedTorrent;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::catalog;
use crate::ffmpeg;
use crate::library;
use crate::state::{lock, AppState};

const SUBTITLE_EXTENSIONS: &[&str] = &["srt", "vtt", "ass", "ssa"];
const OPENSUBTITLES_BASE: &str = "https://opensubtitles-v3.strem.io";
const SUBTITLE_HOSTS: &[&str] = &["strem.io", "opensubtitles.org", "opensubtitles.com"];
const MAX_SUBTITLE_BYTES: usize = 10 * 1024 * 1024;
const MAX_SUBTITLE_OUTPUT: usize = 30 * 1024 * 1024;

const LANGUAGE_ALIASES: &[(&str, &str)] = &[
  ("eng", "en"),
  ("fre", "fr"),
  ("fra", "fr"),
  ("ger", "de"),
  ("deu", "de"),
  ("spa", "es"),
  ("ita", "it"),
  ("por", "pt"),
  ("rus", "ru"),
  ("jpn", "ja"),
  ("kor", "ko"),
  ("chi", "zh"),
  ("zho", "zh"),
  ("ara", "ar"),
  ("hin", "hi"),
  ("tur", "tr"),
  ("dut", "nl"),
  ("nld", "nl"),
  ("pol", "pl"),
  ("swe", "sv"),
  ("dan", "da"),
  ("nor", "no"),
  ("fin", "fi"),
  ("cze", "cs"),
  ("ces", "cs"),
  ("gre", "el"),
  ("ell", "el"),
  ("heb", "he"),
  ("ukr", "uk"),
  ("vie", "vi"),
  ("ind", "id"),
  ("may", "ms"),
  ("tha", "th"),
  ("bur", "my"),
  ("mya", "my"),
];

const LANGUAGE_CODES: &[&str] = &[
  "en", "fr", "de", "es", "it", "pt", "ru", "ja", "ko", "zh", "ar", "hi", "tr", "nl", "pl", "sv",
  "da", "no", "fi", "cs", "el", "he", "uk", "vi", "id", "ms", "th", "my",
];

fn language_name(code: &str) -> Option<&'static str> {
  match code {
    "en" => Some("English"),
    "fr" => Some("French"),
    "de" => Some("German"),
    "es" => Some("Spanish"),
    "it" => Some("Italian"),
    "pt" => Some("Portuguese"),
    "ru" => Some("Russian"),
    "ja" => Some("Japanese"),
    "ko" => Some("Korean"),
    "zh" => Some("Chinese"),
    "ar" => Some("Arabic"),
    "hi" => Some("Hindi"),
    "tr" => Some("Turkish"),
    "nl" => Some("Dutch"),
    "pl" => Some("Polish"),
    "sv" => Some("Swedish"),
    "da" => Some("Danish"),
    "no" => Some("Norwegian"),
    "fi" => Some("Finnish"),
    "cs" => Some("Czech"),
    "el" => Some("Greek"),
    "he" => Some("Hebrew"),
    "uk" => Some("Ukrainian"),
    "vi" => Some("Vietnamese"),
    "id" => Some("Indonesian"),
    "ms" => Some("Malay"),
    "th" => Some("Thai"),
    "my" => Some("Burmese"),
    _ => None,
  }
}

pub fn normalize_language(code: &str) -> Option<String> {
  let raw = code.trim().to_ascii_lowercase();
  if raw.is_empty() {
    return None;
  }
  if let Some((_, mapped)) = LANGUAGE_ALIASES.iter().find(|(alias, _)| *alias == raw) {
    return Some((*mapped).to_string());
  }
  if raw.len() == 2 && language_name(&raw).is_some() {
    return Some(raw);
  }
  None
}

pub fn language_label(code: &str) -> Option<String> {
  let normalized = normalize_language(code)?;
  Some(language_name(&normalized).unwrap_or(&normalized).to_string())
}

pub fn language_from_name(name: &str) -> Option<(String, String)> {
  let lower = name.to_ascii_lowercase();
  let tokens: Vec<&str> = lower
    .split(|character: char| !character.is_ascii_alphabetic())
    .filter(|token| !token.is_empty())
    .collect();
  for (alias, code) in LANGUAGE_ALIASES {
    if tokens.iter().any(|token| token == alias) {
      return Some(((*code).to_string(), language_name(code).unwrap_or(code).to_string()));
    }
  }
  for code in LANGUAGE_CODES {
    if tokens.iter().any(|token| token == code) {
      return Some(((*code).to_string(), language_name(code).unwrap_or(code).to_string()));
    }
  }
  None
}

pub fn is_subtitle_file(name: &str) -> bool {
  SUBTITLE_EXTENSIONS.contains(&ffmpeg::extension_of(name).as_str())
}

pub fn detect_subtitle_format(name: &str, text: &str) -> &'static str {
  static SCRIPT_INFO_RE: OnceLock<Regex> = OnceLock::new();
  static TIMING_RE: OnceLock<Regex> = OnceLock::new();
  let extension = ffmpeg::extension_of(name);
  if extension == "vtt" || text.trim_start().starts_with("WEBVTT") {
    return "vtt";
  }
  let script_info = SCRIPT_INFO_RE.get_or_init(|| Regex::new(r"(?i)\[Script Info\]").unwrap());
  if extension == "ass" || extension == "ssa" || script_info.is_match(text) {
    return "ass";
  }
  if extension == "srt" {
    return "srt";
  }
  let timing = TIMING_RE.get_or_init(|| Regex::new(r"\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->").unwrap());
  if timing.is_match(text) {
    return "srt";
  }
  "srt"
}

pub fn decode_subtitle_text(bytes: &[u8]) -> String {
  let text = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
    String::from_utf8_lossy(&bytes[3..]).into_owned()
  } else if bytes.starts_with(&[0xFF, 0xFE]) {
    let (decoded, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
    decoded.into_owned()
  } else if bytes.starts_with(&[0xFE, 0xFF]) {
    let (decoded, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
    decoded.into_owned()
  } else {
    match std::str::from_utf8(bytes) {
      Ok(text) => text.to_string(),
      Err(_) => {
        let (decoded, _, _) = encoding_rs::WINDOWS_1252.decode(bytes);
        decoded.into_owned()
      }
    }
  };
  text.strip_prefix('\u{FEFF}').unwrap_or(&text).to_string()
}

fn stem_of(name: &str) -> String {
  static EXT_RE: OnceLock<Regex> = OnceLock::new();
  let re = EXT_RE.get_or_init(|| Regex::new(r"\.[^.]+$").unwrap());
  re.replace(name, "").to_string()
}

pub fn delete_sidecar_subtitles(absolute_path: &Path) {
  let Some(directory) = absolute_path.parent() else {
    return;
  };
  let video_stem = stem_of(
    absolute_path
      .file_name()
      .and_then(|value| value.to_str())
      .unwrap_or_default(),
  )
  .to_lowercase();
  let Ok(entries) = std::fs::read_dir(directory) else {
    return;
  };
  for item in entries.flatten() {
    let name = item.file_name().to_string_lossy().to_string();
    if !is_subtitle_file(&name) {
      continue;
    }
    let stem = stem_of(&name).to_lowercase();
    if stem != video_stem && !stem.starts_with(&format!("{video_stem}.")) {
      continue;
    }
    if stem != video_stem {
      let suffix = &stem[video_stem.len() + 1..];
      if suffix != "sub" && normalize_language(suffix).is_none() {
        continue;
      }
    }
    let _ = std::fs::remove_file(item.path());
  }
}

pub fn rename_sidecar_files(old_video_path: &Path, new_video_path: &Path) -> Vec<(PathBuf, PathBuf)> {
  let mut renamed = Vec::new();
  let Some(directory) = old_video_path.parent() else {
    return renamed;
  };
  let old_base = old_video_path.with_extension("").to_string_lossy().to_string();
  let new_base = new_video_path.with_extension("").to_string_lossy().to_string();
  let Ok(entries) = std::fs::read_dir(directory) else {
    return renamed;
  };
  for item in entries.flatten() {
    let path = item.path();
    let name = item.file_name().to_string_lossy().to_string();
    if !is_subtitle_file(&name) {
      continue;
    }
    let path_text = path.to_string_lossy().to_string();
    let old_prefix = format!("{old_base}.");
    if !path_text.starts_with(&old_prefix) {
      continue;
    }
    let desired_text = format!("{new_base}{}", &path_text[old_base.len()..]);
    if desired_text == path_text {
      continue;
    }
    let target = library::unique_file_path(Path::new(&desired_text));
    if std::fs::rename(&path, &target).is_ok() {
      renamed.push((path, target));
    }
  }
  renamed
}

pub fn write_subtitle_next_to(
  video_path: &Path,
  text: &str,
  language: Option<&str>,
) -> anyhow::Result<PathBuf> {
  let base = video_path.with_extension("").to_string_lossy().to_string();
  let suffix = match language {
    Some(value) if !value.is_empty() => format!(
      ".{}",
      value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || *character == '-')
        .collect::<String>()
    ),
    _ => ".sub".to_string(),
  };
  let subtitle_path = PathBuf::from(format!("{base}{suffix}.vtt"));
  if let Some(parent) = subtitle_path.parent() {
    std::fs::create_dir_all(parent).map_err(|error| anyhow!("Could not save the subtitle: {error}"))?;
  }
  std::fs::write(&subtitle_path, text.as_bytes())
    .map_err(|error| anyhow!("Could not save the subtitle: {error}"))?;
  Ok(subtitle_path)
}

pub fn is_allowed_subtitle_url(value: &str) -> bool {
  let Ok(url) = url::Url::parse(value) else {
    return false;
  };
  if !url.username().is_empty() || url.password().is_some() {
    return false;
  }
  let host = url.host_str().unwrap_or("").to_ascii_lowercase();
  if std::env::var("STREAMI_SUBTITLE_ALLOW_LOCAL").ok().as_deref() == Some("1")
    && url.scheme() == "http"
    && matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1")
  {
    return true;
  }
  if url.scheme() != "https" {
    return false;
  }
  SUBTITLE_HOSTS
    .iter()
    .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

pub fn normalize_title(value: &str) -> String {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"[^a-z0-9]+").unwrap());
  re.replace_all(&value.to_ascii_lowercase(), " ").trim().to_string()
}

pub fn tokenize_release(value: &str) -> HashSet<String> {
  normalize_title(value)
    .split_whitespace()
    .filter(|token| token.len() >= 3)
    .map(|token| token.to_string())
    .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TitleCandidates {
  pub title: String,
  pub year: Option<String>,
  pub episode: Option<(u32, u32)>,
}

struct TitleRegexes {
  ext: Regex,
  sxe: Regex,
  x: Regex,
  year: Regex,
  bracket: Regex,
  paren: Regex,
  dash: Regex,
  cuts: Vec<Regex>,
  noise: Regex,
  se: Regex,
  dots: Regex,
  ws: Regex,
}

fn title_regexes() -> &'static TitleRegexes {
  static REGEXES: OnceLock<TitleRegexes> = OnceLock::new();
  REGEXES.get_or_init(|| TitleRegexes {
    ext: Regex::new(r"(?i)\.[a-z0-9]{2,5}$").unwrap(),
    sxe: Regex::new(r"(?i)(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,2})(?:[^a-z0-9]|$)").unwrap(),
    x: Regex::new(r"(?i)(?:^|[^0-9])(\d{1,2})x(\d{1,2})(?:[^0-9]|$)").unwrap(),
    year: Regex::new(r"(?:^|[^0-9])((?:19|20)\d{2})(?:[^0-9]|$)").unwrap(),
    bracket: Regex::new(r"\[[^\]]*\]").unwrap(),
    paren: Regex::new(r"\([^)]*\)").unwrap(),
    dash: Regex::new(r"(?:^|[\s._-])-\s*(\d{1,3})(?:\D|$)").unwrap(),
    cuts: vec![
      Regex::new(r"(?i)(?:^|[^a-z0-9])s\d{1,2}[\s._-]*e\d{1,2}(?:[^a-z0-9]|$)").unwrap(),
      Regex::new(r"(?i)(?:^|[^0-9])\d{1,2}x\d{1,2}(?:[^0-9]|$)").unwrap(),
      Regex::new(r"(?i)(?:^|[^a-z0-9])s\d{1,2}(?:[^a-z0-9]|$)").unwrap(),
      Regex::new(r"(?i)(?:^|[^a-z0-9])e\d{1,2}(?:[^a-z0-9]|$)").unwrap(),
      Regex::new(r"(?:^|[\s._-])-\s*\d{1,3}(?:\D|$)").unwrap(),
      Regex::new(r"(?:^|[^0-9])(?:19|20)\d{2}(?:[^0-9]|$)").unwrap(),
    ],
    noise: Regex::new(r"(?i)\b(2160p|1080p|720p|480p|4k|uhd|webrip|web|dl|bluray|blu|ray|brrip|bdrip|hdtv|dvdrip|remux|x264|x265|h264|h265|hevc|av1|aac|ac3|eac3|ddp|dd|10bit|8bit|hdr|dv|dolby|vision|atmos|proper|repack|extended|unrated|multi|dual|subs|eng|ita|ger|fre|spa)\b").unwrap(),
    se: Regex::new(r"(?i)\b(s\d{1,2}e\d{1,2}|s\d{1,2}(?:[- ]?s\d{1,2})?|e\d{1,2})\b").unwrap(),
    dots: Regex::new(r"[._]+").unwrap(),
    ws: Regex::new(r"\s+").unwrap(),
  })
}

fn next_char_boundary(text: &str, mut index: usize) -> usize {
  index = index.min(text.len());
  while index < text.len() && !text.is_char_boundary(index) {
    index += 1;
  }
  index
}

fn first_marker_index(text: &str, re: &Regex) -> i64 {
  let mut start = 0usize;
  loop {
    let Some(found) = re.find_at(text, start) else {
      return -1;
    };
    if found.start() > 0 {
      return found.start() as i64;
    }
    start = next_char_boundary(text, 1);
  }
}

pub fn title_candidates(hint: &str) -> TitleCandidates {
  let re = title_regexes();
  let raw = re.ext.replace(hint, "").to_string();
  let sxe = re.sxe.captures(&raw).or_else(|| re.x.captures(&raw));
  let year = re
    .year
    .captures(&raw)
    .and_then(|captures| captures.get(1))
    .map(|value| value.as_str().to_string());

  let text = re.bracket.replace_all(&raw, " ");
  let text = re.paren.replace_all(&text, " ").to_string();
  let dash = re
    .dash
    .captures(&text)
    .and_then(|captures| captures.get(1))
    .and_then(|value| value.as_str().parse::<u32>().ok());

  let cuts: Vec<usize> = re
    .cuts
    .iter()
    .map(|regex| first_marker_index(&text, regex))
    .filter(|index| *index > 0)
    .map(|index| index as usize)
    .collect();
  let cut = cuts.into_iter().min().unwrap_or(text.len());

  let mut title = re.dots.replace_all(&text[..cut], " ").to_string();
  title = re.noise.replace_all(&title, " ").to_string();
  title = re.se.replace_all(&title, " ").to_string();
  title = re.ws.replace_all(&title, " ").trim().to_string();

  let episode = if let Some(captures) = sxe {
    let season = captures.get(1).and_then(|value| value.as_str().parse::<u32>().ok());
    let episode = captures.get(2).and_then(|value| value.as_str().parse::<u32>().ok());
    match (season, episode) {
      (Some(season), Some(episode)) => Some((season, episode)),
      _ => None,
    }
  } else {
    dash.map(|episode| (1, episode))
  };

  TitleCandidates { title, year, episode }
}

#[derive(Debug, Clone)]
pub struct OnlineSubtitle {
  pub url: String,
  pub file_name: String,
  pub release_group: String,
  pub language: Option<String>,
  pub label: String,
  pub score: i32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSubtitleOptions {
  pub hint: Option<String>,
  pub query: Option<String>,
  pub preferred_language: Option<String>,
  pub imdb_id: Option<String>,
  pub imdb_type: Option<String>,
}

struct ResolvedVideo {
  kind: String,
  video_id: String,
  title: String,
}

enum SubtitleTarget {
  Torrent { info_hash: String, file_index: usize },
  Library { id: String },
}

fn parse_target(value: &Value) -> Option<SubtitleTarget> {
  let kind = value.get("kind")?.as_str()?;
  match kind {
    "torrent" => {
      let info_hash = value.get("infoHash")?.as_str()?.to_string();
      let file_index = match value.get("fileIndex")? {
        Value::Number(number) => number.as_u64()? as usize,
        Value::String(text) => text.parse::<usize>().ok()?,
        _ => return None,
      };
      Some(SubtitleTarget::Torrent { info_hash, file_index })
    }
    "library" => {
      let id = value.get("id")?.as_str()?.to_string();
      Some(SubtitleTarget::Library { id })
    }
    _ => None,
  }
}

fn target_key(value: &Value) -> Option<String> {
  match parse_target(value)? {
    SubtitleTarget::Torrent { info_hash, file_index } => Some(format!("torrent:{info_hash}:{file_index}")),
    SubtitleTarget::Library { id } => Some(format!("library:{id}")),
  }
}

fn opensubtitles_base() -> String {
  std::env::var("STREAMI_OPENSUBTITLES_BASE")
    .unwrap_or_else(|_| OPENSUBTITLES_BASE.to_string())
    .trim_end_matches('/')
    .to_string()
}

fn subtitle_client() -> &'static reqwest::Client {
  static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
  CLIENT.get_or_init(|| {
    crate::http::client_builder(Duration::from_secs(30))
      .build()
      .unwrap_or_else(|_| reqwest::Client::new())
  })
}

async fn fetch_subtitle_json(url: &str) -> anyhow::Result<Value> {
  let response = subtitle_client()
    .get(url)
    .timeout(Duration::from_secs(15))
    .header("accept", "application/json")
    .send()
    .await
    .map_err(|error| {
      if error.is_timeout() {
        anyhow!("The subtitle service took too long to answer.")
      } else {
        anyhow!("Could not reach the subtitle service.")
      }
    })?;
  let status = response.status();
  if !status.is_success() {
    bail!("The subtitle service answered with HTTP {}.", status.as_u16());
  }
  response
    .json::<Value>()
    .await
    .map_err(|error| anyhow!("The subtitle service sent an invalid response: {error}"))
}

async fn fetch_subtitle_file(url: &str, limit: usize) -> anyhow::Result<Vec<u8>> {
  if !is_allowed_subtitle_url(url) {
    bail!("That subtitle link is not valid.");
  }
  let response = subtitle_client()
    .get(url)
    .header("accept", "text/plain, application/x-subrip, */*")
    .send()
    .await
    .map_err(|error| {
      if error.is_timeout() {
        anyhow!("The subtitle download took too long.")
      } else {
        anyhow!("Could not download the subtitle.")
      }
    })?;
  let status = response.status();
  if !status.is_success() {
    bail!("The subtitle file answered with HTTP {}.", status.as_u16());
  }
  if let Some(length) = response.content_length() {
    if length > limit as u64 {
      bail!("The subtitle file is too large.");
    }
  }
  let bytes = response
    .bytes()
    .await
    .map_err(|_| anyhow!("Could not download the subtitle."))?;
  if bytes.is_empty() {
    bail!("The subtitle file is empty.");
  }
  if bytes.len() > limit {
    bail!("The subtitle file is too large.");
  }
  Ok(bytes.to_vec())
}

async fn run_ffmpeg_pipe(
  ffmpeg: &Path,
  args: &[String],
  input: Vec<u8>,
  limit: usize,
  timeout: Duration,
) -> anyhow::Result<Vec<u8>> {
  let mut command = Command::new(ffmpeg);
  command
    .args(args)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
  let mut child = command.spawn().map_err(|_| anyhow!("ffmpeg is not available."))?;
  let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("ffmpeg is not available."))?;
  let mut stdout = child.stdout.take().ok_or_else(|| anyhow!("ffmpeg is not available."))?;
  let mut stderr = child.stderr.take().ok_or_else(|| anyhow!("ffmpeg is not available."))?;
  let write_task = tokio::spawn(async move {
    if !input.is_empty() {
      let _ = stdin.write_all(&input).await;
    }
    let _ = stdin.shutdown().await;
  });
  let stderr_task = tokio::spawn(async move {
    let mut text = String::new();
    let mut buffer = [0u8; 4096];
    loop {
      match stderr.read(&mut buffer).await {
        Ok(0) | Err(_) => break,
        Ok(read) => {
          text.push_str(&String::from_utf8_lossy(&buffer[..read]));
          if text.len() > 4000 {
            let start = text.len() - 2000;
            let start = text
              .char_indices()
              .find(|(index, _)| *index >= start)
              .map(|(index, _)| index)
              .unwrap_or(0);
            text = text[start..].to_string();
          }
        }
      }
    }
    text
  });
  let work = async {
    let mut output = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
      let read = stdout
        .read(&mut buffer)
        .await
        .map_err(|_| anyhow!("Subtitle conversion failed."))?;
      if read == 0 {
        break;
      }
      if output.len() + read > limit {
        bail!("The subtitle output is too large.");
      }
      output.extend_from_slice(&buffer[..read]);
    }
    let status = child
      .wait()
      .await
      .map_err(|_| anyhow!("Subtitle conversion failed."))?;
    let stderr_text = stderr_task.await.unwrap_or_default();
    if !status.success() {
      let message = stderr_text.trim();
      if message.is_empty() {
        bail!("ffmpeg exited with code {}.", status.code().unwrap_or(-1));
      }
      bail!("{message}");
    }
    Ok::<Vec<u8>, anyhow::Error>(output)
  };
  let result = tokio::time::timeout(timeout, work).await;
  let _ = write_task.await;
  match result {
    Ok(value) => value,
    Err(_) => bail!("Subtitle conversion took too long."),
  }
}

fn srt_to_vtt(text: &str) -> String {
  let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
  let mut out = String::from("WEBVTT\n\n");
  for line in normalized.lines() {
    if line.contains("-->") {
      out.push_str(&line.replace(',', "."));
    } else {
      out.push_str(line);
    }
    out.push('\n');
  }
  out
}

fn ass_time_to_vtt(value: &str) -> Option<String> {
  let mut parts = value.trim().split(':');
  let hours = parts.next()?.trim().parse::<u32>().ok()?;
  let minutes = parts.next()?.trim().parse::<u32>().ok()?;
  let seconds_part = parts.next()?.trim();
  let (seconds, fraction) = seconds_part
    .split_once('.')
    .or_else(|| seconds_part.split_once(','))?;
  let seconds = seconds.trim().parse::<u32>().ok()?;
  let fraction = fraction.trim();
  let millis = match fraction.len() {
    0 => 0,
    1 => fraction.parse::<u32>().ok()? * 100,
    2 => fraction.parse::<u32>().ok()? * 10,
    _ => fraction.chars().take(3).collect::<String>().parse::<u32>().ok()?,
  };
  Some(format!("{hours:02}:{minutes:02}:{seconds:02}.{millis:03}"))
}

fn clean_ass_text(text: &str) -> String {
  let mut out = String::new();
  let mut in_braces = false;
  let mut chars = text.chars().peekable();
  while let Some(ch) = chars.next() {
    if in_braces {
      if ch == '}' {
        in_braces = false;
      }
      continue;
    }
    if ch == '{' {
      in_braces = true;
      continue;
    }
    if ch == '\\' {
      match chars.peek().copied() {
        Some('N') | Some('n') => {
          chars.next();
          out.push('\n');
          continue;
        }
        Some('h') => {
          chars.next();
          out.push(' ');
          continue;
        }
        _ => {}
      }
    }
    out.push(ch);
  }
  out.trim().to_string()
}

fn ass_to_vtt(text: &str) -> String {
  let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
  let mut out = String::from("WEBVTT\n\n");
  let mut in_events = false;
  let mut fields: Vec<String> = Vec::new();
  for raw in normalized.lines() {
    let line = raw.trim();
    if line.starts_with('[') {
      in_events = line.eq_ignore_ascii_case("[Events]");
      continue;
    }
    if !in_events {
      continue;
    }
    if let Some(rest) = line.strip_prefix("Format:") {
      fields = rest
        .split(',')
        .map(|field| field.trim().to_ascii_lowercase())
        .collect();
      continue;
    }
    let Some(rest) = line.strip_prefix("Dialogue:") else {
      continue;
    };
    if fields.is_empty() {
      continue;
    }
    let parts: Vec<&str> = rest.splitn(fields.len(), ',').collect();
    if parts.len() < fields.len() {
      continue;
    }
    let field = |name: &str| {
      fields
        .iter()
        .position(|item| item == name)
        .and_then(|index| parts.get(index).copied())
    };
    let Some(start) = field("start").and_then(ass_time_to_vtt) else {
      continue;
    };
    let Some(end) = field("end").and_then(ass_time_to_vtt) else {
      continue;
    };
    let cue = clean_ass_text(field("text").unwrap_or(""));
    if cue.is_empty() {
      continue;
    }
    out.push_str(&format!("{start} --> {end}\n{cue}\n\n"));
  }
  out
}

pub async fn to_vtt(
  ffmpeg_path: Option<&Path>,
  bytes: &[u8],
  name: &str,
) -> anyhow::Result<String> {
  let text = decode_subtitle_text(bytes);
  let format = detect_subtitle_format(name, &text);
  if format == "vtt" {
    if text.trim_start().starts_with("WEBVTT") {
      return Ok(text);
    }
    return Ok(format!("WEBVTT\n\n{text}"));
  }
  let Some(ffmpeg_path) = ffmpeg_path else {
    return Ok(if format == "ass" {
      ass_to_vtt(&text)
    } else {
      srt_to_vtt(&text)
    });
  };
  let demuxer = if format == "ass" { "ass" } else { "srt" };
  let args = vec![
    "-hide_banner".to_string(),
    "-loglevel".to_string(),
    "error".to_string(),
    "-f".to_string(),
    demuxer.to_string(),
    "-i".to_string(),
    "pipe:0".to_string(),
    "-f".to_string(),
    "webvtt".to_string(),
    "pipe:1".to_string(),
  ];
  let output = run_ffmpeg_pipe(
    ffmpeg_path,
    &args,
    text.into_bytes(),
    MAX_SUBTITLE_OUTPUT,
    Duration::from_secs(30),
  )
  .await?;
  Ok(String::from_utf8_lossy(&output).into_owned())
}

async fn read_torrent_file(
  handle: &Arc<ManagedTorrent>,
  index: usize,
  limit: usize,
) -> anyhow::Result<Vec<u8>> {
  let stream = handle
    .clone()
    .stream(index)
    .await
    .map_err(|_| anyhow!("Could not read the subtitle file."))?;
  let mut buffer = Vec::new();
  let read = async {
    let mut limited = stream.take((limit + 1) as u64);
    limited.read_to_end(&mut buffer).await?;
    Ok::<(), std::io::Error>(())
  };
  match tokio::time::timeout(Duration::from_secs(30), read).await {
    Ok(Ok(())) => {}
    Ok(Err(_)) => bail!("Could not read the subtitle file."),
    Err(_) => bail!("The subtitle file took too long to download."),
  }
  if buffer.len() > limit {
    bail!("The subtitle file is too large.");
  }
  Ok(buffer)
}

fn online_search_hint(query: Option<&str>, hint: &str) -> String {
  match query.map(str::trim).filter(|value| !value.is_empty()) {
    Some(query) => match library::episode_from_hint(hint) {
      Some((season, episode)) if library::episode_from_hint(query).is_none() => {
        format!("{query} S{season:02}E{episode:02}")
      }
      _ => query.to_string(),
    },
    None => hint.to_string(),
  }
}

fn online_scoring_hint(query: Option<&str>, hint: &str) -> String {
  match query.map(str::trim).filter(|value| !value.is_empty()) {
    Some(query) => format!("{query} {hint}"),
    None => hint.to_string(),
  }
}

async fn resolve_online_video_id(hint: &str) -> anyhow::Result<Option<ResolvedVideo>> {
  let candidates = title_candidates(hint);
  if candidates.title.chars().count() < 2 {
    return Ok(None);
  }
  let kind = if candidates.episode.is_some() { "series" } else { "movie" };
  let base = catalog::cinemeta_base();
  let url = format!(
    "{}/catalog/{}/top/search={}.json",
    base.trim_end_matches('/'),
    kind,
    catalog::encode_component(&candidates.title)
  );
  let payload = fetch_subtitle_json(&url).await?;
  let metas = payload
    .get("metas")
    .and_then(Value::as_array)
    .cloned()
    .unwrap_or_default();
  let wanted = normalize_title(&candidates.title);
  let mut best: Option<(i32, String, String)> = None;
  for meta in metas {
    let id = meta
      .get("imdb_id")
      .and_then(Value::as_str)
      .or_else(|| meta.get("id").and_then(Value::as_str))
      .unwrap_or("");
    if !catalog::is_imdb_id(id) {
      continue;
    }
    let name = normalize_title(meta.get("name").and_then(Value::as_str).unwrap_or(""));
    let mut score = if name == wanted {
      60
    } else if name.contains(&wanted) || wanted.contains(&name) {
      30
    } else {
      continue;
    };
    let meta_year = meta
      .get("releaseInfo")
      .and_then(Value::as_str)
      .or_else(|| meta.get("year").and_then(Value::as_str))
      .unwrap_or("");
    if let Some(year) = &candidates.year {
      if meta_year.starts_with(year) {
        score += 40;
      }
    }
    if best
      .as_ref()
      .map(|(best_score, _, _)| score > *best_score)
      .unwrap_or(true)
    {
      best = Some((
        score,
        id.to_string(),
        meta
          .get("name")
          .and_then(Value::as_str)
          .unwrap_or(candidates.title.as_str())
          .to_string(),
      ));
    }
  }
  let Some((score, id, name)) = best else {
    return Ok(None);
  };
  if score < 30 {
    return Ok(None);
  }
  let video_id = if let Some((season, episode)) = candidates.episode {
    format!("{id}:{season}:{episode}")
  } else {
    id
  };
  Ok(Some(ResolvedVideo {
    kind: kind.to_string(),
    video_id,
    title: name,
  }))
}

impl AppState {
  pub async fn list_subtitles(&self, target: &Value) -> anyhow::Result<Value> {
    let target = parse_target(target).ok_or_else(|| anyhow!("Unknown subtitle source."))?;
    match target {
      SubtitleTarget::Torrent { info_hash, file_index } => {
        let entry = self.get_entry(&info_hash)?;
        let file_infos = entry
          .handle
          .with_metadata(|metadata| {
            metadata
              .file_infos
              .iter()
              .map(|file| (file.relative_filename.clone(), file.len))
              .collect::<Vec<_>>()
          })
          .map_err(|_| anyhow!("This torrent is still loading. Try again in a moment."))?;
        let Some((video_path, _)) = file_infos.get(file_index) else {
          bail!("This file is not in the torrent.");
        };
        let video_name = video_path
          .file_name()
          .and_then(|value| value.to_str())
          .unwrap_or_default()
          .to_string();
        let video_stem = stem_of(&video_name).to_lowercase();
        let mut items: Vec<(u8, Value)> = Vec::new();
        for (index, (path, _)) in file_infos.iter().enumerate() {
          let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();
          if !is_subtitle_file(&name) {
            continue;
          }
          let stem = stem_of(&name).to_lowercase();
          let related = !video_stem.is_empty()
            && !stem.is_empty()
            && (stem.contains(&video_stem) || video_stem.contains(&stem));
          let label = path.to_string_lossy().replace('\\', "/");
          let language = language_from_name(&name).map(|(code, _)| code);
          items.push((
            if related { 0 } else { 1 },
            json!({
              "id": format!("file:{index}"),
              "label": label,
              "language": language,
            }),
          ));
        }
        items.sort_by(|left, right| {
          left
            .0
            .cmp(&right.0)
            .then_with(|| {
              left.1["label"]
                .as_str()
                .unwrap_or("")
                .cmp(right.1["label"].as_str().unwrap_or(""))
            })
        });
        Ok(Value::Array(
          items.into_iter().take(30).map(|(_, item)| item).collect(),
        ))
      }
      SubtitleTarget::Library { id } => {
        let entry = self
          .library_entry(&id)
          .ok_or_else(|| anyhow!("This video is not in your Library."))?;
        let absolute_path = self
          .library_entry_path(&entry)
          .ok_or_else(|| anyhow!("The file path is not valid."))?;
        let Ok(metadata) = std::fs::metadata(&absolute_path) else {
          return Ok(json!([]));
        };
        if !metadata.is_file() {
          return Ok(json!([]));
        }
        let mtime_ms = metadata
          .modified()
          .ok()
          .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
          .map(|duration| duration.as_millis())
          .unwrap_or(0);
        let probe_key = format!("local:{}:{}:{}", entry.id, metadata.len(), mtime_ms);
        let input = absolute_path.to_string_lossy().to_string();
        let probe = self
          .probe_media(&input, &probe_key, Duration::from_secs(15))
          .await;
        let mut items: Vec<(u8, Value)> = Vec::new();
        if let Some(probe) = probe {
          for subtitle in probe.subtitles {
            let code = subtitle.language.as_deref().and_then(normalize_language);
            let label = format!(
              "Embedded {}{} ({})",
              subtitle.ordinal + 1,
              code
                .as_deref()
                .and_then(language_label)
                .map(|label| format!(" · {label}"))
                .unwrap_or_default(),
              subtitle.codec
            );
            items.push((
              0,
              json!({
                "id": format!("embedded:{}", subtitle.ordinal),
                "label": label,
                "language": code,
              }),
            ));
          }
        }
        let directory = absolute_path.parent().unwrap_or_else(|| Path::new("."));
        let video_stem = stem_of(
          absolute_path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default(),
        )
        .to_lowercase();
        if let Ok(entries) = std::fs::read_dir(directory) {
          for item in entries.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if !is_subtitle_file(&name) {
              continue;
            }
            let stem = stem_of(&name).to_lowercase();
            let related = stem.starts_with(&video_stem);
            let language = language_from_name(&name).map(|(code, _)| code);
            items.push((
              if related { 0 } else { 2 },
              json!({
                "id": format!("sidecar:{name}"),
                "label": name,
                "language": language,
              }),
            ));
          }
        }
        items.sort_by(|left, right| {
          left
            .0
            .cmp(&right.0)
            .then_with(|| {
              left.1["label"]
                .as_str()
                .unwrap_or("")
                .cmp(right.1["label"].as_str().unwrap_or(""))
            })
        });
        Ok(Value::Array(
          items.into_iter().take(30).map(|(_, item)| item).collect(),
        ))
      }
    }
  }

  pub async fn load_subtitle(&self, target: &Value, subtitle_id: &str) -> anyhow::Result<Value> {
    let id = subtitle_id.to_string();
    if let Some(rest) = id.strip_prefix("online:") {
      let target_key = target_key(target)
        .ok_or_else(|| anyhow!("That subtitle is no longer available. Search again."))?;
      let index = rest
        .parse::<usize>()
        .map_err(|_| anyhow!("That subtitle is no longer available. Search again."))?;
      let result = lock(&self.online_subtitles)
        .get(&target_key)
        .and_then(|items| items.get(index))
        .cloned()
        .ok_or_else(|| anyhow!("That subtitle is no longer available. Search again."))?;
      let bytes = fetch_subtitle_file(&result.url, MAX_SUBTITLE_BYTES).await?;
      let name = if result.file_name.is_empty() {
        result.label.clone()
      } else {
        result.file_name.clone()
      };
      let vtt = to_vtt(self.ffmpeg.as_deref(), &bytes, &name).await?;
      return Ok(json!({
        "label": name,
        "language": result.language,
        "vtt": vtt,
      }));
    }

    let target = parse_target(target).ok_or_else(|| anyhow!("That subtitle is not available."))?;
    match target {
      SubtitleTarget::Torrent { info_hash, .. } => {
        let entry = self.get_entry(&info_hash)?;
        let Some(index) = id
          .strip_prefix("file:")
          .and_then(|value| value.parse::<usize>().ok())
        else {
          bail!("That subtitle is not available.");
        };
        let file_name = entry
          .handle
          .with_metadata(|metadata| {
            metadata.file_infos.get(index).map(|file| {
              file
                .relative_filename
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_string()
            })
          })
          .map_err(|_| anyhow!("This torrent is still loading. Try again in a moment."))?
          .unwrap_or_default();
        if file_name.is_empty() || !is_subtitle_file(&file_name) {
          bail!("That subtitle is not available.");
        }
        let bytes = read_torrent_file(&entry.handle, index, MAX_SUBTITLE_BYTES).await?;
        let vtt = to_vtt(self.ffmpeg.as_deref(), &bytes, &file_name).await?;
        return Ok(json!({
          "label": file_name,
          "language": language_from_name(&file_name).map(|(code, _)| code),
          "vtt": vtt,
        }));
      }
      SubtitleTarget::Library { id: entry_id } => {
        let entry = self
          .library_entry(&entry_id)
          .ok_or_else(|| anyhow!("This video is not in your Library."))?;
        let absolute_path = self
          .library_entry_path(&entry)
          .ok_or_else(|| anyhow!("The file path is not valid."))?;
        if let Some(ordinal) = id
          .strip_prefix("embedded:")
          .and_then(|value| value.parse::<usize>().ok())
        {
          let vtt = self.extract_embedded_subtitle(&absolute_path, ordinal).await?;
          return Ok(json!({
            "label": format!("Embedded {}", ordinal + 1),
            "language": null,
            "vtt": vtt,
          }));
        }
        if let Some(name) = id.strip_prefix("sidecar:") {
          let mut components = Path::new(name).components();
          let safe_name = matches!(
            (components.next(), components.next()),
            (Some(std::path::Component::Normal(_)), None)
          );
          if name.is_empty() || !safe_name || !is_subtitle_file(name) {
            bail!("That subtitle is not available.");
          }
          let file_path = absolute_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(name);
          let metadata = std::fs::metadata(&file_path)
            .map_err(|_| anyhow!("That subtitle file is missing."))?;
          if !metadata.is_file() {
            bail!("That subtitle file is missing.");
          }
          if metadata.len() > MAX_SUBTITLE_BYTES as u64 {
            bail!("That subtitle file is too large.");
          }
          let bytes = std::fs::read(&file_path)
            .map_err(|_| anyhow!("That subtitle file is missing."))?;
          let vtt = to_vtt(self.ffmpeg.as_deref(), &bytes, name).await?;
          return Ok(json!({
            "label": name,
            "language": language_from_name(name).map(|(code, _)| code),
            "vtt": vtt,
          }));
        }
      }
    }
    bail!("That subtitle is not available.")
  }

  pub async fn subtitle_from_file(
    &self,
    file_path: &Path,
    bytes: Vec<u8>,
  ) -> anyhow::Result<Value> {
    let name = file_path
      .file_name()
      .map(|value| value.to_string_lossy().to_string())
      .unwrap_or_else(|| "subtitle".to_string());
    if !is_subtitle_file(&name) {
      bail!("That is not a subtitle file.");
    }
    if bytes.is_empty() {
      bail!("That subtitle file is empty.");
    }
    if bytes.len() > MAX_SUBTITLE_BYTES {
      bail!("That subtitle file is too large.");
    }
    let vtt = to_vtt(self.ffmpeg.as_deref(), &bytes, &name).await?;
    Ok(json!({
      "label": name,
      "language": language_from_name(&name).map(|(code, _)| code),
      "vtt": vtt,
    }))
  }

  pub async fn download_with_subtitle(
    &self,
    target: &Value,
    payload: &Value,
  ) -> anyhow::Result<Value> {
    let vtt = payload.get("vtt").and_then(Value::as_str).unwrap_or("");
    if vtt.is_empty() {
      bail!("Choose a subtitle first.");
    }
    let language = payload.get("language").and_then(Value::as_str);
    let target = parse_target(target).ok_or_else(|| anyhow!("Unknown subtitle source."))?;
    match target {
      SubtitleTarget::Torrent { info_hash, file_index } => {
        let entry = self.get_entry(&info_hash)?;
        let relative_filename = entry
          .handle
          .with_metadata(|metadata| {
            metadata
              .file_infos
              .get(file_index)
              .map(|file| file.relative_filename.clone())
          })
          .map_err(|_| anyhow!("This torrent is still loading. Try again in a moment."))?
          .ok_or_else(|| anyhow!("This file is not in the torrent."))?;
        let relative_path = library::file_relative_path(
          entry.handle.output_folder(),
          &self.download_dir,
          &relative_filename,
        )
        .ok_or_else(|| anyhow!("The file path is not safe."))?;
        let absolute_path = library::abs_for_relative(&self.download_dir, &relative_path)
          .ok_or_else(|| anyhow!("The file path is not safe."))?;
        match self.download_files(&info_hash, vec![file_index]).await {
          Ok(_) => {}
          Err(error) if error.to_string().to_ascii_lowercase().contains("already") => {}
          Err(error) => return Err(error),
        }
        let subtitle_path = write_subtitle_next_to(&absolute_path, vtt, language)?;
        {
          let mut sidecars = lock(&self.sidecar_subtitles);
          let paths = sidecars.entry(info_hash.clone()).or_default();
          if !paths.contains(&subtitle_path) {
            paths.push(subtitle_path.clone());
          }
        }
        Ok(json!({
          "subtitlePath": subtitle_path.to_string_lossy(),
          "downloading": true,
        }))
      }
      SubtitleTarget::Library { id } => {
        let entry = self
          .library_entry(&id)
          .ok_or_else(|| anyhow!("This video is not in your Library."))?;
        let absolute_path = self
          .library_entry_path(&entry)
          .ok_or_else(|| anyhow!("The file path is not safe."))?;
        let subtitle_path = write_subtitle_next_to(&absolute_path, vtt, language)?;
        Ok(json!({
          "subtitlePath": subtitle_path.to_string_lossy(),
          "downloading": false,
        }))
      }
    }
  }

  pub async fn search_online_subtitles(
    &self,
    target: &Value,
    options: &OnlineSubtitleOptions,
  ) -> anyhow::Result<Value> {
    let target_key = target_key(target).ok_or_else(|| anyhow!("Unknown subtitle source."))?;
    let hint = options.hint.as_deref().unwrap_or("");
    let query = options
      .query
      .as_deref()
      .map(str::trim)
      .filter(|value| !value.is_empty());
    let preferred = options
      .preferred_language
      .as_deref()
      .and_then(normalize_language)
      .unwrap_or_else(|| "en".to_string());
    let preferred_id = if query.is_some() {
      None
    } else {
      options
        .imdb_id
        .as_deref()
        .filter(|id| catalog::is_imdb_id(id))
    };
    let mut resolved: Option<ResolvedVideo> = None;
    if let Some(id) = preferred_id {
      if options.imdb_type.as_deref() != Some("series") {
        resolved = Some(ResolvedVideo {
          kind: "movie".to_string(),
          video_id: id.to_string(),
          title: String::new(),
        });
      } else if let Some((season, episode)) = library::episode_from_hint(hint) {
        resolved = Some(ResolvedVideo {
          kind: "series".to_string(),
          video_id: format!("{id}:{season}:{episode}"),
          title: String::new(),
        });
      }
    }
    if resolved.is_none() {
      let search_hint = online_search_hint(query, hint);
      resolved = resolve_online_video_id(&search_hint).await?;
    }
    let Some(resolved) = resolved else {
      lock(&self.online_subtitles).remove(&target_key);
      return Ok(json!({
        "tracks": [],
        "defaultId": null,
        "resolvedTitle": null,
      }));
    };

    let base = opensubtitles_base();
    let url = format!("{base}/subtitles/{}/{}.json", resolved.kind, resolved.video_id);
    let payload = fetch_subtitle_json(&url).await?;
    let entries = payload
      .get("subtitles")
      .and_then(Value::as_array)
      .cloned()
      .unwrap_or_default();
    let scoring_hint = online_scoring_hint(query, hint);
    let hint_tokens = tokenize_release(&scoring_hint);
    let mut results: Vec<OnlineSubtitle> = Vec::new();
    for entry in entries {
      let Some(url) = entry.get("url").and_then(Value::as_str) else {
        continue;
      };
      if !is_allowed_subtitle_url(url) {
        continue;
      }
      let language = entry
        .get("lang")
        .and_then(Value::as_str)
        .and_then(normalize_language);
      let mut score = if language.as_deref() == Some(preferred.as_str()) {
        100
      } else if language.as_deref() == Some("en") {
        40
      } else {
        0
      };
      let release_text = [
        "movieReleaseName",
        "subtitleFileName",
        "releaseGroup",
        "releaseFormat",
      ]
      .iter()
      .filter_map(|key| entry.get(*key).and_then(Value::as_str))
      .collect::<Vec<_>>()
      .join(" ");
      let sub_tokens = tokenize_release(&release_text);
      let matches = sub_tokens
        .iter()
        .filter(|token| hint_tokens.contains(*token))
        .count()
        .min(10);
      score += (matches as i32) * 5;
      let encoding = entry
        .get("SubEncoding")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
      if encoding.contains("utf8") || encoding.contains("utf-8") {
        score += 2;
      }
      let file_name = entry
        .get("subtitleFileName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
      let release_group = entry
        .get("releaseGroup")
        .and_then(Value::as_str)
        .unwrap_or("");
      let language_label_text = language
        .as_deref()
        .and_then(language_label)
        .unwrap_or_else(|| {
          entry
            .get("lang")
            .and_then(Value::as_str)
            .unwrap_or("Unknown")
            .to_ascii_uppercase()
        });
      let mut label = language_label_text;
      if !release_group.is_empty() {
        label.push_str(&format!(" · {release_group}"));
      }
      if !file_name.is_empty() {
        label.push_str(&format!(" · {file_name}"));
      }
      results.push(OnlineSubtitle {
        url: url.to_string(),
        file_name,
        release_group: release_group.to_string(),
        language,
        label,
        score,
      });
    }
    results.sort_by(|left, right| right.score.cmp(&left.score));
    {
      let mut map = lock(&self.online_subtitles);
      map.insert(target_key, results.clone());
      while map.len() > 50 {
        if let Some(first) = map.keys().next().cloned() {
          map.remove(&first);
        } else {
          break;
        }
      }
    }
    let tracks: Vec<Value> = results
      .iter()
      .take(40)
      .enumerate()
      .map(|(index, item)| {
        json!({
          "id": format!("online:{index}"),
          "label": item.label,
          "language": item.language,
          "fileName": item.file_name,
          "releaseGroup": item.release_group,
          "score": item.score,
        })
      })
      .collect();
    let default_id = tracks
      .first()
      .and_then(|track| track.get("id"))
      .cloned()
      .unwrap_or(Value::Null);
    Ok(json!({
      "tracks": tracks,
      "defaultId": default_id,
      "resolvedTitle": resolved.title,
    }))
  }

  async fn extract_embedded_subtitle(
    &self,
    absolute_path: &Path,
    ordinal: usize,
  ) -> anyhow::Result<String> {
    let metadata = std::fs::metadata(absolute_path).map_err(|_| anyhow!("This file is unavailable."))?;
    let mtime_ms = metadata
      .modified()
      .ok()
      .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
      .map(|duration| duration.as_millis())
      .unwrap_or(0);
    let key = format!(
      "{}:{}:{}:{}",
      absolute_path.to_string_lossy(),
      ordinal,
      metadata.len(),
      mtime_ms
    );
    if let Some(cached) = lock(&self.subtitle_cache).get(&key).cloned() {
      return Ok(cached);
    }
    let ffmpeg_path = self
      .ffmpeg
      .clone()
      .ok_or_else(|| anyhow!("ffmpeg is not available."))?;
    let args = vec![
      "-hide_banner".to_string(),
      "-loglevel".to_string(),
      "error".to_string(),
      "-nostdin".to_string(),
      "-i".to_string(),
      absolute_path.to_string_lossy().to_string(),
      "-map".to_string(),
      format!("0:s:{ordinal}"),
      "-f".to_string(),
      "webvtt".to_string(),
      "pipe:1".to_string(),
    ];
    let output = run_ffmpeg_pipe(
      &ffmpeg_path,
      &args,
      Vec::new(),
      MAX_SUBTITLE_OUTPUT,
      Duration::from_secs(120),
    )
    .await?;
    let vtt = String::from_utf8_lossy(&output).into_owned();
    {
      let mut cache = lock(&self.subtitle_cache);
      cache.insert(key, vtt.clone());
      while cache.len() > 30 {
        if let Some(first) = cache.keys().next().cloned() {
          cache.remove(&first);
        } else {
          break;
        }
      }
    }
    Ok(vtt)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn normalizes_burmese_language_codes() {
    assert_eq!(normalize_language("my").as_deref(), Some("my"));
    assert_eq!(normalize_language("bur").as_deref(), Some("my"));
    assert_eq!(normalize_language("mya").as_deref(), Some("my"));
    assert_eq!(language_label("my").as_deref(), Some("Burmese"));
  }

  #[test]
  fn query_override_keeps_episode_from_hint() {
    assert_eq!(
      online_search_hint(Some("The Mentalist"), "The.Mentalist.S01E07.1080p.mkv"),
      "The Mentalist S01E07"
    );
    assert_eq!(
      online_search_hint(Some("The Mentalist S02E03"), "The.Mentalist.S01E07.1080p.mkv"),
      "The Mentalist S02E03"
    );
    assert_eq!(
      online_search_hint(Some("  "), "The.Mentalist.S01E07.1080p.mkv"),
      "The.Mentalist.S01E07.1080p.mkv"
    );
    assert_eq!(
      online_search_hint(None, "The.Mentalist.S01E07.1080p.mkv"),
      "The.Mentalist.S01E07.1080p.mkv"
    );
  }

  #[test]
  fn query_override_combines_scoring_tokens() {
    assert_eq!(
      online_scoring_hint(Some("The Mentalist"), "The.Mentalist.S01E07.1080p.mkv"),
      "The Mentalist The.Mentalist.S01E07.1080p.mkv"
    );
    assert_eq!(online_scoring_hint(None, "hint"), "hint");
  }
}
