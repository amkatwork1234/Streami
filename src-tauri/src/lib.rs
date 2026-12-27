pub mod anime;
pub mod catalog;
pub mod ffmpeg;
pub mod library;
pub mod media;
pub mod state;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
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
async fn add_local_video(
  app: AppHandle,
  state: State<'_, Arc<AppState>>,
) -> Result<Value, String> {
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
  Ok(result)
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
) -> Value {
  state.set_playback_progress(&target, position, duration)
}

#[tauri::command]
fn set_fullscreen(window: WebviewWindow, value: bool) -> Result<(), String> {
  window.set_fullscreen(value).map_err(|error| error.to_string())?;
  let _ = window.emit("window:fullscreen", value);
  Ok(())
}

#[tauri::command]
fn window_minimize(window: WebviewWindow) -> Result<(), String> {
  window.minimize().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: WebviewWindow) -> Result<(), String> {
  let maximized = window.is_maximized().map_err(|error| error.to_string())?;
  if maximized {
    window.unmaximize().map_err(|error| error.to_string())
  } else {
    window.maximize().map_err(|error| error.to_string())
  }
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
fn get_app_settings(state: State<'_, Arc<AppState>>) -> Value {
  state.settings_json()
}

#[tauri::command]
async fn set_app_settings(state: State<'_, Arc<AppState>>, patch: Value) -> Result<Value, String> {
  let state = state.inner().clone();
  let settings = state.update_settings(&patch);
  state.pump_downloads().await;
  Ok(settings)
}

pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .setup(|app| {
      let app_handle = app.handle().clone();
      let data_dir = resolve_data_dir(&app_handle)?;
      let download_dir = resolve_download_dir(&app_handle, &data_dir)?;
      std::fs::create_dir_all(&data_dir)?;
      std::fs::create_dir_all(&download_dir)?;

      let token = uuid::Uuid::new_v4().simple().to_string();
      let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
      listener.set_nonblocking(true)?;
      let port = listener.local_addr()?.port();
      let media_base = format!("http://127.0.0.1:{}/{}", port, token);
      let resource_dir = app.path().resource_dir().ok();
      let ffmpeg = ffmpeg::resolve_ffmpeg_path(resource_dir.as_deref());
      let state = Arc::new(AppState::new(
        Some(app_handle),
        data_dir,
        download_dir,
        token,
        media_base,
        ffmpeg,
      ));
      app.manage(state.clone());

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
        loop {
          interval.tick().await;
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
          if has_torrents || has_downloads {
            tick_state.pump_downloads().await;
            tick_state.check_downloads().await;
            tick_state.emit_snapshot();
          }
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
      move_download_in_queue,
      retry_download,
      retry_peers,
      delete_library_item,
      show_library_item_in_folder,
      open_downloads_folder,
      open_data_folder,
      add_local_video,
      get_library_media_info,
      set_playback_progress,
      set_fullscreen,
      window_minimize,
      window_toggle_maximize,
      window_close,
      get_app_settings,
      set_app_settings,
      catalog_list_page,
      catalog_list,
      catalog_search,
      catalog_meta,
      catalog_streams,
      anime_list_page,
      anime_list,
      anime_meta,
    ])
    .run(tauri::generate_context!())
    .expect("error while running Streami");
}
