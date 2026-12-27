use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{anyhow, bail};
use regex::Regex;
use chrono::{Duration as ChronoDuration, Utc};
use librqbit::api::TorrentIdOrHash;
use librqbit::{
  AddTorrent, AddTorrentOptions, AddTorrentResponse, DhtSessionConfig, ListenerMode, ListenerOptions,
  Magnet, ManagedTorrent, Session, SessionOptions,
};
use serde::Deserialize;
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
pub struct TorrentEntry {
  pub handle: Arc<ManagedTorrent>,
  pub added_at: String,
  pub entity: Option<Entity>,
}

pub struct AppState {
  pub session: OnceCell<Arc<Session>>,
  pub torrents: Mutex<HashMap<String, TorrentEntry>>,
  pub probes: AsyncMutex<HashMap<String, Probe>>,
  pub progress: Mutex<HashMap<String, Playback>>,
  pub state: Mutex<PersistedState>,
  pub settings: Mutex<AppSettings>,
  pub save_lock: Mutex<()>,
  pub online_subtitles: Mutex<HashMap<String, Vec<crate::subtitles::OnlineSubtitle>>>,
  pub subtitle_cache: Mutex<HashMap<String, String>>,
  pub sidecar_subtitles: Mutex<HashMap<String, Vec<PathBuf>>>,
  pub transcode_jobs: Mutex<HashSet<PathBuf>>,
  pub download_lock: AsyncMutex<()>,
  pub finalizing: Mutex<HashSet<String>>,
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
    Self {
      session: OnceCell::new(),
      torrents: Mutex::new(HashMap::new()),
      probes: AsyncMutex::new(HashMap::new()),
      progress: Mutex::new(progress),
      state: Mutex::new(persisted),
      settings: Mutex::new(settings),
      save_lock: Mutex::new(()),
      online_subtitles: Mutex::new(HashMap::new()),
      subtitle_cache: Mutex::new(HashMap::new()),
      sidecar_subtitles: Mutex::new(HashMap::new()),
      transcode_jobs: Mutex::new(HashSet::new()),
      download_lock: AsyncMutex::new(()),
      finalizing: Mutex::new(HashSet::new()),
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
    let mut persisted = lock(&self.state).clone();
    persisted.stream_progress = lock(&self.progress).clone();
    if let Err(error) = persisted.save(&self.data_dir) {
      eprintln!("[streami] could not save state: {error}");
    }
  }

  pub fn emit_notice(&self, kind: &str, message: &str) {
    if let Some(handle) = &self.app_handle {
      let _ = handle.emit("notice", json!({ "kind": kind, "message": message }));
    }
  }

  pub fn settings_json(&self) -> Value {
    serde_json::to_value(lock(&self.settings).clone())
      .unwrap_or_else(|_| json!({ "closeToTray": false, "maxActiveDownloads": 2 }))
  }

  pub fn close_to_tray_enabled(&self) -> bool {
    lock(&self.settings).close_to_tray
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
        if let Some(value) = object.get("windowBounds") {
          settings.window_bounds = if value.is_null() { None } else { Some(value.clone()) };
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
    serde_json::to_value(updated).unwrap_or_else(|_| json!({}))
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
      self.probes.lock().await.clear();
      lock(&self.online_subtitles).clear();
      let _ = std::fs::remove_file(self.data_dir.join("probe-cache.json"));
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
      for (hash, entry) in candidates {
        lock(&self.torrents).remove(&hash);
        if let Ok(session) = self.session().await {
          let _ = session
            .delete(TorrentIdOrHash::Hash(entry.handle.info_hash()), true)
            .await;
        }
      }
    }
    self.emit_snapshot();
    Ok(self.get_cache_info().await)
  }

  pub async fn session(&self) -> anyhow::Result<Arc<Session>> {
    let download_dir = self.download_dir.clone();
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
    let files = self.files_for(info_hash, &entry.handle, None);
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
      self.probes.lock().await.insert(cache_key.to_string(), value.clone());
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

  pub fn set_playback_progress(&self, target: &Value, position: f64, duration: Option<f64>) -> Value {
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
      self.save_state();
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
      self.save_state();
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
      let file_lengths = match entry.handle.with_metadata(|metadata| {
        metadata
          .file_infos
          .iter()
          .map(|file| file.len)
          .collect::<Vec<_>>()
      }) {
        Ok(lengths) => lengths,
        Err(_) => continue,
      };
      if record.file_indices.is_empty() {
        continue;
      }
      let all_done = record.file_indices.iter().all(|&index| {
        let length = file_lengths.get(index).copied().unwrap_or(0);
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
    std::fs::write(directory.join(&file_name), &bytes).ok()?;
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
    self.save_state();
    self.emit_snapshot();
    Ok(result)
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
    }
    {
      let mut probes = self.probes.lock().await;
      let prefix = format!("local:{}:", entry.id);
      probes.retain(|key, _| !key.starts_with(&prefix));
    }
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
    let entries: Vec<(String, TorrentEntry)> = lock(&self.torrents)
      .iter()
      .map(|(hash, entry)| (hash.clone(), entry.clone()))
      .collect();
    let mut torrents: Vec<Value> = entries
      .into_iter()
      .map(|(hash, entry)| self.torrent_snapshot(&hash, &entry, &downloads))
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
      },
      "torrents": torrents,
      "library": library_json,
      "savedTitles": saved_titles,
    })
  }

  pub fn emit_snapshot(&self) {
    if let Some(handle) = &self.app_handle {
      let _ = handle.emit("state:update", self.snapshot());
    }
  }

  fn library_snapshot(&self, entry: &LibraryEntry) -> Value {
    let path = self.library_entry_path(entry);
    let exists = path.as_ref().map(|path| path.is_file()).unwrap_or(false);
    let can_play = exists
      && entry.media_type == "video"
      && (ffmpeg::is_streamable_video(&entry.file_name) || entry.source.as_deref() == Some("local"));
    let local_poster = entry
      .poster_path
      .as_ref()
      .and_then(|poster| library::abs_for_relative(&self.download_dir, poster))
      .filter(|poster| poster.is_file())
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
      object.insert(
        "posterUrl".to_string(),
        json!(local_poster.or_else(|| entry.poster_url.clone())),
      );
    }
    value
  }

  fn torrent_snapshot(
    &self,
    info_hash: &str,
    entry: &TorrentEntry,
    downloads: &[DownloadRecord],
  ) -> Value {
    let stats = entry.handle.stats();
    let total_files = entry
      .handle
      .with_metadata(|metadata| metadata.file_infos.len())
      .ok();
    let ready = total_files.is_some();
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
    let files = if ready {
      self.files_for(info_hash, &entry.handle, Some(MAX_SNAPSHOT_FILES))
    } else {
      Vec::new()
    };
    let total_length = entry
      .handle
      .with_metadata(|metadata| metadata.info.lengths().total_length())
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
    let total_files = total_files.unwrap_or(0);
    let error = stats
      .error
      .clone()
      .or_else(|| download_record.and_then(|download| download.error.clone()));
    let download_snapshot = download_record.map(|record| {
      let file_indices = record.file_indices.clone();
      let meta = record.files_meta.clone();
      let mut total_bytes = 0u64;
      let mut downloaded_bytes = 0u64;
      if ready {
        let file_lengths = entry
          .handle
          .with_metadata(|metadata| {
            metadata
              .file_infos
              .iter()
              .map(|file| file.len)
              .collect::<Vec<_>>()
          })
          .unwrap_or_default();
        for &index in &file_indices {
          let Some(&length) = file_lengths.get(index) else {
            continue;
          };
          total_bytes += length;
          let bytes = stats
            .file_progress
            .get(index)
            .copied()
            .unwrap_or(0)
            .min(length);
          downloaded_bytes += bytes;
        }
      } else {
        total_bytes = meta.iter().map(|item| item.length).sum();
      }
      let mut title = name.clone();
      if file_indices.len() == 1 {
        let index = file_indices[0];
        let file_name = if ready {
          entry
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
            .ok()
            .flatten()
        } else {
          None
        }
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
      "speed": speed,
      "files": files,
      "filesTotal": total_files,
      "filesTruncated": total_files > files.len(),
      "download": download_snapshot,
      "peerRetryAt": null,
    })
  }

  fn files_for(&self, info_hash: &str, handle: &Arc<ManagedTorrent>, limit: Option<usize>) -> Vec<Value> {
    let stats = handle.stats();
    let file_infos = handle
      .with_metadata(|metadata| {
        metadata
          .file_infos
          .iter()
          .map(|file| (file.relative_filename.clone(), file.len))
          .collect::<Vec<_>>()
      })
      .unwrap_or_default();
    let progress = lock(&self.progress).clone();
    let library_playback: HashMap<usize, Playback> = {
      let state = lock(&self.state);
      state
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
    };
    let output_folder = handle.output_folder();
    let mut files = Vec::new();
    for (index, (path, length)) in file_infos.into_iter().enumerate() {
      if limit.map(|value| index >= value).unwrap_or(false) {
        break;
      }
      let path_text = path.to_string_lossy().replace('\\', "/");
      let relative_path = library::file_relative_path(output_folder, &self.download_dir, &path)
        .unwrap_or_else(|| path_text.clone());
      let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .map(|value| value.to_string())
        .unwrap_or_else(|| path_text.clone());
      let bytes = stats.file_progress.get(index).copied().unwrap_or(0);
      let progress_value = if length > 0 {
        (bytes as f64 / length as f64).clamp(0.0, 1.0)
      } else {
        0.0
      };
      let done = length > 0 && bytes >= length;
      let playback = progress
        .get(&format!("{info_hash}:{index}"))
        .cloned()
        .or_else(|| library_playback.get(&index).cloned())
        .map(|value| {
          json!({
            "position": value.position,
            "duration": value.duration,
            "updatedAt": value.updated_at,
          })
        });
      files.push(json!({
        "index": index,
        "name": name,
        "path": relative_path,
        "length": length,
        "type": ffmpeg::guess_mime(&name),
        "isVideo": ffmpeg::is_video_file(&name),
        "isAudio": ffmpeg::is_audio_file(&name),
        "canStream": ffmpeg::is_streamable_video(&name),
        "progress": progress_value,
        "done": done,
        "playback": playback,
      }));
    }
    files
  }
}
