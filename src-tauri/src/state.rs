use std::collections::{HashMap, HashSet};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use anyhow::{anyhow, bail};
use regex::Regex;
use chrono::{Duration as ChronoDuration, Utc};
use librqbit::api::TorrentIdOrHash;
use librqbit::limits::LimitsConfig;
use librqbit::{
  AddTorrent, AddTorrentOptions, AddTorrentResponse, DhtSessionConfig, ListenerMode, ListenerOptions,
  Magnet, ManagedTorrent, Session, SessionOptions, TorrentStats,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};

use crate::ffmpeg::{self, Probe};
use crate::library::{
  self, AppSettings, DownloadRecord, FileMeta, LibraryEntry, PersistedState, SavedTitle,
};
pub use crate::library::{Entity, Playback};

const MAX_SNAPSHOT_FILES: usize = 500;
const QUEUE_READY_GRACE_SECONDS: i64 = 15;
const PROGRESS_SAVE_THROTTLE_SECONDS: u64 = 15;
const PROBE_SAVE_THROTTLE_SECONDS: u64 = 2;
const PROBE_CACHE_TTL_SECONDS: i64 = 30 * 24 * 60 * 60;
const PROBE_CACHE_PRUNE_INTERVAL_SECONDS: u64 = 6 * 60 * 60;
const LIBRARY_EXISTS_TTL_SECONDS: u64 = 3;

fn download_limit_bps(kbps: u32) -> Option<NonZeroU32> {
  if kbps == 0 {
    return None;
  }
  NonZeroU32::new(kbps.clamp(64, 1_000_000).saturating_mul(1024))
}

const DEFAULT_TRACKERS: &[&str] = &[
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://exodus.desync.com:6969/announce",
  "udp://explodie.org:6969/announce",
  "udp://tracker.openbittorrent.com:6969/announce",
  "udp://tracker.dler.org:6969/announce",
  "udp://tracker1.bt.moack.co.kr:80/announce",
  "udp://open.tracker.cl:1337/announce",
  "udp://tracker.nyaa.net:6969/announce",
  "http://tracker.opentrackr.org:1337/announce",
  "https://tracker.opentrackr.org:443/announce",
  "http://tracker.nyaa.net:6969/announce",
  "http://tracker.dler.org:6969/announce",
  "http://open.tracker.cl:1337/announce",
];

#[derive(Debug, Deserialize)]
pub struct AddMagnetOptions {
  pub entity: Option<Entity>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamOptions {
  pub audio_index: Option<usize>,
  pub force_transcode: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryMediaOptions {
  pub audio_index: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearOptions {
  pub keep_info_hash: Option<String>,
}

#[derive(Clone)]
struct CachedFile {
  name: String,
  path: String,
  length: u64,
  mime: String,
  is_video: bool,
  is_audio: bool,
  can_stream: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistedStateRef<'a> {
  version: u32,
  downloads: &'a [DownloadRecord],
  library: &'a [LibraryEntry],
  stream_progress: &'a HashMap<String, Playback>,
  saved_titles: &'a [Value],
}

#[derive(Clone)]
pub struct TorrentEntry {
  pub handle: Arc<ManagedTorrent>,
  pub added_at: String,
  pub entity: Option<Entity>,
  files_cache: Arc<OnceLock<Vec<CachedFile>>>,
}

fn cached_files_for<'a>(entry: &'a TorrentEntry, download_dir: &Path) -> Option<&'a Vec<CachedFile>> {
  if let Some(files) = entry.files_cache.get() {
    return Some(files);
  }
  let output_folder = entry.handle.output_folder();
  let files = entry
    .handle
    .with_metadata(|metadata| {
      metadata
        .file_infos
        .iter()
        .map(|file| {
          let path = file.relative_filename.clone();
          let path_text = path.to_string_lossy().replace('\\', "/");
          let relative_path = library::file_relative_path(&output_folder, download_dir, &path)
            .unwrap_or_else(|| path_text.clone());
          let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .map(|value| value.to_string())
            .unwrap_or_else(|| path_text.clone());
          CachedFile {
            mime: ffmpeg::guess_mime(&name),
            is_video: ffmpeg::is_video_file(&name),
            is_audio: ffmpeg::is_audio_file(&name),
            can_stream: ffmpeg::is_streamable_video(&name),
            name,
            path: relative_path,
            length: file.len,
          }
        })
        .collect()
    })
    .ok()?;
  let _ = entry.files_cache.set(files);
  entry.files_cache.get()
}

struct ExistenceCache {
  ttl: Duration,
  entries: Mutex<HashMap<PathBuf, (bool, Instant)>>,
}

impl ExistenceCache {
  fn new(ttl: Duration) -> Self {
    Self {
      ttl,
      entries: Mutex::new(HashMap::new()),
    }
  }

  fn get_or_check(&self, path: &Path) -> bool {
    {
      let entries = lock(&self.entries);
      if let Some((exists, checked_at)) = entries.get(path) {
        if checked_at.elapsed() < self.ttl {
          return *exists;
        }
      }
    }
    let exists = path.is_file();
    let mut entries = lock(&self.entries);
    if entries.len() >= 256 {
      entries.retain(|_, (_, checked_at)| checked_at.elapsed() < self.ttl);
      if entries.len() >= 1024 {
        entries.clear();
      }
    }
    entries.insert(path.to_path_buf(), (exists, Instant::now()));
    exists
  }

  fn invalidate(&self, path: &Path) {
    lock(&self.entries).remove(path);
  }

  fn clear(&self) {
    lock(&self.entries).clear();
  }
}

pub struct AppState {
  pub session: OnceCell<Arc<Session>>,
  pub torrents: Mutex<HashMap<String, TorrentEntry>>,
  pub probes: AsyncMutex<HashMap<String, Probe>>,
  pub progress: Mutex<HashMap<String, Playback>>,
  pub state: Mutex<PersistedState>,
  pub settings: Mutex<AppSettings>,
  pub save_lock: Mutex<()>,
  pub probe_save_lock: Mutex<()>,
  pub online_subtitles: Mutex<HashMap<String, Vec<crate::subtitles::OnlineSubtitle>>>,
  pub subtitle_cache: Mutex<HashMap<String, String>>,
  pub sidecar_subtitles: Mutex<HashMap<String, Vec<PathBuf>>>,
  pub transcode_jobs: Mutex<HashSet<PathBuf>>,
  pub hardware_encoder_cache: OnceCell<Option<ffmpeg::HardwareEncoder>>,
  pub download_lock: AsyncMutex<()>,
  pub finalizing: Mutex<HashSet<String>>,
  last_snapshot: Mutex<Option<Arc<Value>>>,
  last_progress_save: Mutex<Option<Instant>>,
  probe_cache_dirty: AtomicBool,
  probe_cache_generation: AtomicU64,
  last_probe_save: Mutex<Option<Instant>>,
  last_probe_prune: Mutex<Option<Instant>>,
  file_exists_cache: ExistenceCache,
  pub token: String,
  pub media_base: String,
  pub download_dir: PathBuf,
  pub data_dir: PathBuf,
  pub ffmpeg: Option<PathBuf>,
  pub app_handle: Option<AppHandle>,
  pub app_version: String,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
  mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn prune_probe_cache_map(probes: &mut HashMap<String, Probe>, now: i64) -> bool {
  let cutoff = now.saturating_sub(PROBE_CACHE_TTL_SECONDS);
  let mut changed = false;
  probes.retain(|_, probe| match probe.probed_at {
    Some(timestamp) if timestamp < cutoff => {
      changed = true;
      false
    }
    Some(_) => true,
    None => {
      probe.probed_at = Some(now);
      changed = true;
      true
    }
  });
  changed
}

fn is_transcode_cache_name(name: &str, prefix: &str) -> bool {
  static RE: OnceLock<Regex> = OnceLock::new();
  let Some(rest) = name.strip_prefix(prefix) else {
    return false;
  };
  let re = RE.get_or_init(|| {
    Regex::new(r"^(?:-video)?(?:-a\d+)?(?:-\d+-\d+)?\.mp4(?:\.\d+\.\d+\.tmp)?$").unwrap()
  });
  re.is_match(rest)
}

fn files_meta_for(handle: &Arc<ManagedTorrent>, download_dir: &Path, indices: &[usize]) -> Vec<FileMeta> {
  let file_infos = handle
    .with_metadata(|metadata| {
      metadata
        .file_infos
        .iter()
        .map(|file| (file.relative_filename.clone(), file.len))
        .collect::<Vec<_>>()
    })
    .unwrap_or_default();
  let output_folder = handle.output_folder();
  indices
    .iter()
    .filter_map(|&index| {
      let (relative_filename, length) = file_infos.get(index)?.clone();
      let relative_path = library::file_relative_path(output_folder, download_dir, &relative_filename)?;
      let file_name = relative_filename
        .file_name()
        .and_then(|value| value.to_str())
        .map(|value| value.to_string())
        .unwrap_or_else(|| relative_path.clone());
      Some(FileMeta {
        index,
        file_name,
        relative_path,
        length,
      })
    })
    .collect()
}

fn push_scored_candidate(
  scored: &mut Vec<(i32, Value)>,
  seen: &mut HashMap<String, usize>,
  candidate: &Value,
  score: i32,
  source: &str,
) {
  let id = candidate.get("id").and_then(Value::as_str).unwrap_or("");
  let kind = candidate.get("type").and_then(Value::as_str).unwrap_or("");
  if id.is_empty() || kind.is_empty() {
    return;
  }
  let key = format!("{kind}:{id}");
  let poster = candidate
    .get("poster")
    .and_then(Value::as_str)
    .filter(|value| library::is_allowed_poster_url(value));
  let normalized = json!({
    "id": id,
    "type": kind,
    "name": candidate.get("name").and_then(Value::as_str).unwrap_or("Untitled"),
    "year": candidate.get("year").and_then(Value::as_str).unwrap_or(""),
    "poster": poster,
    "rating": candidate.get("rating").cloned().unwrap_or(Value::Null),
    "score": score,
    "source": source,
  });
  if let Some(&index) = seen.get(&key) {
    if score > scored[index].0 {
      scored[index] = (score, normalized);
    }
  } else {
    seen.insert(key, scored.len());
    scored.push((score, normalized));
  }
}

fn add_cinemeta_candidates(
  scored: &mut Vec<(i32, Value)>,
  seen: &mut HashMap<String, usize>,
  candidates: &[Value],
  parsed: &library::ParsedMediaName,
) {
  for candidate in candidates {
    let name = candidate.get("name").and_then(Value::as_str).unwrap_or("");
    let year = candidate.get("year").and_then(Value::as_str).unwrap_or("");
    let kind = candidate.get("type").and_then(Value::as_str).unwrap_or("");
    let score = library::score_media_candidate(parsed, name, year, kind);
    push_scored_candidate(scored, seen, candidate, score, "cinemeta");
  }
}

fn parsed_media_with_probe(
  parsed: library::ParsedMediaName,
  probe: &Probe,
) -> library::ParsedMediaName {
  let tag_title = probe
    .show
    .as_deref()
    .filter(|value| !value.trim().is_empty())
    .or_else(|| {
      probe
        .media_title
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    });
  let Some(tag_title) = tag_title else {
    return library::ParsedMediaName {
      title: parsed.title,
      year: probe.year.or(parsed.year),
      season: probe.season.or(parsed.season),
      episode: probe.episode.or(parsed.episode),
    };
  };
  let tag_parsed = library::parse_media_name(&format!("{tag_title}.mp4"));
  let media_parsed = probe
    .media_title
    .as_deref()
    .filter(|value| !value.trim().is_empty())
    .map(|value| library::parse_media_name(&format!("{value}.mp4")));
  let title = if tag_parsed.title.trim().is_empty() {
    tag_title.trim().to_string()
  } else {
    tag_parsed.title
  };
  library::ParsedMediaName {
    title,
    year: probe
      .year
      .or(tag_parsed.year)
      .or_else(|| media_parsed.as_ref().and_then(|value| value.year))
      .or(parsed.year),
    season: probe
      .season
      .or(tag_parsed.season)
      .or_else(|| media_parsed.as_ref().and_then(|value| value.season))
      .or(parsed.season),
    episode: probe
      .episode
      .or(tag_parsed.episode)
      .or_else(|| media_parsed.as_ref().and_then(|value| value.episode))
      .or(parsed.episode),
  }
}

impl AppState {
  pub fn new(
    app_handle: Option<AppHandle>,
    data_dir: PathBuf,
    download_dir: PathBuf,
    token: String,
    media_base: String,
    ffmpeg: Option<PathBuf>,
  ) -> Self {
    let mut persisted = PersistedState::load(&data_dir);
    let mut removed_keys = Vec::new();
    persisted.library.retain(|entry| {
      let exists = library::entry_exists(&download_dir, entry);
      if !exists {
        removed_keys.push(format!("{}:{}", entry.info_hash, entry.file_index));
      }
      exists
    });
    for key in removed_keys {
      persisted.stream_progress.remove(&key);
    }
    let _ = std::fs::create_dir_all(data_dir.join("torrents"));
    let _ = std::fs::create_dir_all(data_dir.join("transcodes"));
    let _ = std::fs::create_dir_all(download_dir.join(".streami").join("posters"));
    let _ = persisted.save(&data_dir);
    let progress = persisted.stream_progress.clone();
    let settings = AppSettings::load(&data_dir);
    let mut probes = std::fs::read_to_string(data_dir.join("probe-cache.json"))
      .ok()
      .and_then(|raw| serde_json::from_str::<HashMap<String, Probe>>(&raw).ok())
      .unwrap_or_default();
    let probe_cache_changed = prune_probe_cache_map(&mut probes, Utc::now().timestamp());
    Self {
      session: OnceCell::new(),
      torrents: Mutex::new(HashMap::new()),
      probes: AsyncMutex::new(probes),
      progress: Mutex::new(progress),
      state: Mutex::new(persisted),
      settings: Mutex::new(settings),
      save_lock: Mutex::new(()),
      probe_save_lock: Mutex::new(()),
      online_subtitles: Mutex::new(HashMap::new()),
      subtitle_cache: Mutex::new(HashMap::new()),
      sidecar_subtitles: Mutex::new(HashMap::new()),
      transcode_jobs: Mutex::new(HashSet::new()),
      hardware_encoder_cache: OnceCell::new(),
      download_lock: AsyncMutex::new(()),
      finalizing: Mutex::new(HashSet::new()),
      last_snapshot: Mutex::new(None),
      last_progress_save: Mutex::new(None),
      probe_cache_dirty: AtomicBool::new(probe_cache_changed),
      probe_cache_generation: AtomicU64::new(0),
      last_probe_save: Mutex::new(None),
      last_probe_prune: Mutex::new(Some(Instant::now())),
      file_exists_cache: ExistenceCache::new(Duration::from_secs(LIBRARY_EXISTS_TTL_SECONDS)),
      token,
      media_base,
      download_dir,
      data_dir,
      ffmpeg,
      app_handle,
      app_version: env!("CARGO_PKG_VERSION").to_string(),
    }
  }

  pub fn save_state(&self) {
    let _guard = lock(&self.save_lock);
    let stream_progress = lock(&self.progress).clone();
    let text = {
      let state = lock(&self.state);
      let snapshot = PersistedStateRef {
        version: state.version,
        downloads: &state.downloads,
        library: &state.library,
        stream_progress: &stream_progress,
        saved_titles: &state.saved_titles,
      };
      serde_json::to_string_pretty(&snapshot)
    };
    let text = match text {
      Ok(text) => text,
      Err(error) => {
        eprintln!("[streami] could not serialize state: {error}");
        return;
      }
    };
    let _ = std::fs::create_dir_all(&self.data_dir);
    let temp = self.data_dir.join(format!("state.json.{}.tmp", std::process::id()));
    if let Err(error) = std::fs::write(&temp, text) {
      eprintln!("[streami] could not write state: {error}");
      return;
    }
    if let Err(error) = std::fs::rename(&temp, self.data_dir.join("state.json")) {
      eprintln!("[streami] could not save state: {error}");
      return;
    }
    *lock(&self.last_progress_save) = Some(Instant::now());
  }

  fn save_progress_state(&self, immediate: bool) {
    if !immediate {
      let last = lock(&self.last_progress_save);
      if last
        .map(|value| value.elapsed() < Duration::from_secs(PROGRESS_SAVE_THROTTLE_SECONDS))
        .unwrap_or(false)
      {
        return;
      }
    }
    self.save_state();
  }

  fn probe_save_due(&self) -> bool {
    lock(&self.last_probe_save)
      .map(|last| last.elapsed() >= Duration::from_secs(PROBE_SAVE_THROTTLE_SECONDS))
      .unwrap_or(true)
  }

  fn write_probe_cache_text(&self, text: String, generation: u64) {
    let _guard = lock(&self.probe_save_lock);
    let path = self.data_dir.join("probe-cache.json");
    let temp = self
      .data_dir
      .join(format!("probe-cache.json.{}.tmp", std::process::id()));
    let written = std::fs::write(&temp, text).is_ok() && std::fs::rename(&temp, &path).is_ok();
    if written {
      *lock(&self.last_probe_save) = Some(Instant::now());
      if self.probe_cache_generation.load(Ordering::SeqCst) == generation {
        self.probe_cache_dirty.store(false, Ordering::SeqCst);
      }
    }
  }

  async fn persist_probe_cache(&self, force: bool) {
    if !force && !self.probe_save_due() {
      return;
    }
    let (text, generation) = {
      let probes = self.probes.lock().await;
      (
        serde_json::to_string(&*probes).ok(),
        self.probe_cache_generation.load(Ordering::SeqCst),
      )
    };
    if let Some(text) = text {
      self.write_probe_cache_text(text, generation);
    }
  }

  pub async fn flush_probe_cache_if_dirty(&self) {
    if !self.probe_cache_dirty.load(Ordering::SeqCst) {
      return;
    }
    self.persist_probe_cache(false).await;
  }

  pub async fn flush_probe_cache(&self) {
    self.persist_probe_cache(true).await;
  }

  pub fn flush_probe_cache_blocking(&self) {
    if !self.probe_cache_dirty.load(Ordering::SeqCst) {
      return;
    }
    if let Ok(probes) = self.probes.try_lock() {
      if let Ok(text) = serde_json::to_string(&*probes) {
        let generation = self.probe_cache_generation.load(Ordering::SeqCst);
        self.write_probe_cache_text(text, generation);
      }
    }
  }

  pub async fn prune_probe_cache_if_due(&self) {
    let due = lock(&self.last_probe_prune)
      .map(|last| last.elapsed() >= Duration::from_secs(PROBE_CACHE_PRUNE_INTERVAL_SECONDS))
      .unwrap_or(true);
    if !due {
      return;
    }
    *lock(&self.last_probe_prune) = Some(Instant::now());
    let changed = {
      let mut probes = self.probes.lock().await;
      prune_probe_cache_map(&mut probes, Utc::now().timestamp())
    };
    if changed {
      self.probe_cache_generation.fetch_add(1, Ordering::SeqCst);
      self.probe_cache_dirty.store(true, Ordering::SeqCst);
      self.persist_probe_cache(true).await;
    }
  }

  async fn mutate_probe_cache<F>(&self, mutate: F)
  where
    F: FnOnce(&mut HashMap<String, Probe>),
  {
    {
      let mut probes = self.probes.lock().await;
      mutate(&mut probes);
      self.probe_cache_generation.fetch_add(1, Ordering::SeqCst);
      self.probe_cache_dirty.store(true, Ordering::SeqCst);
    }
    self.persist_probe_cache(true).await;
  }

  pub fn emit_notice(&self, kind: &str, message: &str) {
    if let Some(handle) = &self.app_handle {
      let _ = handle.emit("notice", json!({ "kind": kind, "message": message }));
    }
  }

  pub fn settings_json(&self) -> Value {
    serde_json::to_value(lock(&self.settings).clone())
      .unwrap_or_else(|_| {
        json!({
          "closeToTray": false,
          "maxActiveDownloads": 2,
          "downloadLimitKbps": 0,
          "autoMatchLocal": true,
          "hardwareTranscode": true
        })
      })
  }

  pub async fn hardware_encoder(&self, ffmpeg: &Path) -> Option<ffmpeg::HardwareEncoder> {
    if !lock(&self.settings).hardware_transcode {
      return None;
    }
    let ffmpeg = ffmpeg.to_path_buf();
    self
      .hardware_encoder_cache
      .get_or_init(|| async move { ffmpeg::detect_hardware_encoder(&ffmpeg).await })
      .await
      .clone()
  }

  pub fn close_to_tray_enabled(&self) -> bool {
    lock(&self.settings).close_to_tray
  }

  pub fn auto_match_local_enabled(&self) -> bool {
    lock(&self.settings).auto_match_local
  }

  pub fn window_bounds(&self) -> Option<Value> {
    lock(&self.settings).window_bounds.clone()
  }

  pub fn update_settings(&self, patch: &Value) -> Value {
    let updated = {
      let mut settings = lock(&self.settings);
      if let Some(object) = patch.as_object() {
        if let Some(value) = object.get("closeToTray").and_then(|value| value.as_bool()) {
          settings.close_to_tray = value;
        }
        if let Some(value) = object.get("maxActiveDownloads").and_then(|value| value.as_u64()) {
          settings.max_active_downloads = (value as u32).clamp(1, 10);
        }
        if let Some(value) = object.get("downloadLimitKbps").and_then(|value| value.as_u64()) {
          let kbps = value as u32;
          settings.download_limit_kbps = if kbps == 0 { 0 } else { kbps.clamp(64, 1_000_000) };
        }
        if let Some(value) = object.get("autoMatchLocal").and_then(|value| value.as_bool()) {
          settings.auto_match_local = value;
        }
        if let Some(value) = object.get("hardwareTranscode").and_then(|value| value.as_bool()) {
          settings.hardware_transcode = value;
        }
        if let Some(value) = object.get("windowBounds") {
          settings.window_bounds = if value.is_null() { None } else { Some(value.clone()) };
        }
        if let Some(value) = object.get("addonSettings").and_then(|value| value.as_object()) {
          settings.addon_settings = value
            .iter()
            .map(|(id, settings)| (id.clone(), settings.clone()))
            .collect();
        }
      }
      settings.clone()
    };
    {
      let _guard = lock(&self.save_lock);
      if let Err(error) = updated.save(&self.data_dir) {
        eprintln!("[streami] could not save settings: {error}");
      }
    }
    self.apply_download_limit(updated.download_limit_kbps);
    serde_json::to_value(updated).unwrap_or_else(|_| json!({}))
  }

  fn apply_download_limit(&self, kbps: u32) {
    if let Some(session) = self.session.get() {
      session.ratelimits.set_download_bps(download_limit_bps(kbps));
    }
  }

  pub fn toggle_saved_title(&self, item: &Value, list: &str) -> anyhow::Result<Value> {
    if list != "watchlist" && list != "favorite" {
      bail!("Unknown saved list.");
    }
    let normalized = library::normalize_saved_title(item)
      .ok_or_else(|| anyhow!("This title cannot be saved."))?;
    let saved_titles = {
      let mut state = lock(&self.state);
      let existing_index = state.saved_titles.iter().position(|entry| {
        entry.get("id").and_then(Value::as_str) == Some(normalized.id.as_str())
          && entry.get("mediaType").and_then(Value::as_str) == Some(normalized.media_type.as_str())
      });
      if let Some(index) = existing_index {
        let mut existing = serde_json::from_value::<SavedTitle>(state.saved_titles[index].clone())
          .unwrap_or_else(|_| normalized.clone());
        if list == "watchlist" {
          existing.watchlist = !existing.watchlist;
        } else {
          existing.favorite = !existing.favorite;
        }
        existing.title = normalized.title.clone();
        if !normalized.year.is_empty() {
          existing.year = normalized.year.clone();
        }
        if normalized.poster.is_some() {
          existing.poster = normalized.poster.clone();
        }
        if existing.added_at.is_empty() {
          existing.added_at = Utc::now().to_rfc3339();
        }
        if !existing.watchlist && !existing.favorite {
          state.saved_titles.remove(index);
        } else {
          state.saved_titles[index] = serde_json::to_value(&existing).unwrap_or(Value::Null);
        }
      } else {
        let mut saved = normalized;
        saved.watchlist = list == "watchlist";
        saved.favorite = list == "favorite";
        saved.added_at = Utc::now().to_rfc3339();
        state
          .saved_titles
          .push(serde_json::to_value(&saved).unwrap_or(Value::Null));
      }
      state.saved_titles.clone()
    };
    self.save_state();
    self.emit_snapshot();
    Ok(json!({ "savedTitles": saved_titles }))
  }

  pub(crate) fn transcode_cache_path(
    &self,
    entry: &LibraryEntry,
    video: bool,
    audio_index: usize,
    size: u64,
    mtime_ms: u128,
  ) -> PathBuf {
    let hash: String = entry
      .info_hash
      .chars()
      .filter(|character| character.is_ascii_alphanumeric())
      .collect();
    let video_suffix = if video { "-video" } else { "" };
    let audio_suffix = if audio_index > 0 {
      format!("-a{audio_index}")
    } else {
      String::new()
    };
    self.data_dir.join("transcodes").join(format!(
      "{hash}-{}{video_suffix}{audio_suffix}-{size}-{mtime_ms}.mp4",
      entry.file_index
    ))
  }

  pub async fn get_cache_info(&self) -> Value {
    let (files, bytes) = library::directory_stats(&self.data_dir.join("transcodes"));
    let probe_entries = self.probes.lock().await.len();
    let (downloads, library_entries) = {
      let state = lock(&self.state);
      (state.downloads.clone(), state.library.clone())
    };
    let entries: Vec<(String, TorrentEntry)> = lock(&self.torrents)
      .iter()
      .map(|(hash, entry)| (hash.clone(), entry.clone()))
      .collect();
    let mut stream_torrents = 0usize;
    let mut stream_bytes = 0u64;
    for (hash, entry) in entries {
      if downloads.iter().any(|download| download.info_hash == hash) {
        continue;
      }
      if library_entries.iter().any(|entry| entry.info_hash == hash) {
        continue;
      }
      stream_torrents += 1;
      let stats = entry.handle.stats();
      stream_bytes += stats
        .live
        .as_ref()
        .map(|live| live.snapshot.downloaded_and_checked_bytes)
        .unwrap_or(stats.progress_bytes);
    }
    json!({
      "dataPath": self.data_dir.to_string_lossy(),
      "downloadsPath": self.download_dir.to_string_lossy(),
      "transcode": { "files": files, "bytes": bytes },
      "probe": { "entries": probe_entries },
      "stream": { "torrents": stream_torrents, "bytes": stream_bytes },
    })
  }

  pub async fn clear_cache(
    &self,
    target: &str,
    options: Option<CacheClearOptions>,
  ) -> anyhow::Result<Value> {
    let clear_transcode = target == "all" || target == "transcode";
    let clear_probe = target == "all" || target == "probe";
    let clear_stream = target == "all" || target == "stream";
    if !clear_transcode && !clear_probe && !clear_stream {
      bail!("Unknown cache to clear.");
    }
    if clear_transcode {
      if let Ok(entries) = std::fs::read_dir(self.data_dir.join("transcodes")) {
        let jobs = lock(&self.transcode_jobs);
        for item in entries.flatten() {
          let name = item.file_name().to_string_lossy().to_string();
          if name.ends_with(".tmp") {
            continue;
          }
          if jobs.contains(&item.path()) {
            continue;
          }
          if item.path().is_file() {
            let _ = std::fs::remove_file(item.path());
          }
        }
      }
      lock(&self.subtitle_cache).clear();
    }
    if clear_probe {
      let generation = {
        let mut probes = self.probes.lock().await;
        probes.clear();
        let generation = self.probe_cache_generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.probe_cache_dirty.store(false, Ordering::SeqCst);
        generation
      };
      lock(&self.online_subtitles).clear();
      {
        let _guard = lock(&self.probe_save_lock);
        let _ = std::fs::remove_file(self.data_dir.join("probe-cache.json"));
        *lock(&self.last_probe_save) = None;
        if self.probe_cache_generation.load(Ordering::SeqCst) != generation {
          self.probe_cache_dirty.store(true, Ordering::SeqCst);
        }
      }
    }
    if target == "all" {
      if let Ok(entries) = std::fs::read_dir(self.download_dir.join(".streami").join("thumbnails")) {
        for item in entries.flatten() {
          if item.path().is_file() {
            let _ = std::fs::remove_file(item.path());
          }
        }
      }
    }
    if clear_stream {
      let keep = options
        .and_then(|value| value.keep_info_hash)
        .unwrap_or_default();
      let (downloads, library_entries) = {
        let state = lock(&self.state);
        (state.downloads.clone(), state.library.clone())
      };
      let candidates: Vec<(String, TorrentEntry)> = {
        let torrents = lock(&self.torrents);
        torrents
          .iter()
          .filter(|(hash, _)| {
            hash.as_str() != keep.as_str()
              && !downloads
                .iter()
                .any(|download| download.info_hash.as_str() == hash.as_str())
              && !library_entries
                .iter()
                .any(|entry| entry.info_hash.as_str() == hash.as_str())
          })
          .map(|(hash, entry)| (hash.clone(), entry.clone()))
          .collect()
      };
      let mut removed_hashes = Vec::new();
      for (hash, entry) in candidates {
        lock(&self.torrents).remove(&hash);
        lock(&self.progress).retain(|key, _| !key.starts_with(&format!("{hash}:")));
        let sidecars = lock(&self.sidecar_subtitles)
          .remove(&hash)
          .unwrap_or_default();
        for sidecar in sidecars {
          let _ = std::fs::remove_file(sidecar);
        }
        let online_prefix = format!("torrent:{hash}:");
        lock(&self.online_subtitles).retain(|key, _| !key.starts_with(&online_prefix));
        let cache_prefix = format!(
          "{}{}",
          entry.handle.output_folder().to_string_lossy(),
          std::path::MAIN_SEPARATOR
        );
        lock(&self.subtitle_cache).retain(|key, _| !key.starts_with(&cache_prefix));
        removed_hashes.push(hash);
        if let Ok(session) = self.session().await {
          let _ = session
            .delete(TorrentIdOrHash::Hash(entry.handle.info_hash()), true)
            .await;
        }
      }
      if !removed_hashes.is_empty() {
        self
          .mutate_probe_cache(|probes| {
            probes.retain(|key, _| {
              !removed_hashes
                .iter()
                .any(|hash| key.starts_with(&format!("torrent:{hash}:")))
            });
          })
          .await;
      }
    }
    self.emit_snapshot();
    Ok(self.get_cache_info().await)
  }

  pub async fn session(&self) -> anyhow::Result<Arc<Session>> {
    let download_dir = self.download_dir.clone();
    let download_limit = download_limit_bps(lock(&self.settings).download_limit_kbps);
    let session = self
      .session
      .get_or_try_init(|| async move {
        let mut trackers = HashSet::new();
        for tracker in DEFAULT_TRACKERS {
          if let Ok(url) = url::Url::parse(tracker) {
            trackers.insert(url);
          }
        }
        let options = SessionOptions {
          ratelimits: LimitsConfig {
            download_bps: download_limit,
            upload_bps: None,
          },
          dht: Some(DhtSessionConfig {
            persistence: None,
            ..Default::default()
          }),
          listen: Some(ListenerOptions {
            mode: ListenerMode::TcpOnly,
            ..Default::default()
          }),
          trackers,
          ..Default::default()
        };
        Session::new_with_opts(download_dir, options).await
      })
      .await?;
    let current_limit = download_limit_bps(lock(&self.settings).download_limit_kbps);
    if current_limit != download_limit {
      session.ratelimits.set_download_bps(current_limit);
    }
    Ok(session.clone())
  }

  pub async fn add_magnet(&self, raw_magnet: &str, entity: Option<Entity>) -> anyhow::Result<(String, bool)> {
    let magnet = raw_magnet.trim();
    if magnet.is_empty() {
      bail!("Paste a magnet link first.");
    }
    if magnet.len() > 20000 {
      bail!("This magnet link is too long.");
    }
    if !magnet.to_ascii_lowercase().starts_with("magnet:?") {
      bail!("That is not a magnet link. It must start with \"magnet:?\".");
    }
    let parsed = Magnet::parse(magnet)
      .map_err(|_| anyhow!("This magnet link is not valid. Check that you copied all of it."))?;
    let id20 = parsed
      .as_id20()
      .ok_or_else(|| anyhow!("This magnet link has no BitTorrent info hash."))?;
    let info_hash = id20.as_string();

    if lock(&self.torrents).contains_key(&info_hash) {
      self.pump_downloads().await;
      return Ok((info_hash, true));
    }

    let session = self.session().await?;
    let add = session.add_torrent(
      AddTorrent::from_url(magnet.to_string()),
      Some(AddTorrentOptions {
        overwrite: true,
        only_files: Some(vec![]),
        ..Default::default()
      }),
    );
    let response = tokio::time::timeout(Duration::from_secs(45), add)
      .await
      .map_err(|_| anyhow!("No peers sent this torrent's details in time. Check the link, or try again later."))??;
    let (handle, existing) = match response {
      AddTorrentResponse::Added(_, handle) => (handle, false),
      AddTorrentResponse::AlreadyManaged(_, handle) => (handle, true),
      AddTorrentResponse::ListOnly(_) => bail!("This torrent could not be opened."),
    };
    if let Ok(bytes) = handle.with_metadata(|metadata| metadata.torrent_bytes.clone()) {
      let directory = self.data_dir.join("torrents");
      let _ = std::fs::create_dir_all(&directory);
      let _ = std::fs::write(directory.join(format!("{info_hash}.torrent")), bytes.as_ref());
    }
    let added_at = Utc::now().to_rfc3339();
    lock(&self.torrents).insert(
      info_hash.clone(),
      TorrentEntry {
        handle,
        added_at,
        entity,
        files_cache: Arc::new(OnceLock::new()),
      },
    );
    self.emit_snapshot();
    self.pump_downloads().await;
    self.check_downloads().await;
    Ok((info_hash, existing))
  }

  pub async fn add_torrent_file(
    &self,
    bytes: Vec<u8>,
    entity: Option<Entity>,
  ) -> anyhow::Result<(String, bool)> {
    if bytes.is_empty() {
      bail!("This .torrent file is empty.");
    }
    if bytes.len() > 20 * 1024 * 1024 {
      bail!("This .torrent file is too large.");
    }
    let session = self.session().await?;
    let response = session
      .add_torrent(
        AddTorrent::from_bytes(bytes.clone()),
        Some(AddTorrentOptions {
          overwrite: true,
          only_files: Some(vec![]),
          ..Default::default()
        }),
      )
      .await
      .map_err(|_| anyhow!("This .torrent file is not valid."))?;
    let (handle, already_managed) = match response {
      AddTorrentResponse::Added(_, handle) => (handle, false),
      AddTorrentResponse::AlreadyManaged(_, handle) => (handle, true),
      AddTorrentResponse::ListOnly(_) => bail!("This .torrent file is not valid."),
    };
    let info_hash = handle.info_hash().as_string();
    let existed = lock(&self.torrents).contains_key(&info_hash);
    let directory = self.data_dir.join("torrents");
    let torrent_path = directory.join(format!("{info_hash}.torrent"));
    if existed {
      if !torrent_path.exists() {
        let _ = std::fs::create_dir_all(&directory);
        let _ = std::fs::write(&torrent_path, &bytes);
      }
      self.pump_downloads().await;
      return Ok((info_hash, true));
    }
    let _ = std::fs::create_dir_all(&directory);
    let _ = std::fs::write(&torrent_path, &bytes);
    let added_at = Utc::now().to_rfc3339();
    lock(&self.torrents).insert(
      info_hash.clone(),
      TorrentEntry {
        handle,
        added_at,
        entity,
        files_cache: Arc::new(OnceLock::new()),
      },
    );
    self.emit_snapshot();
    self.pump_downloads().await;
    self.check_downloads().await;
    Ok((info_hash, already_managed))
  }

  pub fn get_entry(&self, info_hash: &str) -> anyhow::Result<TorrentEntry> {
    lock(&self.torrents)
      .get(info_hash)
      .cloned()
      .ok_or_else(|| anyhow!("This torrent is not active."))
  }

  pub fn torrent_files(&self, info_hash: &str) -> anyhow::Result<Value> {
    let entry = self.get_entry(info_hash)?;
    let stats = entry.handle.stats();
    let progress = lock(&self.progress);
    let library_playback = self.library_playback_for(info_hash);
    let files = self.files_for_entry(info_hash, &entry, None, &stats, &progress, Some(&library_playback));
    let total = files.len();
    Ok(json!({
      "files": files,
      "filesTotal": total,
      "filesTruncated": false,
    }))
  }

  pub async fn stream_file(
    &self,
    info_hash: &str,
    file_index: usize,
    options: Option<StreamOptions>,
  ) -> anyhow::Result<Value> {
    let entry = self.get_entry(info_hash)?;
    if let Some(download) = lock(&self.state)
      .downloads
      .iter()
      .find(|download| download.info_hash == info_hash)
      .cloned()
    {
      if download.status == "paused" {
        bail!("Resume the download before you stream this file.");
      }
      if download.status == "error" {
        bail!(
          download
            .error
            .unwrap_or_else(|| "This torrent is not available.".to_string())
        );
      }
    }
    let handle = entry.handle.clone();
    let file = handle
      .with_metadata(|metadata| {
        metadata
          .file_infos
          .get(file_index)
          .map(|file| (file.relative_filename.clone(), file.len))
      })
      .ok()
      .flatten()
      .ok_or_else(|| anyhow!("This file is not in the torrent."))?;
    let (path, length) = file;
    let file_name = path
      .file_name()
      .and_then(|value| value.to_str())
      .unwrap_or_default()
      .to_string();
    if !ffmpeg::is_media_file(&file_name) {
      bail!("This file is not a video or audio file.");
    }

    let original_url = format!("{}/torrent/{}/{}", self.media_base, info_hash, file_index);
    let probe_key = format!("torrent:{info_hash}:{file_index}");
    let probe = self
      .probe_media(&original_url, &probe_key, Duration::from_secs(5))
      .await;
    let force_transcode = options
      .as_ref()
      .and_then(|value| value.force_transcode)
      .unwrap_or(false);
    if force_transcode && self.ffmpeg.is_none() {
      #[cfg(not(target_os = "android"))]
      bail!("This video needs ffmpeg to play in Streami.");
    }
    let video_transcode = ffmpeg::needs_video_transcode(probe.as_ref(), &file_name)
      || (force_transcode && probe.is_none());
    if video_transcode && self.ffmpeg.is_none() {
      #[cfg(not(target_os = "android"))]
      bail!("This video needs ffmpeg to play in Streami.");
    }
    let audios = probe
      .as_ref()
      .map(|value| value.audios.clone())
      .unwrap_or_default();
    let requested_audio = options.and_then(|value| value.audio_index).unwrap_or(0);
    let audio_index = if requested_audio > 0 && requested_audio < audios.len() {
      requested_audio
    } else {
      0
    };
    let force_audio_transcode = audio_index > 0;
    if force_audio_transcode && self.ffmpeg.is_none() {
      #[cfg(not(target_os = "android"))]
      bail!("This audio track needs ffmpeg to play in Streami.");
    }
    let transcode = (force_transcode
      || ffmpeg::needs_audio_conversion(probe.as_ref(), &file_name)
      || video_transcode
      || force_audio_transcode)
      && self.ffmpeg.is_some();

    let url = if transcode {
      let mut params = Vec::new();
      if video_transcode {
        params.push("video=1".to_string());
      }
      if audio_index > 0 {
        params.push(format!("audio={audio_index}"));
      }
      let query = if params.is_empty() {
        String::new()
      } else {
        format!("?{}", params.join("&"))
      };
      format!("{}/transcode/torrent/{}/{}{}", self.media_base, info_hash, file_index, query)
    } else {
      original_url
    };

    let playback = self.playback_for_torrent(info_hash, file_index);

    Ok(json!({
      "infoHash": info_hash,
      "fileIndex": file_index,
      "url": url,
      "title": ffmpeg::display_title(&file_name),
      "fileName": file_name,
      "size": length,
      "type": ffmpeg::guess_mime(&file_name),
      "canPlay": ffmpeg::is_streamable_video(&file_name),
      "transcode": transcode,
      "videoTranscode": video_transcode,
      "videoCodec": probe.as_ref().and_then(|value| value.video_codec.clone()),
      "audioCodec": probe.as_ref().and_then(|value| value.audio_codec.clone()),
      "videoWidth": probe.as_ref().and_then(|value| value.video_width),
      "videoHeight": probe.as_ref().and_then(|value| value.video_height),
      "videoBitrate": probe.as_ref().and_then(|value| value.video_bitrate),
      "audioBitrate": probe.as_ref().and_then(|value| value.audio_bitrate),
      "audioIndex": audio_index,
      "audios": audios,
      "duration": probe.as_ref().and_then(|value| value.duration),
      "playback": playback,
    }))
  }

  pub async fn probe_media(&self, input: &str, cache_key: &str, timeout: Duration) -> Option<Probe> {
    if let Some(probe) = self.probes.lock().await.get(cache_key).cloned() {
      return Some(probe);
    }
    let ffmpeg = self.ffmpeg.clone()?;
    let probe = ffmpeg::probe(&ffmpeg, input, timeout).await;
    if let Some(value) = &probe {
      {
        let mut probes = self.probes.lock().await;
        let mut cached = value.clone();
        cached.probed_at = Some(Utc::now().timestamp());
        probes.insert(cache_key.to_string(), cached);
        self.probe_cache_generation.fetch_add(1, Ordering::SeqCst);
        self.probe_cache_dirty.store(true, Ordering::SeqCst);
      }
      if self.probe_save_due() {
        self.persist_probe_cache(true).await;
      }
    }
    probe
  }

  fn playback_for_torrent(&self, info_hash: &str, file_index: usize) -> Option<Playback> {
    let key = format!("{info_hash}:{file_index}");
    if let Some(playback) = lock(&self.progress).get(&key).cloned() {
      return Some(playback);
    }
    let state = lock(&self.state);
    state
      .library
      .iter()
      .find(|entry| entry.info_hash == info_hash && entry.file_index == file_index)
      .and_then(|entry| {
        let position = entry.progress.filter(|value| value.is_finite() && *value > 0.0)?;
        Some(Playback {
          position,
          duration: entry.duration,
          updated_at: entry.last_played_at.clone().unwrap_or_default(),
        })
      })
  }

  pub fn set_playback_progress(
    &self,
    target: &Value,
    position: f64,
    duration: Option<f64>,
    immediate: bool,
  ) -> Value {
    if !position.is_finite() || position < 0.0 {
      return json!({ "saved": false });
    }
    let safe_duration = duration.filter(|value| value.is_finite() && *value > 0.0);
    let clamped = safe_duration.map(|value| position.min(value)).unwrap_or(position);
    let end_margin = safe_duration.map(|value| (value * 0.05).min(10.0)).unwrap_or(0.0);
    let clear = clamped < 5.0
      || safe_duration
        .map(|value| clamped >= value - end_margin)
        .unwrap_or(false);
    let now = Utc::now().to_rfc3339();
    let kind = target.get("kind").and_then(|value| value.as_str()).unwrap_or("");

    if kind == "library" {
      let id = target.get("id").and_then(|value| value.as_str()).unwrap_or("");
      if id.is_empty() {
        return json!({ "saved": false });
      }
      let result = {
        let mut state = lock(&self.state);
        let Some(entry) = state.library.iter_mut().find(|entry| entry.id == id) else {
          return json!({ "saved": false });
        };
        entry.progress = if clear { None } else { Some(clamped) };
        entry.duration = safe_duration.or(entry.duration);
        entry.last_played_at = Some(now);
        json!({
          "saved": !clear,
          "position": if clear { 0.0 } else { clamped },
          "duration": entry.duration,
        })
      };
      self.save_progress_state(immediate || clear);
      self.emit_snapshot();
      return result;
    }

    if kind == "torrent" {
      let hash = target
        .get("infoHash")
        .and_then(|value| value.as_str())
        .unwrap_or_default();
      let Some(index) = target.get("fileIndex").and_then(|value| value.as_u64()) else {
        return json!({ "saved": false });
      };
      if hash.is_empty() {
        return json!({ "saved": false });
      }
      let library_id = lock(&self.state)
        .library
        .iter()
        .find(|entry| entry.info_hash == hash && entry.file_index == index as usize)
        .map(|entry| entry.id.clone());
      if let Some(id) = library_id {
        return self.set_playback_progress(
          &json!({ "kind": "library", "id": id }),
          position,
          duration,
          immediate,
        );
      }
      let key = format!("{hash}:{index}");
      let result = {
        let mut progress = lock(&self.progress);
        if clear {
          progress.remove(&key);
        } else {
          let previous_duration = progress.get(&key).and_then(|value| value.duration);
          progress.insert(
            key,
            Playback {
              position: clamped,
              duration: safe_duration.or(previous_duration),
              updated_at: now,
            },
          );
        }
        json!({
          "saved": !clear,
          "position": if clear { 0.0 } else { clamped },
          "duration": safe_duration,
        })
      };
      self.save_progress_state(immediate || clear);
      self.emit_snapshot();
      return result;
    }

    json!({ "saved": false })
  }

  pub async fn remove_torrent(&self, info_hash: &str) -> anyhow::Result<()> {
    let _guard = self.download_lock.lock().await;
    if lock(&self.finalizing).contains(info_hash) {
      bail!("This download is finishing. Try again in a moment.");
    }
    let removed = lock(&self.torrents).remove(info_hash);
    let Some(entry) = removed else {
      let had_download = {
        let mut state = lock(&self.state);
        let before = state.downloads.len();
        state.downloads.retain(|download| download.info_hash != info_hash);
        state.downloads.len() != before
      };
      if had_download {
        let has_library = lock(&self.state)
          .library
          .iter()
          .any(|entry| entry.info_hash == info_hash);
        if !has_library {
          lock(&self.progress).retain(|key, _| !key.starts_with(&format!("{info_hash}:")));
          let online_prefix = format!("torrent:{info_hash}:");
          lock(&self.online_subtitles).retain(|key, _| !key.starts_with(&online_prefix));
          self
            .mutate_probe_cache(|probes| {
              probes.retain(|key, _| !key.starts_with(&online_prefix));
            })
            .await;
        }
        self.save_state();
        self.emit_snapshot();
      }
      return Ok(());
    };
    let has_library = lock(&self.state)
      .library
      .iter()
      .any(|entry| entry.info_hash == info_hash);
    let had_download = {
      let mut state = lock(&self.state);
      let before = state.downloads.len();
      state.downloads.retain(|download| download.info_hash != info_hash);
      state.downloads.len() != before
    };
    let output_folder = entry.handle.output_folder();
    if !has_library {
      lock(&self.progress).retain(|key, _| !key.starts_with(&format!("{info_hash}:")));
    }
    if had_download || !has_library {
      self.save_state();
    }
    if let Ok(session) = self.session().await {
      let _ = session
        .delete(TorrentIdOrHash::Hash(entry.handle.info_hash()), !has_library)
        .await;
    }
    if !has_library {
      let _ = std::fs::remove_file(
        self.data_dir
          .join("torrents")
          .join(format!("{info_hash}.torrent")),
      );
    }
    let sidecars = lock(&self.sidecar_subtitles)
      .remove(info_hash)
      .unwrap_or_default();
    if !has_library {
      for sidecar in sidecars {
        let _ = std::fs::remove_file(sidecar);
      }
      let cache_prefix = format!(
        "{}{}",
        output_folder.to_string_lossy(),
        std::path::MAIN_SEPARATOR
      );
      lock(&self.subtitle_cache).retain(|key, _| !key.starts_with(&cache_prefix));
      let online_prefix = format!("torrent:{info_hash}:");
      lock(&self.online_subtitles).retain(|key, _| !key.starts_with(&online_prefix));
      self
        .mutate_probe_cache(|probes| {
          probes.retain(|key, _| !key.starts_with(&online_prefix));
        })
        .await;
    }
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    Ok(())
  }

  pub async fn resume_downloads(&self) {
    let records: Vec<DownloadRecord> = lock(&self.state).downloads.clone();
    for record in records {
      if lock(&self.torrents).contains_key(&record.info_hash) {
        continue;
      }
      let torrent_path = self
        .data_dir
        .join("torrents")
        .join(format!("{}.torrent", record.info_hash));
      let bytes = match std::fs::read(&torrent_path) {
        Ok(bytes) => bytes,
        Err(_) => {
          self.set_download_error(
            &record.info_hash,
            "The torrent metadata is missing. Re-add the magnet link to resume.",
          );
          continue;
        }
      };
      let session = match self.session().await {
        Ok(session) => session,
        Err(error) => {
          self.set_download_error(&record.info_hash, &error.to_string());
          continue;
        }
      };
      let response = session
        .add_torrent(
          AddTorrent::from_bytes(bytes),
          Some(AddTorrentOptions {
            overwrite: true,
            only_files: Some(vec![]),
            ..Default::default()
          }),
        )
        .await;
      match response {
        Ok(AddTorrentResponse::Added(_, handle)) | Ok(AddTorrentResponse::AlreadyManaged(_, handle)) => {
          lock(&self.torrents).insert(
            record.info_hash.clone(),
            TorrentEntry {
              handle,
              added_at: record.started_at.clone(),
              entity: record.entity.clone(),
              files_cache: Arc::new(OnceLock::new()),
            },
          );
          let mut state = lock(&self.state);
          if let Some(download) = state
            .downloads
            .iter_mut()
            .find(|download| download.info_hash == record.info_hash)
          {
            if download.status == "downloading" {
              download.status = "queued".to_string();
            }
          }
          drop(state);
          self.save_state();
        }
        Ok(AddTorrentResponse::ListOnly(_)) => {
          self.set_download_error(&record.info_hash, "This torrent could not be opened.");
        }
        Err(error) => {
          self.set_download_error(&record.info_hash, &error.to_string());
        }
      }
    }
    self.pump_downloads().await;
    self.check_downloads().await;
    self.emit_snapshot();
  }

  pub async fn download_files(&self, info_hash: &str, raw_indices: Vec<usize>) -> anyhow::Result<Value> {
    let entry = self.get_entry(info_hash)?;
    let handle = entry.handle.clone();
    let file_infos = handle
      .with_metadata(|metadata| {
        metadata
          .file_infos
          .iter()
          .map(|file| (file.relative_filename.clone(), file.len))
          .collect::<Vec<_>>()
      })
      .map_err(|_| anyhow!("This torrent is still loading. Try again in a moment."))?;
    if file_infos.is_empty() {
      bail!("This torrent has no files.");
    }
    let mut requested: Vec<usize> = raw_indices
      .into_iter()
      .filter(|index| *index < file_infos.len())
      .collect();
    requested.sort_unstable();
    requested.dedup();
    if requested.is_empty() {
      bail!("Choose at least one file to download.");
    }
    if lock(&self.finalizing).contains(info_hash) {
      bail!("This download is finishing. Try again in a moment.");
    }

    let _guard = self.download_lock.lock().await;
    let saved_ids: HashSet<usize> = lock(&self.state)
      .library
      .iter()
      .filter(|entry| entry.info_hash == info_hash)
      .map(|entry| entry.file_index)
      .collect();
    let indices: Vec<usize> = requested
      .into_iter()
      .filter(|index| !saved_ids.contains(index))
      .collect();
    if indices.is_empty() {
      bail!("This file is already in your Library.");
    }

    let now = Utc::now().to_rfc3339();
    let mut added = Vec::new();
    let (status, file_indices) = {
      let mut state = lock(&self.state);
      let existing_index = state
        .downloads
        .iter()
        .position(|download| download.info_hash == info_hash);
      let mut download = if let Some(index) = existing_index {
        state.downloads[index].clone()
      } else {
        DownloadRecord {
          info_hash: info_hash.to_string(),
          name: handle
            .name()
            .unwrap_or_else(|| "Loading torrent…".to_string()),
          status: "queued".to_string(),
          started_at: now.clone(),
          queued_at: now.clone(),
          file_indices: Vec::new(),
          files_meta: Vec::new(),
          entity: entry.entity.clone(),
          error: None,
        }
      };
      for index in &indices {
        if !download.file_indices.contains(index) {
          download.file_indices.push(*index);
          added.push(*index);
        }
      }
      download.file_indices.sort_unstable();
      download.files_meta = files_meta_for(&handle, &self.download_dir, &download.file_indices);
      if !added.is_empty() {
        download.error = None;
      }
      if download.status == "paused" {
        // Keep paused until the user resumes.
      } else if download.status == "downloading" {
        // Newly added files are selected below.
      } else {
        download.status = "queued".to_string();
        if download.queued_at.is_empty() {
          download.queued_at = now.clone();
        }
        download.error = None;
      }
      let status = download.status.clone();
      let file_indices = download.file_indices.clone();
      if let Some(index) = existing_index {
        state.downloads[index] = download;
      } else {
        state.downloads.push(download);
      }
      (status, file_indices)
    };
    self.save_state();

    if status == "downloading" && !added.is_empty() {
      if let Err(error) = self.select_files(&handle, &file_indices).await {
        self.set_download_error(info_hash, &error.to_string());
      }
    }
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    drop(_guard);
    self.check_downloads().await;

    let final_status = lock(&self.state)
      .downloads
      .iter()
      .find(|download| download.info_hash == info_hash)
      .map(|download| download.status.clone())
      .unwrap_or(status);
    Ok(json!({
      "infoHash": info_hash,
      "fileIndices": file_indices,
      "status": final_status,
    }))
  }

  async fn select_files(&self, handle: &Arc<ManagedTorrent>, indices: &[usize]) -> anyhow::Result<()> {
    let initialized = tokio::time::timeout(Duration::from_secs(30), handle.wait_until_initialized())
      .await
      .map_err(|_| anyhow!("Timed out preparing this torrent."))?;
    initialized?;
    let session = self.session().await?;
    let selected: HashSet<usize> = indices.iter().copied().collect();
    session.update_only_files(handle, &selected).await?;
    Ok(())
  }

  fn set_download_error(&self, info_hash: &str, message: &str) {
    {
      let mut state = lock(&self.state);
      if let Some(download) = state
        .downloads
        .iter_mut()
        .find(|download| download.info_hash == info_hash)
      {
        download.status = "error".to_string();
        download.error = Some(message.to_string());
      }
    }
    self.save_state();
    self.emit_snapshot();
  }

  pub async fn pump_downloads(&self) {
    let _guard = self.download_lock.lock().await;
    self.pump_downloads_locked().await;
  }

  async fn pump_downloads_locked(&self) {
    let max_active = lock(&self.settings).max_active_downloads.max(1) as usize;
    loop {
      let active = lock(&self.state)
        .downloads
        .iter()
        .filter(|download| download.status == "downloading")
        .count();
      if active >= max_active {
        break;
      }
      let queued: Vec<DownloadRecord> = {
        let state = lock(&self.state);
        let mut queued: Vec<DownloadRecord> = state
          .downloads
          .iter()
          .filter(|download| download.status == "queued")
          .cloned()
          .collect();
        queued.sort_by(|left, right| left.queued_at.cmp(&right.queued_at));
        queued
      };
      let mut started = false;
      for record in queued {
        if lock(&self.finalizing).contains(&record.info_hash) {
          continue;
        }
        let Ok(entry) = self.get_entry(&record.info_hash) else {
          continue;
        };
        let ready = entry.handle.with_metadata(|metadata| metadata.file_infos.len()).is_ok();
        if !ready {
          let queued_at = chrono::DateTime::parse_from_rfc3339(&record.queued_at)
            .ok()
            .map(|value| value.with_timezone(&Utc));
          let elapsed = queued_at
            .map(|value| Utc::now().signed_duration_since(value))
            .unwrap_or_else(|| ChronoDuration::seconds(QUEUE_READY_GRACE_SECONDS + 1));
          if elapsed.num_seconds() < QUEUE_READY_GRACE_SECONDS {
            break;
          }
          continue;
        }
        let indices = record.file_indices.clone();
        let activated = {
          let mut state = lock(&self.state);
          if let Some(download) = state
            .downloads
            .iter_mut()
            .find(|download| download.info_hash == record.info_hash)
          {
            if download.status != "queued" {
              false
            } else {
              download.status = "downloading".to_string();
              download.error = None;
              true
            }
          } else {
            false
          }
        };
        if !activated {
          continue;
        }
        self.save_state();
        if let Err(error) = self.select_files(&entry.handle, &indices).await {
          self.set_download_error(&record.info_hash, &error.to_string());
        }
        self.emit_snapshot();
        started = true;
        break;
      }
      if !started {
        break;
      }
    }
  }

  pub async fn pause_download(&self, info_hash: &str) -> anyhow::Result<Value> {
    let _guard = self.download_lock.lock().await;
    if lock(&self.finalizing).contains(info_hash) {
      bail!("This download is finishing. Try again in a moment.");
    }
    let entry = self.get_entry(info_hash)?;
    {
      let mut state = lock(&self.state);
      let Some(download) = state
        .downloads
        .iter_mut()
        .find(|download| download.info_hash == info_hash)
      else {
        bail!("This torrent is not downloading.");
      };
      if download.status == "paused" {
        return Ok(json!({ "status": "paused" }));
      }
      download.status = "paused".to_string();
    }
    self.save_state();
    let _ = self.select_files(&entry.handle, &[]).await;
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    Ok(json!({ "status": "paused" }))
  }

  pub async fn resume_download(&self, info_hash: &str) -> anyhow::Result<Value> {
    let _guard = self.download_lock.lock().await;
    {
      let mut state = lock(&self.state);
      let Some(download) = state
        .downloads
        .iter_mut()
        .find(|download| download.info_hash == info_hash)
      else {
        bail!("This torrent is not downloading.");
      };
      if download.status != "paused" {
        return Ok(json!({ "status": download.status }));
      }
      download.status = "queued".to_string();
      download.queued_at = Utc::now().to_rfc3339();
      download.error = None;
    }
    self.save_state();
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    let status = lock(&self.state)
      .downloads
      .iter()
      .find(|download| download.info_hash == info_hash)
      .map(|download| download.status.clone())
      .unwrap_or_else(|| "queued".to_string());
    Ok(json!({ "status": status }))
  }

  pub async fn pause_all_downloads(&self) -> anyhow::Result<Value> {
    let _guard = self.download_lock.lock().await;
    let finalizing = lock(&self.finalizing).clone();
    let hashes: Vec<String> = {
      let mut state = lock(&self.state);
      let mut hashes = Vec::new();
      for download in state.downloads.iter_mut() {
        if download.status == "paused" || download.status == "error" {
          continue;
        }
        if finalizing.contains(&download.info_hash) {
          continue;
        }
        download.status = "paused".to_string();
        hashes.push(download.info_hash.clone());
      }
      hashes
    };
    if hashes.is_empty() {
      return Ok(json!({ "paused": 0 }));
    }
    self.save_state();
    for hash in &hashes {
      if let Ok(entry) = self.get_entry(hash) {
        let _ = self.select_files(&entry.handle, &[]).await;
      }
    }
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    Ok(json!({ "paused": hashes.len() }))
  }

  pub async fn resume_all_downloads(&self) -> anyhow::Result<Value> {
    let _guard = self.download_lock.lock().await;
    let finalizing = lock(&self.finalizing).clone();
    let now = Utc::now().to_rfc3339();
    let resumed = {
      let mut state = lock(&self.state);
      let mut resumed = 0usize;
      for download in state.downloads.iter_mut() {
        if download.status != "paused" || finalizing.contains(&download.info_hash) {
          continue;
        }
        download.status = "queued".to_string();
        download.queued_at = now.clone();
        download.error = None;
        resumed += 1;
      }
      resumed
    };
    if resumed == 0 {
      return Ok(json!({ "resumed": 0 }));
    }
    self.save_state();
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    Ok(json!({ "resumed": resumed }))
  }

  pub async fn retry_download(&self, info_hash: &str) -> anyhow::Result<Value> {
    let _guard = self.download_lock.lock().await;
    {
      let mut state = lock(&self.state);
      let Some(download) = state
        .downloads
        .iter_mut()
        .find(|download| download.info_hash == info_hash)
      else {
        bail!("This download is not active.");
      };
      if download.status != "error" {
        return Ok(json!({ "status": download.status }));
      }
      download.status = "queued".to_string();
      download.queued_at = Utc::now().to_rfc3339();
      download.error = None;
    }
    self.save_state();
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    let status = lock(&self.state)
      .downloads
      .iter()
      .find(|download| download.info_hash == info_hash)
      .map(|download| download.status.clone())
      .unwrap_or_else(|| "queued".to_string());
    Ok(json!({ "status": status }))
  }

  pub async fn move_download_in_queue(&self, info_hash: &str, direction: &str) -> anyhow::Result<Value> {
    let offset: isize = match direction {
      "up" => -1,
      "down" => 1,
      _ => bail!("Choose a queue direction."),
    };
    let _guard = self.download_lock.lock().await;
    let (moved, queue_position) = {
      let mut state = lock(&self.state);
      let Some(download) = state
        .downloads
        .iter()
        .find(|download| download.info_hash == info_hash)
      else {
        bail!("This download is not active.");
      };
      if download.status != "queued" {
        return Ok(json!({
          "moved": false,
          "status": download.status,
          "queuePosition": null,
        }));
      }
      let mut queued: Vec<DownloadRecord> = state
        .downloads
        .iter()
        .filter(|download| download.status == "queued")
        .cloned()
        .collect();
      queued.sort_by(|left, right| left.queued_at.cmp(&right.queued_at));
      let Some(index) = queued.iter().position(|item| item.info_hash == info_hash) else {
        return Ok(json!({ "moved": false, "status": "queued", "queuePosition": null }));
      };
      let next_index = (index as isize + offset).clamp(0, queued.len() as isize - 1) as usize;
      if next_index == index {
        return Ok(json!({
          "moved": false,
          "status": "queued",
          "queuePosition": index + 1,
        }));
      }
      queued.swap(index, next_index);
      let base = Utc::now() - ChronoDuration::seconds((queued.len() + 1) as i64);
      for (position, item) in queued.iter().enumerate() {
        let timestamp = base + ChronoDuration::seconds(position as i64);
        if let Some(download) = state
          .downloads
          .iter_mut()
          .find(|download| download.info_hash == item.info_hash)
        {
          download.queued_at = timestamp.to_rfc3339();
        }
      }
      (true, next_index + 1)
    };
    self.save_state();
    self.emit_snapshot();
    self.pump_downloads_locked().await;
    Ok(json!({
      "moved": moved,
      "status": "queued",
      "queuePosition": queue_position,
    }))
  }

  pub fn retry_peers(&self, info_hash: &str) -> anyhow::Result<Value> {
    let _ = self.get_entry(info_hash)?;
    Ok(json!({ "requested": true }))
  }

  pub async fn check_downloads(&self) {
    let records: Vec<DownloadRecord> = lock(&self.state)
      .downloads
      .iter()
      .filter(|download| download.status == "downloading" || download.status == "queued")
      .cloned()
      .collect();
    for record in records {
      if lock(&self.finalizing).contains(&record.info_hash) {
        continue;
      }
      let Ok(entry) = self.get_entry(&record.info_hash) else {
        continue;
      };
      let stats = entry.handle.stats();
      if let Some(error) = stats.error.clone() {
        self.set_download_error(&record.info_hash, &error);
        continue;
      }
      let Some(files) = cached_files_for(&entry, &self.download_dir) else {
        continue;
      };
      if record.file_indices.is_empty() {
        continue;
      }
      let all_done = record.file_indices.iter().all(|&index| {
        let length = files.get(index).map(|file| file.length).unwrap_or(0);
        length == 0 || stats.file_progress.get(index).copied().unwrap_or(0) >= length
      });
      if !all_done {
        continue;
      }
      match self.finalize_download(&record.info_hash).await {
        Ok(()) => {
          self.pump_downloads().await;
        }
        Err(error) => {
          self.set_download_error(&record.info_hash, &error.to_string());
          self.emit_notice("error", &error.to_string());
        }
      }
    }
  }

  async fn finalize_download(&self, info_hash: &str) -> anyhow::Result<()> {
    {
      let mut finalizing = lock(&self.finalizing);
      if !finalizing.insert(info_hash.to_string()) {
        return Ok(());
      }
    }
    let result = self.finalize_download_inner(info_hash).await;
    lock(&self.finalizing).remove(info_hash);
    result
  }

  async fn finalize_download_inner(&self, info_hash: &str) -> anyhow::Result<()> {
    let entry = self.get_entry(info_hash)?;
    let handle = entry.handle.clone();
    let record = lock(&self.state)
      .downloads
      .iter()
      .find(|download| download.info_hash == info_hash)
      .cloned()
      .ok_or_else(|| anyhow!("This download is not active."))?;
    let file_infos = handle
      .with_metadata(|metadata| {
        metadata
          .file_infos
          .iter()
          .map(|file| (file.relative_filename.clone(), file.len))
          .collect::<Vec<_>>()
      })
      .map_err(|_| anyhow!("This torrent is not ready."))?;
    let poster_path = match &entry.entity {
      Some(entity) => self.cache_entity_poster(entity).await,
      None => None,
    };
    let now = Utc::now().to_rfc3339();
    let mut added_entries = Vec::new();

    for &index in &record.file_indices {
      let Some((relative_filename, length)) = file_infos.get(index).cloned() else {
        continue;
      };
      let Some(relative_path) =
        library::file_relative_path(handle.output_folder(), &self.download_dir, &relative_filename)
      else {
        continue;
      };
      let Some(absolute_path) = library::abs_for_relative(&self.download_dir, &relative_path) else {
        continue;
      };
      if !absolute_path.is_file() {
        continue;
      }
      let mut final_path = absolute_path.clone();
      let mut final_name = absolute_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_string();
      let is_series = entry
        .entity
        .as_ref()
        .map(|entity| entity.kind == "series")
        .unwrap_or(false);
      let episode = library::parse_episode_name(&final_name)
        .or_else(|| if is_series { library::episode_from_hint(&final_name) } else { None });
      if let Some(entity) = &entry.entity {
        if entity.kind == "series" {
          if let (Some(title), Some((season, episode))) = (entity.title.as_deref(), episode) {
            let extension = absolute_path
              .extension()
              .and_then(|value| value.to_str())
              .map(|value| format!(".{value}"))
              .unwrap_or_default();
            let desired_name = library::episode_file_name(title, season, episode, &extension);
            let desired = absolute_path
              .parent()
              .unwrap_or(&self.download_dir)
              .join(desired_name);
            if desired != absolute_path {
              let target = library::unique_file_path(&desired);
              if std::fs::rename(&absolute_path, &target).is_ok() {
                final_path = target;
                final_name = final_path
                  .file_name()
                  .and_then(|value| value.to_str())
                  .unwrap_or_default()
                  .to_string();
                let renamed = crate::subtitles::rename_sidecar_files(&absolute_path, &final_path);
                if !renamed.is_empty() {
                  let mut sidecars = lock(&self.sidecar_subtitles);
                  if let Some(paths) = sidecars.get_mut(info_hash) {
                    for path in paths.iter_mut() {
                      for (old, new) in &renamed {
                        if path == old {
                          *path = new.clone();
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
      let final_relative = final_path
        .strip_prefix(&self.download_dir)
        .map(|path| path.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| relative_path.clone());
      let stream_key = format!("{info_hash}:{index}");
      let saved_playback = lock(&self.progress).get(&stream_key).cloned();
      let existing = lock(&self.state)
        .library
        .iter()
        .find(|item| item.id == format!("{info_hash}:{index}"))
        .cloned();
      let media_type = if ffmpeg::is_video_file(&final_name) {
        "video"
      } else if ffmpeg::is_audio_file(&final_name) {
        "audio"
      } else {
        "other"
      };
      let entity = entry.entity.as_ref();
      let library_entry = LibraryEntry {
        id: format!("{info_hash}:{index}"),
        info_hash: info_hash.to_string(),
        file_index: index,
        title: ffmpeg::display_title(&final_name),
        file_name: final_name,
        relative_path: final_relative,
        size: length,
        media_type: media_type.to_string(),
        added_at: now.clone(),
        entity_id: entity.map(|value| value.id.clone()),
        entity_type: entity.map(|value| value.kind.clone()),
        entity_title: entity.and_then(|value| value.title.clone()),
        poster_url: entity.and_then(|value| value.poster.clone()),
        poster_path: poster_path.clone(),
        season: episode.map(|value| value.0),
        episode: episode.map(|value| value.1),
        progress: saved_playback
          .as_ref()
          .map(|value| value.position)
          .or_else(|| existing.as_ref().and_then(|value| value.progress)),
        duration: saved_playback
          .as_ref()
          .and_then(|value| value.duration)
          .or_else(|| existing.as_ref().and_then(|value| value.duration)),
        last_played_at: saved_playback
          .as_ref()
          .map(|value| value.updated_at.clone())
          .or_else(|| existing.as_ref().and_then(|value| value.last_played_at.clone())),
        source: None,
        local_path: None,
      };
      added_entries.push(library_entry);
    }

    if added_entries.is_empty() {
      bail!("The downloaded files could not be found on disk.");
    }

    {
      let mut state = lock(&self.state);
      for library_entry in &added_entries {
        if let Some(existing) = state
          .library
          .iter_mut()
          .find(|item| item.id == library_entry.id)
        {
          *existing = library_entry.clone();
        } else {
          state.library.push(library_entry.clone());
        }
      }
      state.downloads.retain(|download| download.info_hash != info_hash);
    }
    {
      let mut progress = lock(&self.progress);
      for library_entry in &added_entries {
        progress.remove(&format!("{}:{}", library_entry.info_hash, library_entry.file_index));
      }
    }
    self.file_exists_cache.clear();
    self.save_state();

    lock(&self.torrents).remove(info_hash);
    if let Ok(session) = self.session().await {
      let _ = session
        .delete(TorrentIdOrHash::Hash(handle.info_hash()), false)
        .await;
    }
    self.emit_snapshot();
    let message = if added_entries.len() == 1 {
      format!("\"{}\" is saved in your Library.", added_entries[0].title)
    } else {
      format!("{} files are saved in your Library.", added_entries.len())
    };
    self.emit_notice("success", &message);
    Ok(())
  }

  async fn cache_entity_poster(&self, entity: &Entity) -> Option<String> {
    let poster_url = entity.poster.as_deref()?;
    if !library::is_allowed_poster_url(poster_url) {
      return None;
    }
    let safe_id: String = entity
      .id
      .chars()
      .map(|character| {
        if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
          character
        } else {
          '_'
        }
      })
      .collect();
    if safe_id.is_empty() {
      return None;
    }
    let directory = self.download_dir.join(".streami").join("posters");
    if let Ok(entries) = std::fs::read_dir(&directory) {
      for item in entries.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if name.starts_with(&format!("{safe_id}.")) {
          self.file_exists_cache.invalidate(&item.path());
          return Some(format!(".streami/posters/{name}"));
        }
      }
    }
    let client = crate::http::client_builder(Duration::from_secs(15))
      .build()
      .ok()?;
    let response = client
      .get(poster_url)
      .header("accept", "image/*")
      .send()
      .await
      .ok()?;
    if !response.status().is_success() {
      return None;
    }
    let content_type = response
      .headers()
      .get(reqwest::header::CONTENT_TYPE)
      .and_then(|value| value.to_str().ok())
      .unwrap_or("")
      .split(';')
      .next()
      .unwrap_or("")
      .trim()
      .to_ascii_lowercase();
    if !content_type.starts_with("image/") || content_type == "image/svg+xml" {
      return None;
    }
    let extension = match content_type.as_str() {
      "image/webp" => ".webp",
      "image/png" => ".png",
      "image/gif" => ".gif",
      _ => ".jpg",
    };
    let bytes = response.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > 5 * 1024 * 1024 {
      return None;
    }
    std::fs::create_dir_all(&directory).ok()?;
    let file_name = format!("{safe_id}{extension}");
    let poster_path = directory.join(&file_name);
    std::fs::write(&poster_path, &bytes).ok()?;
    self.file_exists_cache.invalidate(&poster_path);
    Some(format!(".streami/posters/{file_name}"))
  }

  pub fn library_entry(&self, id: &str) -> Option<LibraryEntry> {
    lock(&self.state)
      .library
      .iter()
      .find(|entry| entry.id == id)
      .cloned()
  }

  pub fn library_entry_path(&self, entry: &LibraryEntry) -> Option<PathBuf> {
    library::entry_absolute_path(&self.download_dir, entry)
  }

  pub async fn get_library_media_info(
    &self,
    id: &str,
    options: Option<LibraryMediaOptions>,
  ) -> anyhow::Result<Value> {
    let entry = self
      .library_entry(id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    let path = self
      .library_entry_path(&entry)
      .ok_or_else(|| anyhow!("This file is unavailable."))?;
    let metadata = std::fs::metadata(&path).map_err(|_| anyhow!("This file is unavailable."))?;
    if !metadata.is_file() {
      bail!("This file is unavailable.");
    }
    let mtime_ms = metadata
      .modified()
      .ok()
      .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
      .map(|duration| duration.as_millis())
      .unwrap_or(0);
    let probe_key = format!("local:{}:{}:{}", entry.id, metadata.len(), mtime_ms);
    let input = path.to_string_lossy().to_string();
    let probe = self
      .probe_media(&input, &probe_key, Duration::from_secs(15))
      .await;
    let audios = probe
      .as_ref()
      .map(|value| value.audios.clone())
      .unwrap_or_default();
    let requested_audio = options.and_then(|value| value.audio_index).unwrap_or(0);
    let audio_index = if requested_audio > 0 && requested_audio < audios.len() {
      requested_audio
    } else {
      0
    };
    let force_audio_transcode = audio_index > 0;
    if force_audio_transcode && self.ffmpeg.is_none() {
      #[cfg(not(target_os = "android"))]
      bail!("This audio track needs ffmpeg to play in Streami.");
    }
    let transcode = self.ffmpeg.is_some()
      && (ffmpeg::needs_local_transcode(probe.as_ref(), &entry.file_name) || force_audio_transcode);
    let duration = probe
      .as_ref()
      .and_then(|value| value.duration)
      .or(entry.duration);
    let progress = entry
      .progress
      .filter(|value| value.is_finite() && *value > 0.0)
      .unwrap_or(0.0);
    Ok(json!({
      "duration": duration,
      "transcode": transcode,
      "videoTranscode": ffmpeg::needs_video_transcode(probe.as_ref(), &entry.file_name),
      "videoCodec": probe.as_ref().and_then(|value| value.video_codec.clone()),
      "audioCodec": probe.as_ref().and_then(|value| value.audio_codec.clone()),
      "videoWidth": probe.as_ref().and_then(|value| value.video_width),
      "videoHeight": probe.as_ref().and_then(|value| value.video_height),
      "videoBitrate": probe.as_ref().and_then(|value| value.video_bitrate),
      "audioBitrate": probe.as_ref().and_then(|value| value.audio_bitrate),
      "audioIndex": audio_index,
      "audios": audios,
      "progress": progress,
    }))
  }

  pub fn add_local_video(&self, raw_path: &str) -> anyhow::Result<Value> {
    let raw = raw_path.trim();
    if raw.is_empty() || !Path::new(raw).is_absolute() {
      bail!("Choose a video file from this computer.");
    }
    let raw_name = Path::new(raw)
      .file_name()
      .and_then(|value| value.to_str())
      .unwrap_or_default()
      .to_string();
    if !ffmpeg::is_video_file(&raw_name) {
      bail!("That file is not a supported video.");
    }
    let mut absolute = std::fs::canonicalize(raw).unwrap_or_else(|_| PathBuf::from(raw));
    let metadata = std::fs::metadata(&absolute).map_err(|_| anyhow!("That video file could not be found."))?;
    if !metadata.is_file() {
      bail!("That is not a video file.");
    }
    let mut file_name = absolute
      .file_name()
      .and_then(|value| value.to_str())
      .unwrap_or_default()
      .to_string();
    if !ffmpeg::is_video_file(&file_name) {
      absolute = PathBuf::from(raw);
      file_name = raw_name;
    }
    let local_path = absolute.to_string_lossy().to_string();
    let hash = library::sha1_hex(local_path.as_bytes());
    let short_hash = &hash[..16];
    let id = format!("local:{short_hash}");
    let info_hash = format!("local{short_hash}");
    let mut state = lock(&self.state);
    if let Some(existing) = state.library.iter_mut().find(|entry| {
      entry.id == id
        || (entry.source.as_deref() == Some("local")
          && entry.local_path.as_deref() == Some(local_path.as_str()))
    }) {
      existing.source = Some("local".to_string());
      existing.local_path = Some(local_path);
      existing.file_name = file_name.clone();
      existing.title = ffmpeg::display_title(&file_name);
      existing.size = metadata.len();
      existing.media_type = "video".to_string();
      let result = json!({
        "id": existing.id,
        "title": existing.title,
        "existing": true,
      });
      drop(state);
      self.file_exists_cache.invalidate(&absolute);
      self.save_state();
      self.emit_snapshot();
      return Ok(result);
    }
    let entry = LibraryEntry {
      id: id.clone(),
      info_hash,
      file_index: 0,
      title: ffmpeg::display_title(&file_name),
      file_name,
      relative_path: String::new(),
      size: metadata.len(),
      media_type: "video".to_string(),
      added_at: Utc::now().to_rfc3339(),
      entity_id: None,
      entity_type: None,
      entity_title: None,
      poster_url: None,
      poster_path: None,
      season: None,
      episode: None,
      progress: None,
      duration: None,
      last_played_at: None,
      source: Some("local".to_string()),
      local_path: Some(local_path),
    };
    let result = json!({
      "id": entry.id,
      "title": entry.title,
      "existing": false,
    });
    state.library.push(entry);
    drop(state);
    self.file_exists_cache.invalidate(&absolute);
    self.save_state();
    self.emit_snapshot();
    Ok(result)
  }

  pub fn add_local_folder(&self, raw_path: &str) -> anyhow::Result<Value> {
    let raw = raw_path.trim();
    if raw.is_empty() || !Path::new(raw).is_absolute() {
      bail!("Choose a folder from this computer.");
    }
    let root = std::fs::canonicalize(raw).unwrap_or_else(|_| PathBuf::from(raw));
    let metadata = std::fs::metadata(&root).map_err(|_| anyhow!("That folder could not be found."))?;
    if !metadata.is_dir() {
      bail!("That is not a folder.");
    }
    let files = library::collect_video_files(&root);
    let total = files.len();
    let mut added: Vec<Value> = Vec::new();
    let mut skipped = 0usize;
    let mut failed = 0usize;
    {
      let mut state = lock(&self.state);
      let mut existing_ids: HashSet<String> = state.library.iter().map(|entry| entry.id.clone()).collect();
      let mut existing_paths: HashSet<String> = state
        .library
        .iter()
        .filter(|entry| entry.source.as_deref() == Some("local"))
        .filter_map(|entry| entry.local_path.clone())
        .collect();
      for path in files {
        let absolute = std::fs::canonicalize(&path).unwrap_or(path);
        let Some(file_name) = absolute
          .file_name()
          .and_then(|value| value.to_str())
          .map(|value| value.to_string())
        else {
          failed += 1;
          continue;
        };
        if !ffmpeg::is_video_file(&file_name) {
          failed += 1;
          continue;
        }
        let Ok(metadata) = std::fs::metadata(&absolute) else {
          failed += 1;
          continue;
        };
        if !metadata.is_file() {
          failed += 1;
          continue;
        }
        let local_path = absolute.to_string_lossy().to_string();
        let hash = library::sha1_hex(local_path.as_bytes());
        let short_hash = &hash[..16];
        let id = format!("local:{short_hash}");
        let info_hash = format!("local{short_hash}");
        if existing_ids.contains(&id) || existing_paths.contains(&local_path) {
          skipped += 1;
          continue;
        }
        let entry = LibraryEntry {
          id: id.clone(),
          info_hash,
          file_index: 0,
          title: ffmpeg::display_title(&file_name),
          file_name,
          relative_path: String::new(),
          size: metadata.len(),
          media_type: "video".to_string(),
          added_at: Utc::now().to_rfc3339(),
          entity_id: None,
          entity_type: None,
          entity_title: None,
          poster_url: None,
          poster_path: None,
          season: None,
          episode: None,
          progress: None,
          duration: None,
          last_played_at: None,
          source: Some("local".to_string()),
          local_path: Some(local_path.clone()),
        };
        existing_ids.insert(id);
        existing_paths.insert(local_path);
        added.push(json!({ "id": entry.id, "title": entry.title }));
        state.library.push(entry);
      }
    }
    if !added.is_empty() {
      self.file_exists_cache.clear();
      self.save_state();
      self.emit_snapshot();
    }
    Ok(json!({
      "folder": root.to_string_lossy(),
      "total": total,
      "addedCount": added.len(),
      "skippedCount": skipped,
      "failedCount": failed,
      "added": added,
    }))
  }

  pub async fn delete_library_item(&self, id: &str) -> anyhow::Result<Value> {
    let entry = self
      .library_entry(id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    let is_local = entry.source.as_deref() == Some("local");
    let absolute_path = self
      .library_entry_path(&entry)
      .ok_or_else(|| anyhow!("The file path is not safe to delete."))?;
    if !is_local {
      match std::fs::remove_file(&absolute_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => bail!("Could not delete the file: {error}"),
      }
    }
    {
      let mut state = lock(&self.state);
      state.library.retain(|item| item.id != entry.id);
      if let Some(poster_path) = &entry.poster_path {
        let still_used = state
          .library
          .iter()
          .any(|item| item.poster_path.as_ref() == Some(poster_path));
        if !still_used {
          if let Some(poster_absolute) = library::abs_for_relative(&self.download_dir, poster_path) {
            let _ = std::fs::remove_file(poster_absolute);
          }
        }
      }
      let torrent_still_used = state
        .library
        .iter()
        .any(|item| item.info_hash == entry.info_hash)
        || state
          .downloads
          .iter()
          .any(|download| download.info_hash == entry.info_hash);
      if !is_local && !torrent_still_used {
        let _ = std::fs::remove_file(
          self.data_dir
            .join("torrents")
            .join(format!("{}.torrent", entry.info_hash)),
        );
      }
    }
    let safe_id: String = entry
      .id
      .chars()
      .map(|character| {
        if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
          character
        } else {
          '_'
        }
      })
      .collect();
    if let Ok(entries) = std::fs::read_dir(self.download_dir.join(".streami").join("thumbnails")) {
      let prefix = format!("{safe_id}-");
      for item in entries.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if name.starts_with(&prefix) {
          let _ = std::fs::remove_file(item.path());
        }
      }
    }
    lock(&self.progress).remove(&format!("{}:{}", entry.info_hash, entry.file_index));
    if let Ok(entries) = std::fs::read_dir(self.data_dir.join("transcodes")) {
      let hash: String = entry
        .info_hash
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .collect();
      let prefix = format!("{hash}-{}", entry.file_index);
      for item in entries.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if is_transcode_cache_name(&name, &prefix) {
          let _ = std::fs::remove_file(item.path());
        }
      }
    }
    if !is_local {
      crate::subtitles::delete_sidecar_subtitles(&absolute_path);
    }
    {
      let prefix = format!("{}:", absolute_path.to_string_lossy());
      lock(&self.subtitle_cache).retain(|key, _| !key.starts_with(&prefix));
    }
    {
      let old_base = absolute_path.with_extension("").to_string_lossy().to_string();
      let old_prefix = format!("{old_base}.");
      let mut sidecars = lock(&self.sidecar_subtitles);
      for paths in sidecars.values_mut() {
        paths.retain(|path| !path.to_string_lossy().starts_with(&old_prefix));
      }
      sidecars.retain(|_, paths| !paths.is_empty());
    }
    let library_key = format!("library:{}", entry.id);
    let torrent_key = format!("torrent:{}:{}", entry.info_hash, entry.file_index);
    lock(&self.online_subtitles).retain(|key, _| key != &library_key && key != &torrent_key);
    self
      .mutate_probe_cache(|probes| {
        let prefix = format!("local:{}:", entry.id);
        probes.retain(|key, _| !key.starts_with(&prefix) && key != &torrent_key);
      })
      .await;
    self.file_exists_cache.clear();
    self.save_state();
    self.emit_snapshot();
    Ok(json!({
      "id": entry.id,
      "title": entry.title,
      "deletedFile": !is_local,
    }))
  }

  pub fn show_library_item_in_folder(&self, id: &str) -> anyhow::Result<bool> {
    let entry = self
      .library_entry(id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    let path = self
      .library_entry_path(&entry)
      .ok_or_else(|| anyhow!("This file is unavailable."))?;
    if !path.is_file() {
      bail!("This file is no longer on disk.");
    }
    library::open_in_folder(&path)?;
    Ok(true)
  }

  async fn cinemeta_candidates(&self, title: &str) -> Vec<Value> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();
    let (movie, series) = tokio::join!(
      crate::catalog::search("movie", title, ""),
      crate::catalog::search("series", title, "")
    );
    for result in [movie, series] {
      let Ok(Value::Array(items)) = result else {
        continue;
      };
      for item in items {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
        if id.is_empty() || kind.is_empty() {
          continue;
        }
        if seen.insert(format!("{kind}:{id}")) {
          candidates.push(item);
        }
      }
    }
    candidates
  }

  async fn parsed_media_for_entry(&self, entry: &LibraryEntry) -> library::ParsedMediaName {
    let parsed = library::parse_media_name(&entry.file_name);
    let Some(path) = self.library_entry_path(entry) else {
      return parsed;
    };
    let Ok(metadata) = std::fs::metadata(&path) else {
      return parsed;
    };
    if !metadata.is_file() {
      return parsed;
    }
    let mtime_ms = metadata
      .modified()
      .ok()
      .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
      .map(|duration| duration.as_millis())
      .unwrap_or(0);
    let probe_key = format!("local:{}:{}:{}", entry.id, metadata.len(), mtime_ms);
    let input = path.to_string_lossy().to_string();
    let Some(probe) = self
      .probe_media(&input, &probe_key, Duration::from_secs(5))
      .await
    else {
      return parsed;
    };
    parsed_media_with_probe(parsed, &probe)
  }

  async fn collect_metadata_candidates(
    &self,
    entry: &LibraryEntry,
    include_anime: bool,
  ) -> Vec<Value> {
    let parsed = self.parsed_media_for_entry(entry).await;
    if parsed.title.trim().is_empty() {
      return Vec::new();
    }
    let mut scored: Vec<(i32, Value)> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let candidates = self.cinemeta_candidates(&parsed.title).await;
    add_cinemeta_candidates(&mut scored, &mut seen, &candidates, &parsed);
    if let Some(entity_title) = entry.entity_title.as_deref() {
      if library::normalize_title(entity_title) != library::normalize_title(&parsed.title) {
        let mut entity_parsed = parsed.clone();
        entity_parsed.title = entity_title.to_string();
        let candidates = self.cinemeta_candidates(entity_title).await;
        add_cinemeta_candidates(&mut scored, &mut seen, &candidates, &entity_parsed);
      }
    }
    if include_anime {
      if let Some(anime) = crate::anime::match_anime(&parsed.title, parsed.year).await {
        let anime_name = anime.get("name").and_then(Value::as_str).unwrap_or("");
        let anime_year = anime.get("year").and_then(Value::as_str).unwrap_or("");
        let anime_kind = anime.get("type").and_then(Value::as_str).unwrap_or("");
        let base_score = library::score_media_candidate(&parsed, anime_name, anime_year, anime_kind);
        push_scored_candidate(&mut scored, &mut seen, &anime, base_score.max(70), "anilist");
        if !anime_name.is_empty()
          && library::normalize_title(anime_name) != library::normalize_title(&parsed.title)
        {
          let mut anime_parsed = parsed.clone();
          anime_parsed.title = anime_name.to_string();
          let candidates = self.cinemeta_candidates(anime_name).await;
          add_cinemeta_candidates(&mut scored, &mut seen, &candidates, &anime_parsed);
        }
      }
    }
    let has_positive = scored.iter().any(|(score, _)| *score > 0);
    if has_positive {
      scored.retain(|(score, _)| *score > 0);
    }
    scored.sort_by(|left, right| right.0.cmp(&left.0));
    scored
      .into_iter()
      .take(8)
      .map(|(_, mut candidate)| {
        let current = entry.entity_id.as_deref() == candidate.get("id").and_then(Value::as_str)
          && entry.entity_type.as_deref() == candidate.get("type").and_then(Value::as_str);
        if let Some(object) = candidate.as_object_mut() {
          object.insert("current".to_string(), json!(current));
        }
        candidate
      })
      .collect()
  }

  async fn apply_metadata_candidate(
    &self,
    entry_id: &str,
    candidate: &Value,
  ) -> anyhow::Result<Value> {
    let entry = self
      .library_entry(entry_id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    let entity_id = candidate
      .get("id")
      .and_then(Value::as_str)
      .unwrap_or("")
      .trim()
      .to_string();
    let valid_id = entity_id.len() <= 100
      && (crate::catalog::is_imdb_id(&entity_id)
        || entity_id
          .strip_prefix("anilist:")
          .map(|digits| {
            !digits.is_empty() && digits.chars().all(|character| character.is_ascii_digit())
          })
          .unwrap_or(false));
    if !valid_id {
      bail!("That metadata match is not valid.");
    }
    let entity_type = candidate
      .get("type")
      .and_then(Value::as_str)
      .unwrap_or("");
    if !matches!(entity_type, "movie" | "series") {
      bail!("That metadata match is not valid.");
    }
    let entity_type = entity_type.to_string();
    let entity_title = candidate
      .get("name")
      .and_then(Value::as_str)
      .unwrap_or("")
      .trim()
      .chars()
      .take(200)
      .collect::<String>();
    if entity_title.is_empty() {
      bail!("That metadata match is not valid.");
    }
    let poster = candidate
      .get("poster")
      .and_then(Value::as_str)
      .filter(|value| library::is_allowed_poster_url(value))
      .map(|value| value.to_string());
    let entity = Entity {
      id: entity_id.clone(),
      kind: entity_type.clone(),
      title: Some(entity_title.clone()),
      poster: poster.clone(),
    };
    let poster_path = self.cache_entity_poster(&entity).await;
    let parsed = self.parsed_media_for_entry(&entry).await;
    let matched_title_key = library::normalize_title(&parsed.title);
    let has_episode = parsed.season.is_some() || parsed.episode.is_some();
    let previous_entity_id = entry.entity_id.clone();

    let updated_entries = {
      let mut state = lock(&self.state);
      let mut updated = Vec::new();
      for item in state.library.iter_mut() {
        let is_target = item.id == entry.id;
        let (season, episode) = if is_target {
          (
            parsed.season.or(item.season),
            parsed.episode.or(item.episode),
          )
        } else {
          if item.entity_id.is_some() && item.entity_id != previous_entity_id {
            continue;
          }
          let sibling = library::parse_media_name(&item.file_name);
          if library::normalize_title(&sibling.title) != matched_title_key {
            continue;
          }
          let sibling_has_episode = sibling.season.is_some() || sibling.episode.is_some();
          if sibling_has_episode != has_episode {
            continue;
          }
          if let (Some(left), Some(right)) = (parsed.year, sibling.year) {
            if left.abs_diff(right) > 1 {
              continue;
            }
          }
          (
            sibling.season.or(item.season),
            sibling.episode.or(item.episode),
          )
        };
        let display_title = if entity_type == "series" {
          match (season, episode) {
            (Some(season), Some(episode)) => {
              format!("{entity_title} S{season:02}E{episode:02}")
            }
            _ => entity_title.clone(),
          }
        } else {
          entity_title.clone()
        };
        item.title = display_title;
        item.entity_id = Some(entity_id.clone());
        item.entity_type = Some(entity_type.clone());
        item.entity_title = Some(entity_title.clone());
        item.poster_url = poster.clone();
        item.poster_path = poster_path.clone();
        if entity_type == "series" {
          if season.is_some() {
            item.season = season;
          }
          if episode.is_some() {
            item.episode = episode;
          }
        } else {
          item.season = None;
          item.episode = None;
        }
        updated.push(item.clone());
      }
      updated
    };

    if updated_entries.is_empty() {
      bail!("This item is no longer in your Library.");
    }
    self.save_state();
    self.emit_snapshot();
    let target = updated_entries
      .iter()
      .find(|item| item.id == entry.id)
      .cloned()
      .unwrap_or_else(|| updated_entries[0].clone());
    Ok(json!({
      "id": target.id,
      "title": target.title,
      "entityId": target.entity_id,
      "entityType": target.entity_type,
      "entityTitle": target.entity_title,
      "posterUrl": target.poster_url,
      "season": target.season,
      "episode": target.episode,
      "matchedCount": updated_entries.len(),
    }))
  }

  pub async fn match_library_metadata(&self, id: &str) -> anyhow::Result<Value> {
    self.match_library_metadata_inner(id, true).await
  }

  async fn match_library_metadata_inner(
    &self,
    id: &str,
    flush_probe: bool,
  ) -> anyhow::Result<Value> {
    let entry = self
      .library_entry(id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    let parsed = self.parsed_media_for_entry(&entry).await;
    if parsed.title.trim().is_empty() {
      bail!("Could not read a title from this file name.");
    }
    let mut candidates = self.collect_metadata_candidates(&entry, false).await;
    let mut best = candidates
      .iter()
      .find(|candidate| candidate.get("score").and_then(Value::as_i64).unwrap_or(0) >= 25)
      .cloned();
    if best.is_none() {
      candidates = self.collect_metadata_candidates(&entry, true).await;
      best = candidates
        .iter()
        .find(|candidate| candidate.get("score").and_then(Value::as_i64).unwrap_or(0) >= 25)
        .cloned();
    }
    let candidate =
      best.ok_or_else(|| anyhow!("No metadata match found for \"{}\".", parsed.title))?;
    let result = self.apply_metadata_candidate(&entry.id, &candidate).await;
    if flush_probe {
      self.flush_probe_cache().await;
    }
    result
  }

  pub async fn library_metadata_candidates(&self, id: &str) -> anyhow::Result<Value> {
    let entry = self
      .library_entry(id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    let candidates = self.collect_metadata_candidates(&entry, true).await;
    Ok(json!({
      "id": entry.id,
      "title": entry.title,
      "fileName": entry.file_name,
      "entityId": entry.entity_id,
      "entityType": entry.entity_type,
      "entityTitle": entry.entity_title,
      "candidates": candidates,
    }))
  }

  pub async fn apply_library_metadata(
    &self,
    id: &str,
    candidate: &Value,
  ) -> anyhow::Result<Value> {
    let result = self.apply_metadata_candidate(id, candidate).await;
    self.flush_probe_cache().await;
    result
  }

  pub fn clear_library_metadata(&self, id: &str) -> anyhow::Result<Value> {
    let entry = self
      .library_entry(id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    let parsed = library::parse_media_name(&entry.file_name);
    let matched_title_key = library::normalize_title(&parsed.title);
    let has_episode = parsed.season.is_some() || parsed.episode.is_some();
    let previous_entity_id = entry.entity_id.clone();
    let mut poster_paths = Vec::new();
    let mut cleared_count = 0usize;
    {
      let mut state = lock(&self.state);
      for item in state.library.iter_mut() {
        let is_target = item.id == entry.id;
        if !is_target {
          if previous_entity_id.is_none() || item.entity_id != previous_entity_id {
            continue;
          }
          let sibling = library::parse_media_name(&item.file_name);
          if library::normalize_title(&sibling.title) != matched_title_key {
            continue;
          }
          let sibling_has_episode = sibling.season.is_some() || sibling.episode.is_some();
          if sibling_has_episode != has_episode {
            continue;
          }
        }
        if let Some(poster_path) = item.poster_path.take() {
          poster_paths.push(poster_path);
        }
        item.title = ffmpeg::display_title(&item.file_name);
        item.entity_id = None;
        item.entity_type = None;
        item.entity_title = None;
        item.poster_url = None;
        cleared_count += 1;
      }
    }
    for poster_path in poster_paths {
      let still_used = lock(&self.state)
        .library
        .iter()
        .any(|item| item.poster_path.as_ref() == Some(&poster_path));
      if !still_used {
        if let Some(absolute) = library::abs_for_relative(&self.download_dir, &poster_path) {
          let _ = std::fs::remove_file(absolute);
        }
      }
    }
    self.file_exists_cache.clear();
    self.save_state();
    self.emit_snapshot();
    let updated = self
      .library_entry(&entry.id)
      .ok_or_else(|| anyhow!("This item is no longer in your Library."))?;
    Ok(json!({
      "id": updated.id,
      "title": updated.title,
      "clearedCount": cleared_count,
    }))
  }

  pub async fn match_unmatched_library_metadata(&self) -> anyhow::Result<Value> {
    let ids: Vec<String> = {
      let state = lock(&self.state);
      state
        .library
        .iter()
        .filter(|entry| entry.entity_id.is_none())
        .map(|entry| entry.id.clone())
        .collect()
    };
    let total = ids.len();
    for id in &ids {
      let still_unmatched = self
        .library_entry(id)
        .map(|entry| entry.entity_id.is_none())
        .unwrap_or(false);
      if !still_unmatched {
        continue;
      }
      let _ = self.match_library_metadata_inner(id, false).await;
    }
    self.flush_probe_cache().await;
    let matched = ids
      .iter()
      .filter(|id| {
        self
          .library_entry(id)
          .map(|entry| entry.entity_id.is_some())
          .unwrap_or(false)
      })
      .count();
    let failed = total.saturating_sub(matched);
    Ok(json!({
      "total": total,
      "matched": matched,
      "failed": failed,
    }))
  }

  pub fn snapshot(&self) -> Value {
    let (downloads, mut library, saved_titles) = {
      let state = lock(&self.state);
      (
        state.downloads.clone(),
        state.library.clone(),
        state.saved_titles.clone(),
      )
    };
    library.sort_by(|left, right| right.added_at.cmp(&left.added_at));
    let library_json: Vec<Value> = library
      .iter()
      .map(|entry| self.library_snapshot(entry))
      .collect();
    let mut library_playback_by_hash: HashMap<String, HashMap<usize, Playback>> = HashMap::new();
    for entry in &library {
      let Some(position) = entry.progress.filter(|value| value.is_finite() && *value > 0.0) else {
        continue;
      };
      library_playback_by_hash
        .entry(entry.info_hash.clone())
        .or_default()
        .insert(
          entry.file_index,
          Playback {
            position,
            duration: entry.duration,
            updated_at: entry.last_played_at.clone().unwrap_or_default(),
          },
        );
    }
    let entries: Vec<(String, TorrentEntry)> = lock(&self.torrents)
      .iter()
      .map(|(hash, entry)| (hash.clone(), entry.clone()))
      .collect();
    let progress: HashMap<String, Playback> = {
      let progress = lock(&self.progress);
      if progress.is_empty() || entries.is_empty() {
        HashMap::new()
      } else {
        let hashes: HashSet<&str> = entries.iter().map(|(hash, _)| hash.as_str()).collect();
        progress
          .iter()
          .filter(|(key, _)| {
            key.split(':')
              .next()
              .map(|hash| hashes.contains(hash))
              .unwrap_or(false)
          })
          .map(|(key, value)| (key.clone(), value.clone()))
          .collect()
      }
    };
    let mut torrents: Vec<Value> = entries
      .into_iter()
      .map(|(hash, entry)| {
        self.torrent_snapshot(
          &hash,
          &entry,
          &downloads,
          &progress,
          &library_playback_by_hash,
        )
      })
      .collect();
    torrents.sort_by(|left, right| {
      let left = left.get("addedAt").and_then(|value| value.as_str()).unwrap_or("");
      let right = right.get("addedAt").and_then(|value| value.as_str()).unwrap_or("");
      right.cmp(left)
    });
    json!({
      "app": {
        "version": self.app_version,
        "downloadsDir": self.download_dir.to_string_lossy(),
        "platform": std::env::consts::OS,
        "mediaBase": self.media_base,
      },
      "torrents": torrents,
      "library": library_json,
      "savedTitles": saved_titles,
    })
  }

  pub fn emit_snapshot(&self) {
    let Some(handle) = &self.app_handle else {
      return;
    };
    let snapshot = Arc::new(self.snapshot());
    {
      let mut last = lock(&self.last_snapshot);
      if last.as_deref() == Some(snapshot.as_ref()) {
        return;
      }
      *last = Some(snapshot.clone());
    }
    let _ = handle.emit("state:update", snapshot.as_ref());
  }

  pub fn has_active_work(&self) -> bool {
    let active_downloads = lock(&self.state)
      .downloads
      .iter()
      .any(|download| download.status == "downloading" || download.status == "queued");
    if active_downloads {
      return true;
    }
    let torrents = lock(&self.torrents);
    torrents.values().any(|entry| {
      let stats = entry.handle.stats();
      let live = stats
        .live
        .as_ref()
        .map(|live| live.download_speed.as_bytes() > 0 || live.upload_speed.as_bytes() > 0)
        .unwrap_or(false);
      live || entry.handle.with_metadata(|metadata| metadata.file_infos.len()).is_err()
    })
  }

  fn library_snapshot(&self, entry: &LibraryEntry) -> Value {
    let path = self.library_entry_path(entry);
    let exists = path
      .as_ref()
      .map(|path| self.file_exists_cache.get_or_check(path))
      .unwrap_or(false);
    let can_play = exists
      && entry.media_type == "video"
      && (ffmpeg::is_streamable_video(&entry.file_name) || entry.source.as_deref() == Some("local"));
    let local_poster = entry
      .poster_path
      .as_ref()
      .and_then(|poster| library::abs_for_relative(&self.download_dir, poster))
      .filter(|poster| self.file_exists_cache.get_or_check(poster))
      .map(|_| {
        format!(
          "{}/poster/{}",
          self.media_base,
          library::encode_component(&entry.id)
        )
      });
    let mut value = serde_json::to_value(entry).unwrap_or_else(|_| json!({}));
    if let Some(object) = value.as_object_mut() {
      object.insert(
        "progress".to_string(),
        json!(entry.progress.filter(|value| value.is_finite() && *value > 0.0)),
      );
      object.insert(
        "duration".to_string(),
        json!(entry.duration.filter(|value| value.is_finite() && *value > 0.0)),
      );
      object.insert("lastPlayedAt".to_string(), json!(entry.last_played_at));
      object.insert("exists".to_string(), json!(exists));
      object.insert("canPlay".to_string(), json!(can_play));
      object.insert(
        "url".to_string(),
        json!(if exists {
          Some(format!(
            "{}/local/{}",
            self.media_base,
            library::encode_component(&entry.id)
          ))
        } else {
          None
        }),
      );
      let poster_url = local_poster.or_else(|| entry.poster_url.clone());
      let thumb_url = if exists && entry.media_type == "video" && poster_url.is_none() {
        Some(format!(
          "{}/thumb/{}",
          self.media_base,
          library::encode_component(&entry.id)
        ))
      } else {
        None
      };
      object.insert("posterUrl".to_string(), json!(poster_url));
      object.insert("thumbUrl".to_string(), json!(thumb_url));
    }
    value
  }

  fn torrent_snapshot(
    &self,
    info_hash: &str,
    entry: &TorrentEntry,
    downloads: &[DownloadRecord],
    progress: &HashMap<String, Playback>,
    library_playback: &HashMap<String, HashMap<usize, Playback>>,
  ) -> Value {
    let stats = entry.handle.stats();
    let cached = cached_files_for(entry, &self.download_dir);
    let ready = cached.is_some();
    let total_files = cached.map(|files| files.len());
    let download_record = downloads
      .iter()
      .find(|download| download.info_hash == info_hash);
    let status = if stats.error.is_some() {
      "error"
    } else if !ready {
      "loading"
    } else if let Some(download) = download_record {
      download.status.as_str()
    } else {
      "ready"
    };
    let name = entry
      .handle
      .name()
      .unwrap_or_else(|| "Loading torrent…".to_string());
    let files = cached
      .map(|_| {
        self.files_for_entry(
          info_hash,
          entry,
          Some(MAX_SNAPSHOT_FILES),
          &stats,
          progress,
          library_playback.get(info_hash),
        )
      })
      .unwrap_or_default();
    let total_length = cached
      .map(|files| files.iter().map(|file| file.length).sum())
      .unwrap_or(stats.total_bytes);
    let peers = stats
      .live
      .as_ref()
      .map(|live| live.snapshot.peer_stats.live)
      .unwrap_or(0);
    let speed = stats
      .live
      .as_ref()
      .map(|live| live.download_speed.as_bytes())
      .unwrap_or(0);
    let upload_speed = stats
      .live
      .as_ref()
      .map(|live| live.upload_speed.as_bytes())
      .unwrap_or(0);
    let seeders = stats
      .live
      .as_ref()
      .map(|live| live.snapshot.peer_stats.live_seeders)
      .unwrap_or(0);
    let mut trackers: Vec<String> = entry
      .handle
      .shared
      .trackers
      .iter()
      .map(|tracker| tracker.to_string())
      .collect();
    trackers.sort();
    let output_folder = entry.handle.output_folder().to_string_lossy().to_string();
    let total_files = total_files.unwrap_or(0);
    let error = stats
      .error
      .clone()
      .or_else(|| download_record.and_then(|download| download.error.clone()));
    let download_snapshot = download_record.map(|record| {
      let file_indices = record.file_indices.clone();
      let meta = &record.files_meta;
      let mut total_bytes = 0u64;
      let mut downloaded_bytes = 0u64;
      if let Some(files) = cached {
        for &index in &file_indices {
          let Some(file) = files.get(index) else {
            continue;
          };
          total_bytes += file.length;
          let bytes = stats
            .file_progress
            .get(index)
            .copied()
            .unwrap_or(0)
            .min(file.length);
          downloaded_bytes += bytes;
        }
      } else {
        total_bytes = meta.iter().map(|item| item.length).sum();
      }
      let mut title = name.clone();
      if file_indices.len() == 1 {
        let index = file_indices[0];
        let file_name = cached
          .and_then(|files| files.get(index))
          .map(|file| file.name.clone())
          .or_else(|| {
            meta
              .iter()
              .find(|item| item.index == index)
              .map(|item| item.file_name.clone())
          });
        if let Some(file_name) = file_name {
          title = ffmpeg::display_title(&file_name);
        }
      }
      let speed = if ready && record.status == "downloading" {
        stats
          .live
          .as_ref()
          .map(|live| live.download_speed.as_bytes())
          .unwrap_or(0)
      } else {
        0
      };
      let remaining = total_bytes.saturating_sub(downloaded_bytes);
      let eta_ms = if speed > 0 {
        Some((remaining as f64 / speed as f64) * 1000.0)
      } else {
        None
      };
      let (queue_position, queue_length) = if record.status == "queued" {
        let mut queued: Vec<&DownloadRecord> = downloads
          .iter()
          .filter(|download| download.status == "queued")
          .collect();
        queued.sort_by(|left, right| left.queued_at.cmp(&right.queued_at));
        let position = queued
          .iter()
          .position(|download| download.info_hash == record.info_hash)
          .map(|index| index + 1);
        (position, Some(queued.len()))
      } else {
        (None, None)
      };
      json!({
        "status": record.status,
        "queuePosition": queue_position,
        "queueLength": queue_length,
        "title": title,
        "fileIndices": file_indices,
        "fileCount": file_indices.len(),
        "startedAt": record.started_at,
        "totalLength": total_bytes,
        "downloadedBytes": downloaded_bytes,
        "progress": if total_bytes > 0 {
          (downloaded_bytes as f64 / total_bytes as f64).clamp(0.0, 1.0)
        } else {
          0.0
        },
        "speed": speed,
        "etaMs": eta_ms,
        "peers": peers,
      })
    });
    json!({
      "id": info_hash,
      "infoHash": info_hash,
      "name": name,
      "entity": entry.entity,
      "status": status,
      "error": error,
      "ready": ready,
      "addedAt": entry.added_at,
      "totalLength": total_length,
      "peers": peers,
      "seeders": seeders,
      "speed": speed,
      "uploadSpeed": upload_speed,
      "downloadedBytes": stats.progress_bytes,
      "uploadedBytes": stats.uploaded_bytes,
      "trackers": trackers,
      "outputFolder": output_folder,
      "files": files,
      "filesTotal": total_files,
      "filesTruncated": total_files > files.len(),
      "download": download_snapshot,
      "peerRetryAt": null,
    })
  }

  fn library_playback_for(&self, info_hash: &str) -> HashMap<usize, Playback> {
    lock(&self.state)
      .library
      .iter()
      .filter(|entry| entry.info_hash == info_hash)
      .filter_map(|entry| {
        let position = entry.progress.filter(|value| value.is_finite() && *value > 0.0)?;
        Some((
          entry.file_index,
          Playback {
            position,
            duration: entry.duration,
            updated_at: entry.last_played_at.clone().unwrap_or_default(),
          },
        ))
      })
      .collect()
  }

  fn files_for_entry(
    &self,
    info_hash: &str,
    entry: &TorrentEntry,
    limit: Option<usize>,
    stats: &TorrentStats,
    progress: &HashMap<String, Playback>,
    library_playback: Option<&HashMap<usize, Playback>>,
  ) -> Vec<Value> {
    let Some(file_infos) = cached_files_for(entry, &self.download_dir) else {
      return Vec::new();
    };
    let count = limit.map(|value| value.min(file_infos.len())).unwrap_or(file_infos.len());
    let mut files = Vec::with_capacity(count);
    for (index, file) in file_infos.iter().take(count).enumerate() {
      let bytes = stats.file_progress.get(index).copied().unwrap_or(0);
      let progress_value = if file.length > 0 {
        (bytes as f64 / file.length as f64).clamp(0.0, 1.0)
      } else {
        0.0
      };
      let done = file.length > 0 && bytes >= file.length;
      let playback = progress
        .get(&format!("{info_hash}:{index}"))
        .or_else(|| library_playback.and_then(|map| map.get(&index)))
        .map(|value| {
          json!({
            "position": value.position,
            "duration": value.duration,
            "updatedAt": value.updated_at,
          })
        });
      files.push(json!({
        "index": index,
        "name": file.name,
        "path": file.path,
        "length": file.length,
        "type": file.mime,
        "isVideo": file.is_video,
        "isAudio": file.is_audio,
        "canStream": file.can_stream,
        "progress": progress_value,
        "done": done,
        "playback": playback,
      }));
    }
    files
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use axum::extract::State as AxumState;
  use axum::http::{header, StatusCode, Uri};
  use axum::response::IntoResponse;
  use axum::routing::any;
  use axum::{Json, Router};

  static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

  async fn mock_cinemeta(AxumState(base): AxumState<String>, uri: Uri) -> impl IntoResponse {
    let path = uri.path();
    if path == "/poster.jpg" {
      return (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "image/jpeg")],
        vec![0xffu8, 0xd8, 0xff, 0xd9],
      )
        .into_response();
    }
    if path == "/" {
      return (
        StatusCode::OK,
        Json(json!({
          "data": {
            "Page": {
              "media": [{
                "id": 16498,
                "title": { "romaji": "Shingeki no Kyojin", "english": "Attack on Titan" },
                "synonyms": ["AoT"],
                "startDate": { "year": 2013 },
                "coverImage": { "large": format!("{base}/poster.jpg") },
                "averageScore": 85,
                "episodes": 25,
                "format": "TV"
              }]
            }
          }
        })),
      )
        .into_response();
    }
    let metas = if path.starts_with("/catalog/movie/top/search=")
      && (path.contains("From") || path.contains("Beijing"))
    {
      json!([{
        "id": "tt0113243",
        "type": "movie",
        "name": "From Beijing with Love",
        "releaseInfo": "1994",
        "poster": format!("{base}/poster.jpg"),
        "imdbRating": "7.1"
      }, {
        "id": "tt9999999",
        "type": "movie",
        "name": "From Beijing with Love: Alternate",
        "releaseInfo": "1994",
        "poster": format!("{base}/poster.jpg"),
        "imdbRating": "6.5"
      }])
    } else if path.starts_with("/catalog/series/top/search=") && path.contains("Mentalist") {
      json!([{
        "id": "tt1196946",
        "type": "series",
        "name": "The Mentalist",
        "releaseInfo": "2008–2015",
        "poster": format!("{base}/poster.jpg"),
        "imdbRating": "8.1"
      }])
    } else if path.starts_with("/catalog/series/top/search=")
      && (path.contains("Attack") || path.contains("Titan"))
    {
      json!([{
        "id": "tt2560140",
        "type": "series",
        "name": "Attack on Titan",
        "releaseInfo": "2013–2023",
        "poster": format!("{base}/poster.jpg"),
        "imdbRating": "9.1"
      }])
    } else {
      json!([])
    };
    (StatusCode::OK, Json(json!({ "metas": metas }))).into_response()
  }

  #[tokio::test]
  async fn matches_local_library_metadata_and_siblings() {
    let _env_guard = ENV_LOCK.lock().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let base = format!("http://{address}");
    let app = Router::new()
      .fallback(any(mock_cinemeta))
      .with_state(base.clone());
    let server = tokio::spawn(async move {
      let _ = axum::serve(listener, app).await;
    });

    let previous = std::env::var("STREAMI_CINEMETA_BASE").ok();
    let previous_anilist = std::env::var("STREAMI_ANILIST_API").ok();
    std::env::set_var("STREAMI_CINEMETA_BASE", &base);
    std::env::set_var("STREAMI_ANILIST_API", &base);

    let root = std::env::temp_dir().join(format!("streami-match-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let ffmpeg_path = ffmpeg::resolve_ffmpeg_path(None);
    let state = Arc::new(AppState::new(
      None,
      data_dir.clone(),
      download_dir.clone(),
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      ffmpeg_path.clone(),
    ));

    let movie_path = download_dir
      .join("From.Beijing.With.Love.1994.CHINESE.1080p.BluRay.x264.AAC5.1-[YTS.MX].mp4");
    std::fs::write(&movie_path, b"video").unwrap();
    let movie = state
      .add_local_video(&movie_path.to_string_lossy())
      .unwrap();
    let movie_id = movie.get("id").and_then(Value::as_str).unwrap().to_string();
    let matched = state.match_library_metadata(&movie_id).await.unwrap();
    assert_eq!(
      matched.get("entityTitle").and_then(Value::as_str),
      Some("From Beijing with Love")
    );
    assert_eq!(
      matched.get("entityType").and_then(Value::as_str),
      Some("movie")
    );
    assert_eq!(matched.get("matchedCount").and_then(Value::as_u64), Some(1));
    let movie_entry = state.library_entry(&movie_id).unwrap();
    assert_eq!(movie_entry.title, "From Beijing with Love");
    assert_eq!(movie_entry.entity_id.as_deref(), Some("tt0113243"));

    let episode_one = download_dir.join("The.Mentalist.S01E07.1080p.BluRay.x265-KONTRAST.mkv");
    let episode_two = download_dir.join("The.Mentalist.S01E08.1080p.BluRay.x265-KONTRAST.mkv");
    std::fs::write(&episode_one, b"video").unwrap();
    std::fs::write(&episode_two, b"video").unwrap();
    let first = state
      .add_local_video(&episode_one.to_string_lossy())
      .unwrap();
    let second = state
      .add_local_video(&episode_two.to_string_lossy())
      .unwrap();
    let first_id = first.get("id").and_then(Value::as_str).unwrap().to_string();
    let second_id = second.get("id").and_then(Value::as_str).unwrap().to_string();
    let matched = state.match_library_metadata(&first_id).await.unwrap();
    assert_eq!(
      matched.get("entityTitle").and_then(Value::as_str),
      Some("The Mentalist")
    );
    assert_eq!(
      matched.get("entityType").and_then(Value::as_str),
      Some("series")
    );
    assert_eq!(matched.get("matchedCount").and_then(Value::as_u64), Some(2));
    let first_entry = state.library_entry(&first_id).unwrap();
    let second_entry = state.library_entry(&second_id).unwrap();
    assert_eq!(first_entry.entity_id.as_deref(), Some("tt1196946"));
    assert_eq!(second_entry.entity_id.as_deref(), Some("tt1196946"));
    assert_eq!(first_entry.title, "The Mentalist S01E07");
    assert_eq!(second_entry.title, "The Mentalist S01E08");
    assert_eq!(first_entry.season, Some(1));
    assert_eq!(first_entry.episode, Some(7));
    assert_eq!(second_entry.season, Some(1));
    assert_eq!(second_entry.episode, Some(8));

    let anime_path = download_dir.join("[Trix] Shingeki no Kyojin S01E05 (1080p).mkv");
    std::fs::write(&anime_path, b"video").unwrap();
    let anime = state
      .add_local_video(&anime_path.to_string_lossy())
      .unwrap();
    let anime_id = anime.get("id").and_then(Value::as_str).unwrap().to_string();
    let matched = state.match_library_metadata(&anime_id).await.unwrap();
    assert_eq!(
      matched.get("entityTitle").and_then(Value::as_str),
      Some("Attack on Titan")
    );
    assert_eq!(
      matched.get("entityType").and_then(Value::as_str),
      Some("series")
    );
    let anime_entry = state.library_entry(&anime_id).unwrap();
    assert_eq!(anime_entry.entity_id.as_deref(), Some("tt2560140"));
    assert_eq!(anime_entry.title, "Attack on Titan S01E05");
    assert_eq!(anime_entry.season, Some(1));
    assert_eq!(anime_entry.episode, Some(5));

    assert!(state.auto_match_local_enabled());
    let updated = state.update_settings(&json!({ "autoMatchLocal": false }));
    assert_eq!(
      updated.get("autoMatchLocal").and_then(Value::as_bool),
      Some(false)
    );
    assert!(!state.auto_match_local_enabled());
    state.update_settings(&json!({ "autoMatchLocal": true }));
    assert!(state.auto_match_local_enabled());

    let episode_three = download_dir.join("The.Mentalist.S01E09.1080p.BluRay.x265-KONTRAST.mkv");
    let movie_two = download_dir.join("From.Beijing.With.Love.1994.1080p.BluRay.x264.mp4");
    std::fs::write(&episode_three, b"video").unwrap();
    std::fs::write(&movie_two, b"video").unwrap();
    let third = state
      .add_local_video(&episode_three.to_string_lossy())
      .unwrap();
    let movie_two_added = state
      .add_local_video(&movie_two.to_string_lossy())
      .unwrap();
    let third_id = third.get("id").and_then(Value::as_str).unwrap().to_string();
    let movie_two_id = movie_two_added
      .get("id")
      .and_then(Value::as_str)
      .unwrap()
      .to_string();
    let bulk = state.match_unmatched_library_metadata().await.unwrap();
    assert_eq!(bulk.get("total").and_then(Value::as_u64), Some(2));
    assert_eq!(bulk.get("matched").and_then(Value::as_u64), Some(2));
    assert_eq!(bulk.get("failed").and_then(Value::as_u64), Some(0));
    assert_eq!(
      state.library_entry(&third_id).unwrap().entity_id.as_deref(),
      Some("tt1196946")
    );
    assert_eq!(
      state
        .library_entry(&movie_two_id)
        .unwrap()
        .entity_id
        .as_deref(),
      Some("tt0113243")
    );

    let candidates = state.library_metadata_candidates(&movie_id).await.unwrap();
    let list = candidates
      .get("candidates")
      .and_then(Value::as_array)
      .unwrap();
    assert!(list.len() >= 2);
    assert_eq!(
      list[0].get("name").and_then(Value::as_str),
      Some("From Beijing with Love")
    );
    assert_eq!(
      list[0].get("current").and_then(Value::as_bool),
      Some(true)
    );
    let alternate = list
      .iter()
      .find(|candidate| candidate.get("id").and_then(Value::as_str) == Some("tt9999999"))
      .cloned()
      .unwrap();
    let applied = state
      .apply_library_metadata(&movie_id, &alternate)
      .await
      .unwrap();
    assert_eq!(
      applied.get("entityTitle").and_then(Value::as_str),
      Some("From Beijing with Love: Alternate")
    );
    assert_eq!(
      state.library_entry(&movie_id).unwrap().entity_id.as_deref(),
      Some("tt9999999")
    );
    assert!(state
      .apply_library_metadata(
        &movie_id,
        &json!({ "id": "bad", "type": "movie", "name": "Bad" })
      )
      .await
      .is_err());
    let cleared = state.clear_library_metadata(&movie_id).unwrap();
    assert_eq!(cleared.get("clearedCount").and_then(Value::as_u64), Some(2));
    let cleared_entry = state.library_entry(&movie_id).unwrap();
    assert_eq!(cleared_entry.entity_id, None);
    assert_eq!(cleared_entry.entity_title, None);
    assert!(cleared_entry.title.contains("From Beijing With Love"));
    assert_eq!(state.library_entry(&movie_two_id).unwrap().entity_id, None);

    let anime_candidates = state.library_metadata_candidates(&anime_id).await.unwrap();
    let anime_list = anime_candidates
      .get("candidates")
      .and_then(Value::as_array)
      .unwrap();
    assert!(anime_list
      .iter()
      .any(|candidate| candidate.get("id").and_then(Value::as_str) == Some("anilist:16498")));
    assert!(anime_list
      .iter()
      .any(|candidate| candidate.get("id").and_then(Value::as_str) == Some("tt2560140")));

    let cleared_series = state.clear_library_metadata(&first_id).unwrap();
    assert_eq!(
      cleared_series.get("clearedCount").and_then(Value::as_u64),
      Some(3)
    );
    assert_eq!(state.library_entry(&first_id).unwrap().entity_id, None);
    assert_eq!(state.library_entry(&second_id).unwrap().entity_id, None);
    assert_eq!(state.library_entry(&third_id).unwrap().entity_id, None);

    if let Some(ffmpeg_path) = ffmpeg_path {
      let tagged_path = download_dir.join("video1.mp4");
      let status = std::process::Command::new(&ffmpeg_path)
        .args([
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=64x64:d=1",
          "-c:v",
          "libx264",
          "-metadata",
          "title=The Mentalist",
          "-metadata",
          "show=The Mentalist",
          "-metadata",
          "season_number=1",
          "-metadata",
          "episode_sort=7",
          "-metadata",
          "date=2008-09-23",
        ])
        .arg(&tagged_path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
      if status.map(|status| status.success()).unwrap_or(false) {
        let added = state
          .add_local_video(&tagged_path.to_string_lossy())
          .unwrap();
        let tagged_id = added.get("id").and_then(Value::as_str).unwrap().to_string();
        let matched = state.match_library_metadata(&tagged_id).await.unwrap();
        assert_eq!(
          matched.get("entityTitle").and_then(Value::as_str),
          Some("The Mentalist")
        );
        assert_eq!(
          matched.get("entityType").and_then(Value::as_str),
          Some("series")
        );
        let tagged_entry = state.library_entry(&tagged_id).unwrap();
        assert_eq!(tagged_entry.title, "The Mentalist S01E07");
        assert_eq!(tagged_entry.season, Some(1));
        assert_eq!(tagged_entry.episode, Some(7));
        let snapshot = state.snapshot();
        let tagged_snapshot = snapshot
          .get("library")
          .and_then(Value::as_array)
          .unwrap()
          .iter()
          .find(|entry| entry.get("id").and_then(Value::as_str) == Some(tagged_id.as_str()))
          .unwrap();
        assert!(tagged_snapshot
          .get("thumbUrl")
          .and_then(Value::as_str)
          .is_some());

        let media_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let media_address = media_listener.local_addr().unwrap();
        let media_state = state.clone();
        let media_server = tokio::spawn(async move {
          let _ = axum::serve(media_listener, crate::media::router(media_state)).await;
        });
        let thumb_url = format!(
          "http://{media_address}/{}/thumb/{}",
          state.token,
          library::encode_component(&tagged_id)
        );
        let response = reqwest::get(&thumb_url).await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
          response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
          Some("image/jpeg")
        );
        let bytes = response.bytes().await.unwrap();
        assert!(bytes.len() > 100);
        assert_eq!(&bytes[..2], &[0xff, 0xd8]);
        let thumbnails = std::fs::read_dir(download_dir.join(".streami").join("thumbnails"))
          .unwrap()
          .count();
        assert_eq!(thumbnails, 1);
        media_server.abort();

        let cache_path = data_dir.join("probe-cache.json");
        assert!(cache_path.is_file());
        let cached: HashMap<String, Probe> =
          serde_json::from_str(&std::fs::read_to_string(&cache_path).unwrap()).unwrap();
        let tagged_prefix = format!("local:{tagged_id}:");
        assert!(cached.keys().any(|key| key.starts_with(&tagged_prefix)));
        let reloaded = AppState::new(
          None,
          data_dir.clone(),
          download_dir.clone(),
          "token".to_string(),
          "http://127.0.0.1:1".to_string(),
          Some(ffmpeg_path.clone()),
        );
        assert!(reloaded
          .probes
          .lock()
          .await
          .keys()
          .any(|key| key.starts_with(&tagged_prefix)));
        state.clear_cache("probe", None).await.unwrap();
        assert!(!cache_path.is_file());
        assert!(state.probes.lock().await.is_empty());
      }
    }

    let _ = std::fs::remove_dir_all(&root);
    if let Some(previous) = previous {
      std::env::set_var("STREAMI_CINEMETA_BASE", previous);
    } else {
      std::env::remove_var("STREAMI_CINEMETA_BASE");
    }
    if let Some(previous) = previous_anilist {
      std::env::set_var("STREAMI_ANILIST_API", previous);
    } else {
      std::env::remove_var("STREAMI_ANILIST_API");
    }
    server.abort();
  }
  async fn mock_subtitle_services(
    AxumState((_base, requests)): AxumState<(String, Arc<Mutex<Vec<String>>>)>,
    uri: Uri,
  ) -> impl IntoResponse {
    let path = uri.path().to_string();
    requests.lock().unwrap().push(path.clone());
    if path.starts_with("/catalog/series/top/search=") && path.contains("Mentalist") {
      return (
        StatusCode::OK,
        Json(json!({
          "metas": [{
            "id": "tt1196946",
            "type": "series",
            "name": "The Mentalist",
            "releaseInfo": "2008–2015"
          }]
        })),
      )
        .into_response();
    }
    if path == "/subtitles/series/tt1196946:1:7.json" {
      return (
        StatusCode::OK,
        Json(json!({
          "subtitles": [{
            "url": "https://opensubtitles-v3.strem.io/subtitle/1.srt",
            "lang": "en",
            "subtitleFileName": "The.Mentalist.S01E07.srt",
            "movieReleaseName": "The.Mentalist.S01E07.1080p.BluRay.x265-KONTRAST",
            "releaseGroup": "KONTRAST",
            "SubEncoding": "UTF-8"
          }]
        })),
      )
        .into_response();
    }
    (StatusCode::OK, Json(json!({ "metas": [], "subtitles": [] }))).into_response()
  }

  #[tokio::test]
  async fn online_subtitle_query_overrides_imdb_id_and_keeps_episode() {
    let _env_guard = ENV_LOCK.lock().await;
    let requests = Arc::new(Mutex::new(Vec::<String>::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let base = format!("http://{address}");
    let app = Router::new()
      .fallback(any(mock_subtitle_services))
      .with_state((base.clone(), requests.clone()));
    let server = tokio::spawn(async move {
      let _ = axum::serve(listener, app).await;
    });

    let previous_cinemeta = std::env::var("STREAMI_CINEMETA_BASE").ok();
    let previous_opensubtitles = std::env::var("STREAMI_OPENSUBTITLES_BASE").ok();
    std::env::set_var("STREAMI_CINEMETA_BASE", &base);
    std::env::set_var("STREAMI_OPENSUBTITLES_BASE", &base);

    let root = std::env::temp_dir().join(format!("streami-subtitle-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let state = Arc::new(AppState::new(
      None,
      data_dir.clone(),
      download_dir.clone(),
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    ));
    let target = json!({ "kind": "library", "id": "test" });
    let result = state
      .search_online_subtitles(
        &target,
        &crate::subtitles::OnlineSubtitleOptions {
          hint: Some("The.Mentalist.S01E07.1080p.BluRay.x265-KONTRAST.mkv".to_string()),
          query: Some("The Mentalist".to_string()),
          preferred_language: Some("en".to_string()),
          imdb_id: Some("tt0000001".to_string()),
          imdb_type: Some("series".to_string()),
        },
      )
      .await
      .unwrap();
    assert_eq!(
      result.get("resolvedTitle").and_then(Value::as_str),
      Some("The Mentalist")
    );
    let tracks = result.get("tracks").and_then(Value::as_array).unwrap();
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].get("language").and_then(Value::as_str), Some("en"));
    assert_eq!(
      tracks[0].get("fileName").and_then(Value::as_str),
      Some("The.Mentalist.S01E07.srt")
    );
    assert_eq!(
      tracks[0].get("releaseGroup").and_then(Value::as_str),
      Some("KONTRAST")
    );
    assert!(tracks[0].get("score").and_then(Value::as_i64).unwrap_or(0) > 0);
    let paths = requests.lock().unwrap().clone();
    assert!(paths
      .iter()
      .any(|path| path.starts_with("/catalog/series/top/search=") && path.contains("Mentalist")));
    assert!(paths.iter().any(|path| path == "/subtitles/series/tt1196946:1:7.json"));
    assert!(!paths.iter().any(|path| path.contains("tt0000001")));

    let _ = std::fs::remove_dir_all(&root);
    if let Some(previous) = previous_cinemeta {
      std::env::set_var("STREAMI_CINEMETA_BASE", previous);
    } else {
      std::env::remove_var("STREAMI_CINEMETA_BASE");
    }
    if let Some(previous) = previous_opensubtitles {
      std::env::set_var("STREAMI_OPENSUBTITLES_BASE", previous);
    } else {
      std::env::remove_var("STREAMI_OPENSUBTITLES_BASE");
    }
    server.abort();
  }

  #[test]
  fn imports_local_folder_and_skips_existing_videos() {
    let root = std::env::temp_dir().join(format!("streami-folder-import-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    let import_dir = root.join("import");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    std::fs::create_dir_all(import_dir.join("Season 1")).unwrap();
    std::fs::create_dir_all(import_dir.join(".hidden")).unwrap();
    std::fs::write(import_dir.join("movie.mp4"), b"video").unwrap();
    std::fs::write(import_dir.join("Season 1").join("episode1.mkv"), b"video").unwrap();
    std::fs::write(import_dir.join("Season 1").join("episode2.mkv"), b"video").unwrap();
    std::fs::write(import_dir.join("notes.txt"), b"text").unwrap();
    std::fs::write(import_dir.join(".hidden").join("secret.mp4"), b"video").unwrap();
    let state = Arc::new(AppState::new(
      None,
      data_dir,
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    ));
    let result = state.add_local_folder(&import_dir.to_string_lossy()).unwrap();
    assert_eq!(result.get("total").and_then(Value::as_u64), Some(3));
    assert_eq!(result.get("addedCount").and_then(Value::as_u64), Some(3));
    assert_eq!(result.get("skippedCount").and_then(Value::as_u64), Some(0));
    assert_eq!(
      state.snapshot().get("library").and_then(Value::as_array).map(Vec::len),
      Some(3)
    );
    let first_id = result
      .get("added")
      .and_then(Value::as_array)
      .and_then(|items| items.first())
      .and_then(|item| item.get("id"))
      .and_then(Value::as_str)
      .unwrap()
      .to_string();
    {
      let mut persisted = lock(&state.state);
      let entry = persisted.library.iter_mut().find(|entry| entry.id == first_id).unwrap();
      entry.title = "Matched Title".to_string();
      entry.entity_id = Some("tt1234567".to_string());
    }
    let again = state.add_local_folder(&import_dir.to_string_lossy()).unwrap();
    assert_eq!(again.get("addedCount").and_then(Value::as_u64), Some(0));
    assert_eq!(again.get("skippedCount").and_then(Value::as_u64), Some(3));
    let entry = state.library_entry(&first_id).unwrap();
    assert_eq!(entry.title, "Matched Title");
    assert_eq!(entry.entity_id.as_deref(), Some("tt1234567"));
    let _ = std::fs::remove_dir_all(&root);
  }

  #[tokio::test]
  async fn transcodes_local_video_and_writes_cache() {
    let Some(ffmpeg_path) = ffmpeg::resolve_ffmpeg_path(None) else {
      return;
    };
    let root = std::env::temp_dir().join(format!("streami-transcode-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let video_path = download_dir.join("sample.mkv");
    let status = std::process::Command::new(&ffmpeg_path)
      .args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=64x64:d=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
        "-shortest",
      ])
      .arg(&video_path)
      .stdout(std::process::Stdio::null())
      .stderr(std::process::Stdio::null())
      .status();
    if !status.map(|status| status.success()).unwrap_or(false) {
      let _ = std::fs::remove_dir_all(&root);
      return;
    }
    let state = Arc::new(AppState::new(
      None,
      data_dir.clone(),
      download_dir.clone(),
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      Some(ffmpeg_path),
    ));
    let added = state
      .add_local_video(&video_path.to_string_lossy())
      .unwrap();
    let id = added.get("id").and_then(Value::as_str).unwrap().to_string();
    let info = state.get_library_media_info(&id, None).await.unwrap();
    assert_eq!(info.get("videoCodec").and_then(Value::as_str), Some("mpeg4"));
    assert_eq!(info.get("audioCodec").and_then(Value::as_str), Some("aac"));
    assert_eq!(info.get("videoWidth").and_then(Value::as_u64), Some(64));
    assert_eq!(info.get("videoHeight").and_then(Value::as_u64), Some(64));
    assert_eq!(info.get("videoTranscode").and_then(Value::as_bool), Some(true));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let media_state = state.clone();
    let server = tokio::spawn(async move {
      let _ = axum::serve(listener, crate::media::router(media_state)).await;
    });
    let url = format!(
      "http://{address}/{}/local/{}",
      state.token,
      library::encode_component(&id)
    );
    let response = reqwest::get(&url).await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
      response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok()),
      Some("video/mp4")
    );
    let bytes = response.bytes().await.unwrap();
    assert!(bytes.len() > 100);
    let cache_files = std::fs::read_dir(data_dir.join("transcodes"))
      .unwrap()
      .count();
    assert_eq!(cache_files, 1);
    server.abort();
    let _ = std::fs::remove_dir_all(&root);
  }

  #[test]
  fn merges_embedded_tags_into_parsed_media() {
    let parsed = library::parse_media_name("video1.mp4");
    let probe = Probe {
      video_codec: None,
      audio_codec: None,
      video_width: None,
      video_height: None,
      video_bitrate: None,
      audio_bitrate: None,
      needs_audio_transcode: false,
      duration: None,
      audios: Vec::new(),
      subtitles: Vec::new(),
      media_title: Some("The Mentalist".to_string()),
      show: Some("The Mentalist".to_string()),
      season: Some(1),
      episode: Some(7),
      year: Some(2008),
      probed_at: None,
    };
    let merged = parsed_media_with_probe(parsed, &probe);
    assert_eq!(merged.title, "The Mentalist");
    assert_eq!(merged.season, Some(1));
    assert_eq!(merged.episode, Some(7));
    assert_eq!(merged.year, Some(2008));

    let parsed = library::parse_media_name("video2.mp4");
    let probe = Probe {
      video_codec: None,
      audio_codec: None,
      video_width: None,
      video_height: None,
      video_bitrate: None,
      audio_bitrate: None,
      needs_audio_transcode: false,
      duration: None,
      audios: Vec::new(),
      subtitles: Vec::new(),
      media_title: Some("The Mentalist S01E07".to_string()),
      show: None,
      season: None,
      episode: None,
      year: None,
      probed_at: None,
    };
    let merged = parsed_media_with_probe(parsed, &probe);
    assert_eq!(merged.title, "The Mentalist");
    assert_eq!(merged.season, Some(1));
    assert_eq!(merged.episode, Some(7));

    let parsed = library::parse_media_name("From.Beijing.With.Love.1994.1080p.mp4");
    let probe = Probe {
      video_codec: None,
      audio_codec: None,
      video_width: None,
      video_height: None,
      video_bitrate: None,
      audio_bitrate: None,
      needs_audio_transcode: false,
      duration: None,
      audios: Vec::new(),
      subtitles: Vec::new(),
      media_title: Some("From Beijing with Love".to_string()),
      show: None,
      season: None,
      episode: None,
      year: Some(1994),
      probed_at: None,
    };
    let merged = parsed_media_with_probe(parsed, &probe);
    assert_eq!(merged.title, "From Beijing with Love");
    assert_eq!(merged.year, Some(1994));
  }

  #[test]
  fn updates_download_limit_setting() {
    let root = std::env::temp_dir().join(format!("streami-download-limit-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let state = AppState::new(
      None,
      data_dir.clone(),
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    );
    assert_eq!(
      state.settings_json().get("downloadLimitKbps").and_then(Value::as_u64),
      Some(0)
    );
    let updated = state.update_settings(&json!({ "downloadLimitKbps": 1024 }));
    assert_eq!(
      updated.get("downloadLimitKbps").and_then(Value::as_u64),
      Some(1024)
    );
    assert_eq!(AppSettings::load(&data_dir).download_limit_kbps, 1024);
    let updated = state.update_settings(&json!({ "downloadLimitKbps": 99999999 }));
    assert_eq!(
      updated.get("downloadLimitKbps").and_then(Value::as_u64),
      Some(1_000_000)
    );
    let updated = state.update_settings(&json!({ "downloadLimitKbps": 0 }));
    assert_eq!(
      updated.get("downloadLimitKbps").and_then(Value::as_u64),
      Some(0)
    );
    assert_eq!(download_limit_bps(0), None);
    assert_eq!(
      download_limit_bps(1).map(|value| value.get()),
      Some(64 * 1024)
    );
    assert_eq!(
      download_limit_bps(1024).map(|value| value.get()),
      Some(1024 * 1024)
    );
    let _ = std::fs::remove_dir_all(&root);
  }

  #[tokio::test]
  async fn pauses_and_resumes_all_downloads() {
    let root = std::env::temp_dir().join(format!("streami-pause-all-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let state = Arc::new(AppState::new(
      None,
      data_dir,
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    ));
    let record = |hash: &str, status: &str| DownloadRecord {
      info_hash: hash.to_string(),
      name: hash.to_string(),
      status: status.to_string(),
      started_at: "2026-01-01T00:00:00Z".to_string(),
      queued_at: "2026-01-01T00:00:00Z".to_string(),
      file_indices: vec![0],
      files_meta: Vec::new(),
      entity: None,
      error: None,
    };
    {
      let mut persisted = lock(&state.state);
      persisted.downloads = vec![
        record("a", "downloading"),
        record("b", "queued"),
        record("c", "paused"),
        record("d", "error"),
      ];
    }
    let paused = state.pause_all_downloads().await.unwrap();
    assert_eq!(paused.get("paused").and_then(Value::as_u64), Some(2));
    {
      let persisted = lock(&state.state);
      let statuses: Vec<&str> = persisted.downloads.iter().map(|download| download.status.as_str()).collect();
      assert_eq!(statuses, vec!["paused", "paused", "paused", "error"]);
    }
    let resumed = state.resume_all_downloads().await.unwrap();
    assert_eq!(resumed.get("resumed").and_then(Value::as_u64), Some(3));
    {
      let persisted = lock(&state.state);
      let statuses: Vec<&str> = persisted.downloads.iter().map(|download| download.status.as_str()).collect();
      assert_eq!(statuses, vec!["queued", "queued", "queued", "error"]);
    }
    let _ = std::fs::remove_dir_all(&root);
  }

  #[test]
  fn throttles_periodic_progress_saves_but_flushes_immediate_updates() {
    let root = std::env::temp_dir().join(format!("streami-progress-save-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let state = AppState::new(
      None,
      data_dir.clone(),
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    );
    let target = json!({ "kind": "torrent", "infoHash": "abc", "fileIndex": 0 });
    let saved = || -> Value {
      serde_json::from_str(&std::fs::read_to_string(data_dir.join("state.json")).unwrap()).unwrap()
    };
    state.set_playback_progress(&target, 10.0, Some(100.0), false);
    assert_eq!(
      saved().pointer("/streamProgress/abc:0/position").and_then(Value::as_f64),
      Some(10.0)
    );
    state.set_playback_progress(&target, 20.0, Some(100.0), false);
    assert_eq!(
      saved().pointer("/streamProgress/abc:0/position").and_then(Value::as_f64),
      Some(10.0)
    );
    assert_eq!(
      lock(&state.progress).get("abc:0").map(|playback| playback.position),
      Some(20.0)
    );
    state.set_playback_progress(&target, 30.0, Some(100.0), true);
    assert_eq!(
      saved().pointer("/streamProgress/abc:0/position").and_then(Value::as_f64),
      Some(30.0)
    );
    state.set_playback_progress(&target, 0.0, Some(100.0), false);
    assert!(saved().pointer("/streamProgress/abc:0").is_none());
    let _ = std::fs::remove_dir_all(&root);
  }

  #[tokio::test]
  async fn deleting_library_item_prunes_related_caches() {
    let root = std::env::temp_dir().join(format!("streami-delete-cache-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let state = Arc::new(AppState::new(
      None,
      data_dir,
      download_dir.clone(),
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    ));
    let video_path = download_dir.join("Cleanup.Test.2024.mp4");
    std::fs::write(&video_path, b"video").unwrap();
    let added = state.add_local_video(&video_path.to_string_lossy()).unwrap();
    let id = added.get("id").and_then(Value::as_str).unwrap().to_string();
    let library_key = format!("library:{id}");
    let probe_key = format!("local:{id}:1:0");
    lock(&state.online_subtitles).insert(library_key.clone(), Vec::new());
    state.probes.lock().await.insert(
      probe_key.clone(),
      Probe {
        video_codec: None,
        audio_codec: None,
        video_width: None,
        video_height: None,
        video_bitrate: None,
        audio_bitrate: None,
        needs_audio_transcode: false,
        duration: None,
        audios: Vec::new(),
        subtitles: Vec::new(),
        media_title: None,
        show: None,
        season: None,
        episode: None,
        year: None,
        probed_at: None,
      },
    );
    let result = state.delete_library_item(&id).await.unwrap();
    assert_eq!(result.get("deletedFile").and_then(Value::as_bool), Some(false));
    assert!(!lock(&state.online_subtitles).contains_key(&library_key));
    assert!(!state.probes.lock().await.contains_key(&probe_key));
    assert!(video_path.is_file());
    let _ = std::fs::remove_dir_all(&root);
  }

  #[test]
  fn reports_active_work_for_queued_and_paused_downloads() {
    let root = std::env::temp_dir().join(format!("streami-active-work-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let state = AppState::new(
      None,
      data_dir,
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    );
    assert!(!state.has_active_work());
    let record = |status: &str| DownloadRecord {
      info_hash: "hash".to_string(),
      name: "hash".to_string(),
      status: status.to_string(),
      started_at: "2026-01-01T00:00:00Z".to_string(),
      queued_at: "2026-01-01T00:00:00Z".to_string(),
      file_indices: vec![0],
      files_meta: Vec::new(),
      entity: None,
      error: None,
    };
    lock(&state.state).downloads = vec![record("paused")];
    assert!(!state.has_active_work());
    lock(&state.state).downloads = vec![record("queued")];
    assert!(state.has_active_work());
    lock(&state.state).downloads = vec![record("downloading")];
    assert!(state.has_active_work());
    let _ = std::fs::remove_dir_all(&root);
  }

  #[tokio::test]
  async fn removing_inactive_torrent_record_prunes_caches() {
    let root = std::env::temp_dir().join(format!("streami-remove-inactive-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let state = Arc::new(AppState::new(
      None,
      data_dir,
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    ));
    lock(&state.state).downloads.push(DownloadRecord {
      info_hash: "hash".to_string(),
      name: "hash".to_string(),
      status: "paused".to_string(),
      started_at: "2026-01-01T00:00:00Z".to_string(),
      queued_at: "2026-01-01T00:00:00Z".to_string(),
      file_indices: vec![0],
      files_meta: Vec::new(),
      entity: None,
      error: None,
    });
    lock(&state.progress).insert(
      "hash:0".to_string(),
      Playback {
        position: 12.0,
        duration: Some(100.0),
        updated_at: "2026-01-01T00:00:00Z".to_string(),
      },
    );
    lock(&state.online_subtitles).insert("torrent:hash:0".to_string(), Vec::new());
    state.probes.lock().await.insert(
      "torrent:hash:0".to_string(),
      Probe {
        video_codec: None,
        audio_codec: None,
        video_width: None,
        video_height: None,
        video_bitrate: None,
        audio_bitrate: None,
        needs_audio_transcode: false,
        duration: None,
        audios: Vec::new(),
        subtitles: Vec::new(),
        media_title: None,
        show: None,
        season: None,
        episode: None,
        year: None,
        probed_at: None,
      },
    );
    state.remove_torrent("hash").await.unwrap();
    assert!(lock(&state.state).downloads.is_empty());
    assert!(!lock(&state.progress).contains_key("hash:0"));
    assert!(!lock(&state.online_subtitles).contains_key("torrent:hash:0"));
    assert!(!state.probes.lock().await.contains_key("torrent:hash:0"));
    let _ = std::fs::remove_dir_all(&root);
  }

  #[test]
  fn existence_cache_expires_and_invalidates() {
    let root = std::env::temp_dir().join(format!("streami-exists-cache-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let file = root.join("video.mp4");
    std::fs::write(&file, b"video").unwrap();
    let cache = ExistenceCache::new(Duration::from_millis(40));
    assert!(cache.get_or_check(&file));
    std::fs::remove_file(&file).unwrap();
    assert!(cache.get_or_check(&file));
    std::thread::sleep(Duration::from_millis(60));
    assert!(!cache.get_or_check(&file));
    std::fs::write(&file, b"video").unwrap();
    assert!(!cache.get_or_check(&file));
    cache.invalidate(&file);
    assert!(cache.get_or_check(&file));
    let _ = std::fs::remove_dir_all(&root);
  }

  #[cfg(unix)]
  #[tokio::test]
  async fn probe_cache_writes_are_throttled_and_flushed() {
    use std::os::unix::fs::PermissionsExt;

    let root = std::env::temp_dir().join(format!("streami-probe-batch-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let fake_ffmpeg = root.join("fake-ffmpeg.sh");
    std::fs::write(
      &fake_ffmpeg,
      r#"#!/bin/sh
cat >&2 <<'EOF'
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'fake.mp4':
  Duration: 00:01:00.00, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720, 800 kb/s, 25 fps
  Stream #0:1[0x2](eng): Audio: aac (LC), 48000 Hz, stereo, fltp, 128 kb/s
EOF
exit 0
"#,
    )
    .unwrap();
    let mut permissions = std::fs::metadata(&fake_ffmpeg).unwrap().permissions();
    permissions.set_mode(0o755);
    std::fs::set_permissions(&fake_ffmpeg, permissions).unwrap();
    let state = AppState::new(
      None,
      data_dir.clone(),
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      Some(fake_ffmpeg),
    );
    let cache_path = data_dir.join("probe-cache.json");
    assert!(state
      .probe_media("input-1", "probe-key-1", Duration::from_secs(2))
      .await
      .is_some());
    let first = std::fs::read_to_string(&cache_path).unwrap();
    assert!(first.contains("probe-key-1"));
    assert!(state
      .probe_media("input-2", "probe-key-2", Duration::from_secs(2))
      .await
      .is_some());
    let throttled = std::fs::read_to_string(&cache_path).unwrap();
    assert!(!throttled.contains("probe-key-2"));
    state.flush_probe_cache().await;
    let flushed = std::fs::read_to_string(&cache_path).unwrap();
    assert!(flushed.contains("probe-key-1"));
    assert!(flushed.contains("probe-key-2"));
    let _ = std::fs::remove_dir_all(&root);
  }

  #[tokio::test]
  async fn prunes_stale_probe_cache_entries() {
    let root = std::env::temp_dir().join(format!("streami-probe-prune-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&download_dir).unwrap();
    let now = Utc::now().timestamp();
    let mut cache = HashMap::new();
    cache.insert(
      "stale".to_string(),
      Probe {
        probed_at: Some(now - PROBE_CACHE_TTL_SECONDS - 60),
        ..Default::default()
      },
    );
    cache.insert(
      "recent".to_string(),
      Probe {
        probed_at: Some(now - 60),
        ..Default::default()
      },
    );
    cache.insert("legacy".to_string(), Probe::default());
    std::fs::write(
      data_dir.join("probe-cache.json"),
      serde_json::to_string(&cache).unwrap(),
    )
    .unwrap();
    let state = AppState::new(
      None,
      data_dir.clone(),
      download_dir,
      "token".to_string(),
      "http://127.0.0.1:1".to_string(),
      None,
    );
    {
      let probes = state.probes.lock().await;
      assert!(!probes.contains_key("stale"));
      assert!(probes.contains_key("recent"));
      assert!(probes.get("legacy").unwrap().probed_at.unwrap() >= now);
    }
    state.flush_probe_cache().await;
    let saved: HashMap<String, Probe> = serde_json::from_str(
      &std::fs::read_to_string(data_dir.join("probe-cache.json")).unwrap(),
    )
    .unwrap();
    assert!(!saved.contains_key("stale"));
    assert!(saved.contains_key("recent"));
    assert!(saved["legacy"].probed_at.is_some());
    let _ = std::fs::remove_dir_all(&root);
  }

}
