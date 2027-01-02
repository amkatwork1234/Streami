pub mod addons;
pub mod anime;
pub mod catalog;
pub mod desktop;
pub mod ffmpeg;
pub mod http;
pub mod library;
pub mod media;
pub mod player;
pub mod state;
pub mod subtitles;
pub mod updater;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, WindowEvent};
use tauri_plugin_dialog::DialogExt;

use crate::state::{
  AddMagnetOptions, AppState, CacheClearOptions, LibraryMediaOptions, StreamOptions,
};

fn resolve_data_dir(app: &AppHandle) -> Result<PathBuf, Box<dyn std::error::Error>> {
  if let Ok(value) = std::env::var("STREAMI_DATA_DIR") {
    if !value.trim().is_empty() {
      return Ok(PathBuf::from(value));
    }
  }
  Ok(app.path().app_data_dir()?)
}

fn resolve_download_dir(app: &AppHandle, data_dir: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
  if let Ok(value) = std::env::var("STREAMI_DOWNLOAD_DIR") {
    if !value.trim().is_empty() {
      return Ok(PathBuf::from(value));
    }
  }
  if std::env::var("STREAMI_DATA_DIR").is_ok() {
    return Ok(data_dir.join("downloads"));
  }
  if let Ok(videos) = app.path().video_dir() {
    return Ok(videos.join("Streami"));
  }
  Ok(data_dir.join("downloads"))
}

#[tauri::command]
fn get_state(state: State<'_, Arc<AppState>>) -> Value {
  state.snapshot()
}

#[tauri::command]
async fn add_magnet(
  state: State<'_, Arc<AppState>>,
  magnet: String,
  options: Option<AddMagnetOptions>,
) -> Result<Value, String> {
  let state = state.inner().clone();
  let entity = options.and_then(|value| value.entity);
  let (info_hash, existing) = state
    .add_magnet(&magnet, entity)
    .await
    .map_err(|error| error.to_string())?;
  Ok(json!({ "infoHash": info_hash, "existing": existing }))
}

#[tauri::command]
async fn open_torrent_file(
  app: AppHandle,
  state: State<'_, Arc<AppState>>,
) -> Result<Value, String> {
  let (sender, receiver) = tokio::sync::oneshot::channel();
  app
    .dialog()
    .file()
    .add_filter("Torrent files", &["torrent"])
    .pick_file(move |file_path| {
      let _ = sender.send(file_path);
    });
  let Some(file_path) = receiver.await.map_err(|error| error.to_string())? else {
    return Ok(json!({ "canceled": true }));
  };
  let path = file_path.into_path().map_err(|error| error.to_string())?;
  let metadata = std::fs::metadata(&path).map_err(|error| error.to_string())?;
  if metadata.len() > 20 * 1024 * 1024 {
    return Err("This .torrent file is too large.".to_string());
  }
  let bytes = std::fs::read(&path).map_err(|error| error.to_string())?;
  let (info_hash, existing) = state
    .add_torrent_file(bytes, None)
    .await
    .map_err(|error| error.to_string())?;
  Ok(json!({
    "canceled": false,
    "infoHash": info_hash,
    "existing": existing,
  }))
}

#[tauri::command]
async fn add_torrent_file_buffer(
  state: State<'_, Arc<AppState>>,
  data: String,
) -> Result<Value, String> {
  let bytes = base64::engine::general_purpose::STANDARD
    .decode(data)
    .map_err(|_| "No torrent file data was provided.".to_string())?;
  let (info_hash, existing) = state
    .add_torrent_file(bytes, None)
    .await
    .map_err(|error| error.to_string())?;
  Ok(json!({ "infoHash": info_hash, "existing": existing }))
}

#[tauri::command]
fn toggle_saved_title(
  state: State<'_, Arc<AppState>>,
  item: Value,
  list: String,
) -> Result<Value, String> {
  state
    .toggle_saved_title(&item, &list)
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_cache_info(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
  Ok(state.get_cache_info().await)
}

#[tauri::command]
async fn clear_cache(
  state: State<'_, Arc<AppState>>,
  target: String,
  options: Option<CacheClearOptions>,
) -> Result<Value, String> {
  state
    .clear_cache(&target, options)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn torrent_files(state: State<'_, Arc<AppState>>, info_hash: String) -> Result<Value, String> {
  state
    .torrent_files(&info_hash)
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn stream_file(
  state: State<'_, Arc<AppState>>,
  info_hash: String,
  file_index: usize,
  options: Option<StreamOptions>,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .stream_file(&info_hash, file_index, options)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn remove_torrent(state: State<'_, Arc<AppState>>, info_hash: String) -> Result<(), String> {
  let state = state.inner().clone();
  state
    .remove_torrent(&info_hash)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn download_files(
  state: State<'_, Arc<AppState>>,
  info_hash: String,
  file_indices: Vec<usize>,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .download_files(&info_hash, file_indices)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn pause_download(state: State<'_, Arc<AppState>>, info_hash: String) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .pause_download(&info_hash)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn resume_download(state: State<'_, Arc<AppState>>, info_hash: String) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .resume_download(&info_hash)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn pause_all_downloads(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .pause_all_downloads()
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn resume_all_downloads(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .resume_all_downloads()
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn move_download_in_queue(
  state: State<'_, Arc<AppState>>,
  info_hash: String,
  direction: String,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .move_download_in_queue(&info_hash, &direction)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn retry_download(state: State<'_, Arc<AppState>>, info_hash: String) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .retry_download(&info_hash)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn retry_peers(state: State<'_, Arc<AppState>>, info_hash: String) -> Result<Value, String> {
  state
    .retry_peers(&info_hash)
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn delete_library_item(state: State<'_, Arc<AppState>>, id: String) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .delete_library_item(&id)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn show_library_item_in_folder(state: State<'_, Arc<AppState>>, id: String) -> Result<bool, String> {
  state
    .show_library_item_in_folder(&id)
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn match_library_metadata(
  state: State<'_, Arc<AppState>>,
  id: String,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .match_library_metadata(&id)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn match_unmatched_library_metadata(
  state: State<'_, Arc<AppState>>,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .match_unmatched_library_metadata()
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn library_metadata_candidates(
  state: State<'_, Arc<AppState>>,
  id: String,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .library_metadata_candidates(&id)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn apply_library_metadata(
  state: State<'_, Arc<AppState>>,
  id: String,
  candidate: Value,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .apply_library_metadata(&id, &candidate)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn clear_library_metadata(
  state: State<'_, Arc<AppState>>,
  id: String,
) -> Result<Value, String> {
  state
    .clear_library_metadata(&id)
    .map_err(|error| error.to_string())
}

fn maybe_auto_match_local_folder(state: &Arc<AppState>, result: &Value) {
  if !state.auto_match_local_enabled() {
    return;
  }
  let ids: Vec<String> = result
    .get("added")
    .and_then(Value::as_array)
    .map(|items| {
      items
        .iter()
        .filter_map(|item| item.get("id").and_then(Value::as_str).map(|value| value.to_string()))
        .collect()
    })
    .unwrap_or_default();
  if ids.is_empty() {
    return;
  }
  let state = state.clone();
  tauri::async_runtime::spawn(async move {
    for id in ids {
      let still_unmatched = state
        .library_entry(&id)
        .map(|entry| entry.entity_id.is_none())
        .unwrap_or(false);
      if !still_unmatched {
        continue;
      }
      let _ = state.match_library_metadata(&id).await;
    }
  });
}

fn maybe_auto_match_local(state: &Arc<AppState>, added: &Value) {
  if !state.auto_match_local_enabled() {
    return;
  }
  let Some(id) = added
    .get("id")
    .and_then(Value::as_str)
    .map(|value| value.to_string())
  else {
    return;
  };
  let Some(entry) = state.library_entry(&id) else {
    return;
  };
  if entry.entity_id.is_some() {
    return;
  }
  let state = state.clone();
  tauri::async_runtime::spawn(async move {
    let _ = state.match_library_metadata(&id).await;
  });
}

#[tauri::command]
fn open_downloads_folder(state: State<'_, Arc<AppState>>) -> Result<bool, String> {
  library::open_directory(&state.download_dir).map_err(|error| error.to_string())?;
  Ok(true)
}

#[tauri::command]
fn open_data_folder(state: State<'_, Arc<AppState>>) -> Result<bool, String> {
  library::open_directory(&state.data_dir).map_err(|error| error.to_string())?;
  Ok(true)
}

#[tauri::command]
fn open_torrent_folder(state: State<'_, Arc<AppState>>, info_hash: String) -> Result<bool, String> {
  let entry = state.get_entry(&info_hash).map_err(|error| error.to_string())?;
  library::open_directory(&entry.handle.output_folder()).map_err(|error| error.to_string())?;
  Ok(true)
}

#[tauri::command]
async fn add_local_video(
  app: AppHandle,
  state: State<'_, Arc<AppState>>,
  player: State<'_, player::PlayerHandle>,
) -> Result<Value, String> {
  #[cfg(target_os = "android")]
  {
    let _ = &app;
    let picked = player.pick_local_video().await?;
    if picked
      .get("canceled")
      .and_then(Value::as_bool)
      .unwrap_or(false)
    {
      return Ok(json!({ "canceled": true }));
    }
    let path = picked
      .get("path")
      .and_then(Value::as_str)
      .ok_or_else(|| "The selected video could not be imported.".to_string())?;
    let added = state
      .add_local_video(path)
      .map_err(|error| error.to_string())?;
    let mut result = added;
    if let Some(object) = result.as_object_mut() {
      object.insert("canceled".to_string(), json!(false));
    }
    maybe_auto_match_local(state.inner(), &result);
    return Ok(result);
  }
  #[cfg(not(target_os = "android"))]
  {
    let _ = &player;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app
      .dialog()
      .file()
      .add_filter(
        "Video files",
        &[
          "mp4", "m4v", "mkv", "webm", "mov", "ogv", "ogm", "avi", "wmv", "flv", "mpg", "mpeg", "ts",
          "m2ts", "3gp", "3g2", "vob",
        ],
      )
      .pick_file(move |file_path| {
        let _ = sender.send(file_path);
      });
    let Some(file_path) = receiver.await.map_err(|error| error.to_string())? else {
      return Ok(json!({ "canceled": true }));
    };
    let path = file_path.into_path().map_err(|error| error.to_string())?;
    let added = state
      .add_local_video(&path.to_string_lossy())
      .map_err(|error| error.to_string())?;
    let mut result = added;
    if let Some(object) = result.as_object_mut() {
      object.insert("canceled".to_string(), json!(false));
    }
    maybe_auto_match_local(state.inner(), &result);
    Ok(result)
  }
}

#[tauri::command]
async fn add_local_folder(
  app: AppHandle,
  state: State<'_, Arc<AppState>>,
) -> Result<Value, String> {
  #[cfg(target_os = "android")]
  {
    let _ = &app;
    let _ = &state;
    Err("Folder import is not available on Android.".to_string())
  }
  #[cfg(not(target_os = "android"))]
  {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app
      .dialog()
      .file()
      .pick_folder(move |folder_path| {
        let _ = sender.send(folder_path);
      });
    let Some(folder_path) = receiver.await.map_err(|error| error.to_string())? else {
      return Ok(json!({ "canceled": true }));
    };
    let path = folder_path.into_path().map_err(|error| error.to_string())?;
    let state = state.inner().clone();
    let scan_state = state.clone();
    let path_string = path.to_string_lossy().to_string();
    let result = tokio::task::spawn_blocking(move || scan_state.add_local_folder(&path_string))
      .await
      .map_err(|error| error.to_string())?
      .map_err(|error| error.to_string())?;
    let mut result = result;
    if let Some(object) = result.as_object_mut() {
      object.insert("canceled".to_string(), json!(false));
    }
    maybe_auto_match_local_folder(&state, &result);
    Ok(result)
  }
}

#[tauri::command]
async fn get_library_media_info(
  state: State<'_, Arc<AppState>>,
  id: String,
  options: Option<LibraryMediaOptions>,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .get_library_media_info(&id, options)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_playback_progress(
  state: State<'_, Arc<AppState>>,
  target: Value,
  position: f64,
  duration: Option<f64>,
  immediate: Option<bool>,
) -> Value {
  state.set_playback_progress(&target, position, duration, immediate.unwrap_or(false))
}

#[tauri::command]
fn set_fullscreen(window: WebviewWindow, value: bool) -> Result<(), String> {
  #[cfg(desktop)]
  window.set_fullscreen(value).map_err(|error| error.to_string())?;
  #[cfg(not(desktop))]
  let _ = (&window, value);
  let _ = window.emit("window:fullscreen", value);
  Ok(())
}

#[tauri::command]
fn window_minimize(window: WebviewWindow) -> Result<(), String> {
  #[cfg(desktop)]
  window.minimize().map_err(|error| error.to_string())?;
  #[cfg(not(desktop))]
  let _ = window;
  Ok(())
}

#[tauri::command]
fn window_toggle_maximize(window: WebviewWindow) -> Result<(), String> {
  #[cfg(desktop)]
  {
    let maximized = window.is_maximized().map_err(|error| error.to_string())?;
    if maximized {
      window.unmaximize().map_err(|error| error.to_string())?;
    } else {
      window.maximize().map_err(|error| error.to_string())?;
    }
  }
  #[cfg(not(desktop))]
  let _ = window;
  Ok(())
}

#[tauri::command]
fn window_close(window: WebviewWindow) -> Result<(), String> {
  window.close().map_err(|error| error.to_string())
}

#[tauri::command]
async fn catalog_list_page(
  media_type: String,
  catalog_id: String,
  genre: String,
  options: Option<catalog::CatalogPageOptions>,
) -> Result<Value, String> {
  catalog::list_page(
    &media_type,
    &catalog_id,
    &genre,
    options.and_then(|value| value.skip).unwrap_or(0),
  )
  .await
}

#[tauri::command]
async fn catalog_list(media_type: String, catalog_id: String, genre: String) -> Result<Value, String> {
  catalog::list(&media_type, &catalog_id, &genre).await
}

#[tauri::command]
async fn catalog_search(media_type: String, query: String, genre: String) -> Result<Value, String> {
  catalog::search(&media_type, &query, &genre).await
}

#[tauri::command]
async fn catalog_meta(media_type: String, imdb_id: String) -> Result<Value, String> {
  catalog::meta(&media_type, &imdb_id).await
}

#[tauri::command]
async fn catalog_streams(video_id: String) -> Result<Value, String> {
  catalog::streams(&video_id).await
}

#[tauri::command]
async fn anime_list_page(options: anime::AnimeListOptions) -> Result<Value, String> {
  anime::list_page(options).await
}

#[tauri::command]
async fn anime_list(options: anime::AnimeListOptions) -> Result<Value, String> {
  anime::list(options).await
}

#[tauri::command]
async fn anime_meta(id: String) -> Result<Value, String> {
  anime::meta(&id).await
}

#[tauri::command]
async fn list_subtitles(
  state: State<'_, Arc<AppState>>,
  target: Value,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .list_subtitles(&target)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn search_online_subtitles(
  state: State<'_, Arc<AppState>>,
  target: Value,
  options: Option<subtitles::OnlineSubtitleOptions>,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .search_online_subtitles(&target, &options.unwrap_or_default())
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn load_subtitle(
  state: State<'_, Arc<AppState>>,
  target: Value,
  subtitle_id: String,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .load_subtitle(&target, &subtitle_id)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn download_with_subtitle(
  state: State<'_, Arc<AppState>>,
  target: Value,
  payload: Value,
) -> Result<Value, String> {
  let state = state.inner().clone();
  state
    .download_with_subtitle(&target, &payload)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn open_subtitle_file(
  app: AppHandle,
  state: State<'_, Arc<AppState>>,
) -> Result<Value, String> {
  let (sender, receiver) = tokio::sync::oneshot::channel();
  app
    .dialog()
    .file()
    .set_title("Open a subtitle file")
    .add_filter("Subtitle files", &["srt", "vtt", "ass", "ssa"])
    .pick_file(move |file_path| {
      let _ = sender.send(file_path);
    });
  let Some(file_path) = receiver.await.map_err(|error| error.to_string())? else {
    return Ok(json!({ "canceled": true }));
  };
  let path = file_path.into_path().map_err(|error| error.to_string())?;
  let metadata = std::fs::metadata(&path).map_err(|error| error.to_string())?;
  if !metadata.is_file() {
    return Err("That is not a file.".to_string());
  }
  if metadata.len() > 10 * 1024 * 1024 {
    return Err("That subtitle file is too large.".to_string());
  }
  let bytes = std::fs::read(&path).map_err(|error| error.to_string())?;
  let state = state.inner().clone();
  let subtitle = state
    .subtitle_from_file(&path, bytes)
    .await
    .map_err(|error| error.to_string())?;
  let mut result = subtitle;
  if let Some(object) = result.as_object_mut() {
    object.insert("canceled".to_string(), json!(false));
  }
  Ok(result)
}

#[tauri::command]
async fn save_subtitle_file(app: AppHandle, payload: Value) -> Result<Value, String> {
  let text = payload
    .get("text")
    .or_else(|| payload.get("vtt"))
    .and_then(Value::as_str)
    .unwrap_or("");
  if text.is_empty() {
    return Err("There is no subtitle to save.".to_string());
  }
  if text.len() > 30 * 1024 * 1024 {
    return Err("That subtitle is too large to save.".to_string());
  }
  let raw_name = payload
    .get("name")
    .and_then(Value::as_str)
    .filter(|value| !value.is_empty())
    .unwrap_or("subtitle.vtt");
  let safe_name = Path::new(raw_name)
    .file_name()
    .and_then(|value| value.to_str())
    .filter(|value| !value.is_empty())
    .unwrap_or("subtitle.vtt");
  let lower_name = safe_name.to_ascii_lowercase();
  let (default_name, filter_label, filter_ext) = if lower_name.ends_with(".srt") {
    (safe_name.to_string(), "SubRip subtitle", "srt")
  } else if lower_name.ends_with(".vtt") {
    (safe_name.to_string(), "WebVTT subtitle", "vtt")
  } else {
    (format!("{safe_name}.vtt"), "WebVTT subtitle", "vtt")
  };
  let (sender, receiver) = tokio::sync::oneshot::channel();
  app
    .dialog()
    .file()
    .set_title("Save subtitle")
    .set_file_name(default_name)
    .add_filter(filter_label, &[filter_ext])
    .save_file(move |file_path| {
      let _ = sender.send(file_path);
    });
  let Some(file_path) = receiver.await.map_err(|error| error.to_string())? else {
    return Ok(json!({ "canceled": true }));
  };
  let path = file_path.into_path().map_err(|error| error.to_string())?;
  std::fs::write(&path, text.as_bytes())
    .map_err(|error| format!("Could not save the subtitle: {error}"))?;
  Ok(json!({
    "canceled": false,
    "filePath": path.to_string_lossy(),
  }))
}

#[tauri::command]
fn get_app_settings(state: State<'_, Arc<AppState>>) -> Value {
  state.settings_json()
}

#[tauri::command]
async fn set_app_settings(
  app: AppHandle,
  state: State<'_, Arc<AppState>>,
  desktop_state: State<'_, Arc<desktop::DesktopState>>,
  patch: Value,
) -> Result<Value, String> {
  let state = state.inner().clone();
  let desktop_state = desktop_state.inner().clone();
  let mut patch = patch;
  if let Some(wanted) = patch.get("closeToTray").and_then(Value::as_bool) {
    if wanted {
      if !desktop::update_tray(&app, &desktop_state, true) {
        if let Some(object) = patch.as_object_mut() {
          object.insert("closeToTray".to_string(), json!(false));
        }
      }
    } else {
      desktop::update_tray(&app, &desktop_state, false);
    }
  }
  let settings = state.update_settings(&patch);
  state.pump_downloads().await;
  Ok(settings)
}

#[tauri::command]
fn list_addons(state: State<'_, Arc<AppState>>) -> Vec<addons::AddonInfo> {
  addons::list(state.inner().as_ref())
}

#[tauri::command]
fn read_addon(state: State<'_, Arc<AppState>>, id: String) -> Result<addons::AddonPackage, String> {
  addons::read(state.inner().as_ref(), &id)
}

#[tauri::command]
async fn install_addon(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<Value, String> {
  addons::install(&app, state.inner().clone()).await
}

#[tauri::command]
fn remove_addon(state: State<'_, Arc<AppState>>, id: String) -> Result<Vec<addons::AddonInfo>, String> {
  addons::remove(state.inner().as_ref(), &id)
}

#[tauri::command]
fn set_addon_enabled(
  state: State<'_, Arc<AppState>>,
  id: String,
  enabled: bool,
) -> Result<Vec<addons::AddonInfo>, String> {
  addons::set_enabled(state.inner().as_ref(), &id, enabled)
}

#[tauri::command]
async fn addon_fetch(
  state: State<'_, Arc<AppState>>,
  addon_id: String,
  url: String,
  method: String,
  headers: Option<Value>,
  body: Option<String>,
) -> Result<Value, String> {
  addons::fetch(state.inner().as_ref(), &addon_id, &url, &method, headers, body).await
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn run_self_check() -> Result<(), Box<dyn std::error::Error>> {
  let exe = std::env::current_exe()?;
  let resource_dir = std::env::var_os("STREAMI_RESOURCE_DIR")
    .map(PathBuf::from)
    .or_else(|| {
      #[cfg(target_os = "macos")]
      {
        exe
          .parent()
          .and_then(|parent| parent.parent())
          .map(|contents| contents.join("Resources"))
      }
      #[cfg(not(target_os = "macos"))]
      {
        exe.parent().map(Path::to_path_buf)
      }
    });
  let ffmpeg = ffmpeg::resolve_ffmpeg_path(resource_dir.as_deref())
    .ok_or("ffmpeg was not found")?;
  let version = std::process::Command::new(&ffmpeg)
    .args(["-hide_banner", "-version"])
    .output()?;
  if !version.status.success() {
    return Err(format!("ffmpeg failed: {}", String::from_utf8_lossy(&version.stderr)).into());
  }

  let temp = std::env::temp_dir().join(format!("streami-self-check-{}", uuid::Uuid::new_v4().simple()));
  let result = (|| -> Result<(), Box<dyn std::error::Error>> {
    let state = AppState::new(
      None,
      temp.join("data"),
      temp.join("downloads"),
      "self-check".to_string(),
      "http://127.0.0.1:0/self-check".to_string(),
      Some(ffmpeg.clone()),
    );
    let snapshot = state.snapshot();
    let app_version = snapshot
      .get("app")
      .and_then(|app| app.get("version"))
      .and_then(|value| value.as_str())
      .unwrap_or_default();
    if app_version != env!("CARGO_PKG_VERSION") {
      return Err(format!("unexpected snapshot version: {app_version}").into());
    }
    Ok(())
  })();
  let _ = std::fs::remove_dir_all(&temp);
  result?;
  println!("Streami self-check passed (ffmpeg: {})", ffmpeg.display());
  Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  if std::env::args().any(|arg| arg == "--self-check") {
    if let Err(error) = run_self_check() {
      eprintln!("Streami self-check failed: {error}");
      std::process::exit(1);
    }
    return;
  }
  let builder = tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .plugin(player::init());
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
  let builder = builder
    .on_page_load(|webview, payload| {
      if webview.label() == "main" {
        if let Some(queue) = webview.try_state::<Arc<desktop::MagnetQueue>>() {
          queue.set_renderer_ready(matches!(payload.event(), PageLoadEvent::Finished));
        }
      }
    })
    .setup(|app| {
      let app_handle = app.handle().clone();
      #[cfg(target_os = "android")]
      if let Some(window) = app.get_webview_window("main") {
        let _ = window.with_webview(|webview| {
          webview.jni_handle().exec(|env, activity, _webview| {
            let raw_env = env.get_raw() as *mut jni::sys::JNIEnv;
            let raw_activity = activity.as_raw() as jni::sys::jobject;
            let mut unowned = unsafe { jni::EnvUnowned::from_raw(raw_env) };
            let outcome = unowned.with_env_no_catch(|env| {
              let context = unsafe { jni::objects::JObject::from_raw(env, raw_activity) };
              rustls_platform_verifier::android::init_with_env(env, context)
            });
            if let jni::Outcome::Err(error) = outcome.into_outcome() {
              eprintln!("[streami] rustls platform verifier init failed: {error}");
            }
          });
        });
      }
      let data_dir = resolve_data_dir(&app_handle)?;
      let download_dir = resolve_download_dir(&app_handle, &data_dir)?;
      let initial_magnets = desktop::collect_magnet_urls(std::env::args());

      let queue = Arc::new(desktop::MagnetQueue::new());
      queue.attach(app_handle.clone());
      app.manage(queue.clone());

      let listener_queue = queue.clone();
      let listener_handle = app_handle.clone();
      let instance_lock = match desktop::acquire_instance(&data_dir, &initial_magnets, move |magnets| {
        for magnet in &magnets {
          listener_queue.queue(magnet);
        }
        desktop::show_main_window(&listener_handle);
      })? {
        desktop::InstanceAcquisition::Primary(lock) => lock,
        desktop::InstanceAcquisition::Secondary => {
          app_handle.exit(0);
          return Ok(());
        }
      };
      app.manage(instance_lock);

      std::fs::create_dir_all(&data_dir)?;
      std::fs::create_dir_all(&download_dir)?;

      let desktop_state = Arc::new(desktop::DesktopState::new());
      app.manage(desktop_state.clone());

      let token = uuid::Uuid::new_v4().simple().to_string();
      let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
      listener.set_nonblocking(true)?;
      let port = listener.local_addr()?.port();
      let media_base = format!("http://127.0.0.1:{}/{}", port, token);
      let resource_dir = app.path().resource_dir().ok();
      let ffmpeg = ffmpeg::resolve_ffmpeg_path(resource_dir.as_deref());
      let state = Arc::new(AppState::new(
        Some(app_handle.clone()),
        data_dir,
        download_dir,
        token,
        media_base,
        ffmpeg,
      ));
      app.manage(state.clone());

      desktop::register_protocol();
      let wants_tray = state.close_to_tray_enabled();
      if wants_tray && !desktop::update_tray(&app_handle, &desktop_state, true) {
        state.update_settings(&json!({ "closeToTray": false }));
      }

      if let Some(window) = app.get_webview_window("main") {
        desktop::apply_window_bounds(&window, &state);
        let bounds_generation = Arc::new(AtomicU64::new(0));
        let event_window = window.clone();
        let event_state = state.clone();
        let event_desktop = desktop_state.clone();
        let event_generation = bounds_generation.clone();
        window.on_window_event(move |event| match event {
          WindowEvent::CloseRequested { api, .. } => {
            desktop::persist_window_bounds(&event_window, &event_state);
            if !event_desktop.quitting.load(Ordering::SeqCst)
              && event_state.close_to_tray_enabled()
              && event_desktop.tray_available.load(Ordering::SeqCst)
            {
              api.prevent_close();
              let _ = event_window.hide();
            }
          }
          WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
            desktop::schedule_persist_window_bounds(
              event_window.clone(),
              event_state.clone(),
              event_generation.clone(),
            );
          }
          _ => {}
        });
        let _ = window.show();
        let _ = window.set_focus();
      }

      for magnet in &initial_magnets {
        queue.queue(magnet);
      }

      let router = media::router(state.clone());
      tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(listener) {
          Ok(listener) => {
            if let Err(error) = axum::serve(listener, router).await {
              eprintln!("[streami] media server stopped: {error}");
            }
          }
          Err(error) => eprintln!("[streami] media server failed: {error}"),
        }
      });

      let resume_state = state.clone();
      tauri::async_runtime::spawn(async move {
        resume_state.resume_downloads().await;
      });

      let tick_state = state.clone();
      tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        let mut tick_count: u64 = 0;
        loop {
          interval.tick().await;
          tick_count = tick_count.wrapping_add(1);
          tick_state.prune_probe_cache_if_due().await;
          tick_state.flush_probe_cache_if_dirty().await;
          let has_torrents = tick_state
            .torrents
            .lock()
            .map(|torrents| !torrents.is_empty())
            .unwrap_or(false);
          let has_downloads = tick_state
            .state
            .lock()
            .map(|state| !state.downloads.is_empty())
            .unwrap_or(false);
          if !has_torrents && !has_downloads {
            continue;
          }
          let busy = tick_state.has_active_work();
          if !busy && tick_count % 4 != 0 {
            continue;
          }
          tick_state.pump_downloads().await;
          tick_state.check_downloads().await;
          tick_state.emit_snapshot();
        }
      });

      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      get_state,
      add_magnet,
      open_torrent_file,
      add_torrent_file_buffer,
      toggle_saved_title,
      get_cache_info,
      clear_cache,
      torrent_files,
      stream_file,
      remove_torrent,
      download_files,
      pause_download,
      resume_download,
      pause_all_downloads,
      resume_all_downloads,
      move_download_in_queue,
      retry_download,
      retry_peers,
      delete_library_item,
      show_library_item_in_folder,
      match_library_metadata,
      match_unmatched_library_metadata,
      library_metadata_candidates,
      apply_library_metadata,
      clear_library_metadata,
      open_downloads_folder,
      open_data_folder,
      open_torrent_folder,
      add_local_video,
      add_local_folder,
      get_library_media_info,
      set_playback_progress,
      set_fullscreen,
      window_minimize,
      window_toggle_maximize,
      window_close,
      list_subtitles,
      search_online_subtitles,
      load_subtitle,
      download_with_subtitle,
      open_subtitle_file,
      save_subtitle_file,
      get_app_settings,
      set_app_settings,
      list_addons,
      read_addon,
      install_addon,
      remove_addon,
      set_addon_enabled,
      addon_fetch,
      catalog_list_page,
      catalog_list,
      catalog_search,
      catalog_meta,
      catalog_streams,
      anime_list_page,
      anime_list,
      anime_meta,
      updater::check_for_update,
      updater::install_update,
    ]);

  let app = builder
    .build(tauri::generate_context!())
    .expect("error while running Streami");
  app.run(|_app_handle, event| match event {
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
    tauri::RunEvent::Opened { urls } => {
      if let Some(queue) = _app_handle.try_state::<Arc<desktop::MagnetQueue>>() {
        for url in urls {
          queue.queue(url.as_str());
        }
      }
      desktop::show_main_window(_app_handle);
    }
    #[cfg(target_os = "macos")]
    tauri::RunEvent::Reopen { .. } => desktop::show_main_window(_app_handle),
    tauri::RunEvent::Exit => {
      if let Some(state) = _app_handle.try_state::<Arc<AppState>>() {
        state.flush_probe_cache_blocking();
      }
    }
    _ => {}
  });
}
