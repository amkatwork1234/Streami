use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use librqbit::ManagedTorrent;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::io::ReaderStream;

use crate::ffmpeg;
use crate::library;
use crate::state::{lock, AppState};

pub fn router(state: Arc<AppState>) -> Router {
  Router::new()
    .route("/{token}/torrent/{hash}/{index}", get(handle_torrent))
    .route("/{token}/transcode/torrent/{hash}/{index}", get(handle_transcode))
    .route("/{token}/local/{id}", get(handle_local))
    .route("/{token}/poster/{id}", get(handle_poster))
    .route("/{token}/thumb/{id}", get(handle_thumb))
    .route("/{token}/addon/{id}/bootstrap.html", get(handle_addon_bootstrap))
    .route("/{token}/addon/{id}/main.js", get(handle_addon_script))
    .with_state(state)
    .layer(middleware::from_fn(allow_media_cors))
}

async fn allow_media_cors(request: Request, next: Next) -> Response {
  let mut response = next.run(request).await;
  let headers = response.headers_mut();
  headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
  headers.insert(
    header::ACCESS_CONTROL_ALLOW_METHODS,
    HeaderValue::from_static("GET, HEAD, OPTIONS"),
  );
  headers.insert(
    header::ACCESS_CONTROL_ALLOW_HEADERS,
    HeaderValue::from_static("Range"),
  );
  response
}

const ADDON_BOOTSTRAP_HTML: &str = r#"<!doctype html>
<html><head><meta charset="utf-8"></head><body>
<script>
(() => {
  const pendingFetches = new Map()
  let nextFetchId = 1
  let transformHandler = null
  function post (message) { parent.postMessage(message, '*') }
  window.streamiAddon = {
    onTransform (handler) { transformHandler = handler },
    fetch (url, options) {
      options = options || {}
      return new Promise((resolve, reject) => {
        const requestId = nextFetchId++
        pendingFetches.set(requestId, { resolve, reject })
        post({
          type: 'fetch',
          requestId,
          url: String(url),
          options: {
            method: options.method || 'GET',
            headers: options.headers || {},
            body: options.body == null ? null : String(options.body)
          }
        })
      })
    }
  }
  window.addEventListener('message', async (event) => {
    const msg = event.data
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'transform') {
      try {
        if (typeof transformHandler !== 'function') throw new Error('Addon has no subtitle transform handler.')
        const cues = await transformHandler(msg.cues, msg.context || {})
        post({ type: 'result', requestId: msg.requestId, cues })
      } catch (error) {
        post({ type: 'error', requestId: msg.requestId, message: String(error && error.message || error) })
      }
      return
    }
    if (msg.type === 'fetch-result') {
      const pending = pendingFetches.get(msg.requestId)
      if (!pending) return
      pendingFetches.delete(msg.requestId)
      if (msg.ok) {
        pending.resolve({
          ok: msg.status >= 200 && msg.status < 300,
          status: msg.status,
          text: async () => msg.body,
          json: async () => JSON.parse(msg.body)
        })
      } else {
        pending.reject(new Error(msg.error || 'Addon request failed.'))
      }
    }
  })
  const script = document.createElement('script')
  script.src = './main.js'
  script.onload = () => post({ type: 'ready' })
  script.onerror = () => post({ type: 'init-error', message: 'Could not load addon code.' })
  document.head.appendChild(script)
})()
</script>
</body></html>"#;

async fn handle_addon_bootstrap(
  State(state): State<Arc<AppState>>,
  Path((token, id)): Path<(String, String)>,
) -> Response {
  if token != state.token {
    return plain(StatusCode::NOT_FOUND, "Not found");
  }
  if crate::addons::read(&state, &id).is_err() {
    return plain(StatusCode::NOT_FOUND, "Addon not found.");
  }
  Response::builder()
    .status(StatusCode::OK)
    .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
    .body(Body::from(ADDON_BOOTSTRAP_HTML))
    .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not load addon."))
}

async fn handle_addon_script(
  State(state): State<Arc<AppState>>,
  Path((token, id)): Path<(String, String)>,
) -> Response {
  if token != state.token {
    return plain(StatusCode::NOT_FOUND, "Not found");
  }
  let package = match crate::addons::read(&state, &id) {
    Ok(package) => package,
    Err(_) => return plain(StatusCode::NOT_FOUND, "Addon not found."),
  };
  Response::builder()
    .status(StatusCode::OK)
    .header(header::CONTENT_TYPE, "application/javascript; charset=utf-8")
    .body(Body::from(package.code))
    .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not load addon."))
}

async fn handle_torrent(
  State(state): State<Arc<AppState>>,
  Path((token, hash, index)): Path<(String, String, usize)>,
  method: Method,
  headers: HeaderMap,
) -> Response {
  if token != state.token {
    return plain(StatusCode::NOT_FOUND, "Not found");
  }
  let entry = match state.get_entry(&hash) {
    Ok(entry) => entry,
    Err(_) => return plain(StatusCode::NOT_FOUND, "This torrent is not available."),
  };
  let file = match entry.handle.with_metadata(|metadata| {
    metadata
      .file_infos
      .get(index)
      .map(|file| (file.relative_filename.clone(), file.len))
  }) {
    Ok(Some(file)) => file,
    _ => return plain(StatusCode::NOT_FOUND, "This file is not in the torrent."),
  };
  let (path, length) = file;
  let name = path
    .file_name()
    .and_then(|value| value.to_str())
    .unwrap_or_default()
    .to_string();
  let content_type = ffmpeg::guess_mime(&name);
  serve_stream(&entry.handle, index, length, &content_type, &method, &headers).await
}

async fn handle_local(
  State(state): State<Arc<AppState>>,
  Path((token, id)): Path<(String, String)>,
  method: Method,
  headers: HeaderMap,
  Query(query): Query<HashMap<String, String>>,
) -> Response {
  if token != state.token {
    return plain(StatusCode::NOT_FOUND, "Not found");
  }
  let Some(entry) = state.library_entry(&id) else {
    return plain(StatusCode::NOT_FOUND, "This video is not in your Library.");
  };
  let Some(path) = state.library_entry_path(&entry) else {
    return plain(StatusCode::NOT_FOUND, "File not found.");
  };
  let metadata = match tokio::fs::metadata(&path).await {
    Ok(metadata) if metadata.is_file() => metadata,
    _ => return plain(StatusCode::NOT_FOUND, "File not found."),
  };
  let length = metadata.len();
  let mtime_ms = metadata
    .modified()
    .ok()
    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|duration| duration.as_millis())
    .unwrap_or(0);
  let probe_key = format!("local:{}:{}:{}", entry.id, length, mtime_ms);
  let input = path.to_string_lossy().to_string();
  let probe = state
    .probe_media(&input, &probe_key, Duration::from_secs(15))
    .await;
  let video_transcode = ffmpeg::needs_video_transcode(probe.as_ref(), &entry.file_name);
  let audio_count = probe
    .as_ref()
    .map(|value| value.audios.len())
    .unwrap_or(0);
  let requested_audio = parse_audio_index(query.get("audio").map(String::as_str));
  let audio_index = if requested_audio > 0 && requested_audio < audio_count {
    requested_audio
  } else {
    0
  };
  let force_audio_transcode = audio_index > 0;
  if force_audio_transcode && state.ffmpeg.is_none() {
    return plain(
      StatusCode::INTERNAL_SERVER_ERROR,
      "Audio track selection is not available.",
    );
  }
  let needs_transcode = ffmpeg::needs_local_transcode(probe.as_ref(), &entry.file_name)
    || force_audio_transcode;
  if needs_transcode {
    if let Some(ffmpeg_path) = state.ffmpeg.clone() {
      let start = parse_start_offset(query.get("start").map(String::as_str));
      let cache_target =
        state.transcode_cache_path(&entry, video_transcode, audio_index, length, mtime_ms);
      if start == 0.0 {
        if let Ok(cached) = tokio::fs::metadata(&cache_target).await {
          if cached.is_file() && cached.len() > 0 {
            return serve_file(&cache_target, cached.len(), "video/mp4", &method, &headers).await;
          }
          if cached.is_file() {
            let _ = tokio::fs::remove_file(&cache_target).await;
          }
        }
      }
      if method == Method::HEAD {
        return Response::builder()
          .status(StatusCode::OK)
          .header(header::CONTENT_TYPE, "video/mp4")
          .header(header::ACCEPT_RANGES, "none")
          .header(header::CACHE_CONTROL, "no-store")
          .body(Body::empty())
          .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
      }
      let cache = if start == 0.0 {
        Some(cache_target)
      } else {
        None
      };
      let hardware = if video_transcode {
        state.hardware_encoder(&ffmpeg_path).await
      } else {
        None
      };
      return serve_local_transcode(
        &state,
        &ffmpeg_path,
        &input,
        video_transcode,
        start,
        audio_index,
        cache,
        hardware,
      )
      .await;
    }
  }
  let content_type = ffmpeg::guess_mime(&entry.file_name);
  serve_file(&path, length, &content_type, &method, &headers).await
}

async fn handle_poster(
  State(state): State<Arc<AppState>>,
  Path((token, id)): Path<(String, String)>,
  method: Method,
  headers: HeaderMap,
) -> Response {
  if token != state.token {
    return plain(StatusCode::NOT_FOUND, "Not found");
  }
  let Some(entry) = state.library_entry(&id) else {
    return plain(StatusCode::NOT_FOUND, "Not found.");
  };
  let Some(poster_path) = entry
    .poster_path
    .as_deref()
    .and_then(|poster| library::abs_for_relative(&state.download_dir, poster))
  else {
    return plain(StatusCode::NOT_FOUND, "Not found.");
  };
  let metadata = match tokio::fs::metadata(&poster_path).await {
    Ok(metadata) if metadata.is_file() => metadata,
    _ => return plain(StatusCode::NOT_FOUND, "Not found."),
  };
  let content_type = mime_guess::from_path(&poster_path)
    .first_or_octet_stream()
    .to_string();
  serve_file(&poster_path, metadata.len(), &content_type, &method, &headers).await
}

async fn handle_thumb(
  State(state): State<Arc<AppState>>,
  Path((token, id)): Path<(String, String)>,
  method: Method,
  headers: HeaderMap,
) -> Response {
  if token != state.token {
    return plain(StatusCode::NOT_FOUND, "Not found");
  }
  let Some(entry) = state.library_entry(&id) else {
    return plain(StatusCode::NOT_FOUND, "Not found.");
  };
  if entry.media_type != "video" {
    return plain(StatusCode::NOT_FOUND, "Not found.");
  }
  let Some(input) = state.library_entry_path(&entry) else {
    return plain(StatusCode::NOT_FOUND, "Not found.");
  };
  let metadata = match tokio::fs::metadata(&input).await {
    Ok(metadata) if metadata.is_file() => metadata,
    _ => return plain(StatusCode::NOT_FOUND, "Not found."),
  };
  let mtime_ms = metadata
    .modified()
    .ok()
    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
    .map(|duration| duration.as_millis())
    .unwrap_or(0);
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
  let directory = state.download_dir.join(".streami").join("thumbnails");
  let file_name = format!("{safe_id}-{}-{mtime_ms}.jpg", metadata.len());
  let target = directory.join(&file_name);
  if !target.is_file() {
    let Some(ffmpeg) = state.ffmpeg.clone() else {
      return plain(StatusCode::NOT_FOUND, "Not found.");
    };
    if tokio::fs::create_dir_all(&directory).await.is_err() {
      return plain(StatusCode::NOT_FOUND, "Not found.");
    }
    let stamp = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .map(|duration| duration.as_nanos())
      .unwrap_or(0);
    let temp = directory.join(format!("{file_name}.{}.{stamp}.tmp", std::process::id()));
    let input_text = input.to_string_lossy().to_string();
    let temp_text = temp.to_string_lossy().to_string();
    let mut generated = false;
    for seek in ["5", "0"] {
      let mut command = Command::new(&ffmpeg);
      command
        .args([
          "-hide_banner",
          "-nostdin",
          "-y",
          "-ss",
          seek,
          "-i",
          &input_text,
          "-frames:v",
          "1",
          "-vf",
          "scale=480:-2",
          "-q:v",
          "4",
          "-f",
          "image2",
          &temp_text,
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
      let result = tokio::time::timeout(Duration::from_secs(15), command.output()).await;
      if let Ok(Ok(output)) = result {
        let has_image = tokio::fs::metadata(&temp)
          .await
          .map(|metadata| metadata.is_file() && metadata.len() > 0)
          .unwrap_or(false);
        if output.status.success() && has_image {
          generated = true;
          break;
        }
      }
      let _ = tokio::fs::remove_file(&temp).await;
    }
    if !generated {
      return plain(StatusCode::NOT_FOUND, "Not found.");
    }
    if tokio::fs::rename(&temp, &target).await.is_err() {
      let _ = tokio::fs::remove_file(&temp).await;
      if !target.is_file() {
        return plain(StatusCode::NOT_FOUND, "Not found.");
      }
    }
    if let Ok(entries) = std::fs::read_dir(&directory) {
      let prefix = format!("{safe_id}-");
      for item in entries.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if name != file_name && name.starts_with(&prefix) && name.ends_with(".jpg") {
          let _ = std::fs::remove_file(item.path());
        }
      }
    }
  }
  let metadata = match tokio::fs::metadata(&target).await {
    Ok(metadata) if metadata.is_file() => metadata,
    _ => return plain(StatusCode::NOT_FOUND, "Not found."),
  };
  serve_file(&target, metadata.len(), "image/jpeg", &method, &headers).await
}

async fn serve_file(
  path: &std::path::Path,
  length: u64,
  content_type: &str,
  method: &Method,
  headers: &HeaderMap,
) -> Response {
  if length == 0 {
    return Response::builder()
      .status(StatusCode::OK)
      .header(header::CONTENT_TYPE, content_type)
      .header(header::CONTENT_LENGTH, "0")
      .header(header::ACCEPT_RANGES, "bytes")
      .header(header::CACHE_CONTROL, "no-store")
      .body(Body::empty())
      .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
  }
  let mut start = 0u64;
  let mut end = length - 1;
  let mut partial = false;
  if let Some(range_header) = headers.get(header::RANGE).and_then(|value| value.to_str().ok()) {
    match parse_range_header(range_header, length) {
      RangeResult::Unsatisfiable => {
        return Response::builder()
          .status(StatusCode::RANGE_NOT_SATISFIABLE)
          .header(header::CONTENT_RANGE, format!("bytes */{length}"))
          .header(header::ACCEPT_RANGES, "bytes")
          .header(header::CACHE_CONTROL, "no-store")
          .body(Body::empty())
          .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
      }
      RangeResult::Satisfiable(range_start, range_end) => {
        start = range_start;
        end = range_end;
        partial = true;
      }
      RangeResult::Ignore => {}
    }
  }
  let mut builder = Response::builder()
    .status(if partial {
      StatusCode::PARTIAL_CONTENT
    } else {
      StatusCode::OK
    })
    .header(header::CONTENT_TYPE, content_type)
    .header(header::CONTENT_LENGTH, (end - start + 1).to_string())
    .header(header::ACCEPT_RANGES, "bytes")
    .header(header::CACHE_CONTROL, "no-store");
  if partial {
    builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{length}"));
  }
  if method == Method::HEAD {
    return builder
      .body(Body::empty())
      .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
  }
  let mut file = match tokio::fs::File::open(path).await {
    Ok(file) => file,
    Err(_) => return plain(StatusCode::NOT_FOUND, "File not found."),
  };
  if start > 0 {
    if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
      return plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not seek this file.");
    }
  }
  let limited = file.take(end - start + 1);
  let body = Body::from_stream(ReaderStream::new(limited));
  builder
    .body(body)
    .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"))
}

async fn serve_stream(
  handle: &Arc<ManagedTorrent>,
  index: usize,
  length: u64,
  content_type: &str,
  method: &Method,
  headers: &HeaderMap,
) -> Response {
  if length == 0 {
    return Response::builder()
      .status(StatusCode::OK)
      .header(header::CONTENT_TYPE, content_type)
      .header(header::CONTENT_LENGTH, "0")
      .header(header::ACCEPT_RANGES, "bytes")
      .header(header::CACHE_CONTROL, "no-store")
      .body(Body::empty())
      .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
  }

  let mut start = 0u64;
  let mut end = length - 1;
  let mut partial = false;
  if let Some(range_header) = headers.get(header::RANGE).and_then(|value| value.to_str().ok()) {
    match parse_range_header(range_header, length) {
      RangeResult::Unsatisfiable => {
        return Response::builder()
          .status(StatusCode::RANGE_NOT_SATISFIABLE)
          .header(header::CONTENT_RANGE, format!("bytes */{length}"))
          .header(header::ACCEPT_RANGES, "bytes")
          .header(header::CACHE_CONTROL, "no-store")
          .body(Body::empty())
          .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
      }
      RangeResult::Satisfiable(range_start, range_end) => {
        start = range_start;
        end = range_end;
        partial = true;
      }
      RangeResult::Ignore => {}
    }
  }

  let mut builder = Response::builder()
    .status(if partial {
      StatusCode::PARTIAL_CONTENT
    } else {
      StatusCode::OK
    })
    .header(header::CONTENT_TYPE, content_type)
    .header(header::CONTENT_LENGTH, (end - start + 1).to_string())
    .header(header::ACCEPT_RANGES, "bytes")
    .header(header::CACHE_CONTROL, "no-store");
  if partial {
    builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{length}"));
  }
  if method == Method::HEAD {
    return builder
      .body(Body::empty())
      .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
  }

  let mut stream = match handle.clone().stream(index).await {
    Ok(stream) => stream,
    Err(_) => return plain(StatusCode::NOT_FOUND, "This file is not available."),
  };
  if start > 0 {
    if stream.seek(std::io::SeekFrom::Start(start)).await.is_err() {
      return plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not seek this file.");
    }
  }
  let limited = stream.take(end - start + 1);
  let body = Body::from_stream(ReaderStream::new(limited));
  builder
    .body(body)
    .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"))
}

async fn handle_transcode(
  State(state): State<Arc<AppState>>,
  Path((token, hash, index)): Path<(String, String, usize)>,
  method: Method,
  Query(query): Query<HashMap<String, String>>,
) -> Response {
  if token != state.token {
    return plain(StatusCode::NOT_FOUND, "Not found");
  }
  let entry = match state.get_entry(&hash) {
    Ok(entry) => entry,
    Err(_) => return plain(StatusCode::NOT_FOUND, "This torrent is not available."),
  };
  let exists = entry
    .handle
    .with_metadata(|metadata| metadata.file_infos.get(index).is_some())
    .unwrap_or(false);
  if !exists {
    return plain(StatusCode::NOT_FOUND, "This file is not in the torrent.");
  }
  let Some(ffmpeg_path) = state.ffmpeg.clone() else {
    return plain(StatusCode::INTERNAL_SERVER_ERROR, "Audio conversion is not available.");
  };

  if method == Method::HEAD {
    return Response::builder()
      .status(StatusCode::OK)
      .header(header::CONTENT_TYPE, "video/mp4")
      .header(header::ACCEPT_RANGES, "none")
      .header(header::CACHE_CONTROL, "no-store")
      .body(Body::empty())
      .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"));
  }

  let start = parse_start_offset(query.get("start").map(String::as_str));
  let audio_index = parse_audio_index(query.get("audio").map(String::as_str));
  let video = query.get("video").map(|value| value == "1").unwrap_or(false);
  let input = format!("{}/torrent/{}/{}", state.media_base, hash, index);
  let hardware = if video {
    state.hardware_encoder(&ffmpeg_path).await
  } else {
    None
  };
  serve_transcode(&ffmpeg_path, &input, video, start, audio_index, hardware).await
}

async fn serve_transcode(
  ffmpeg_path: &std::path::Path,
  input: &str,
  video: bool,
  start: f64,
  audio_index: usize,
  hardware: Option<ffmpeg::HardwareEncoder>,
) -> Response {
  serve_transcode_with_cache(ffmpeg_path, input, video, start, audio_index, None, hardware).await
}

async fn serve_local_transcode(
  state: &Arc<AppState>,
  ffmpeg_path: &std::path::Path,
  input: &str,
  video: bool,
  start: f64,
  audio_index: usize,
  cache_target: Option<PathBuf>,
  hardware: Option<ffmpeg::HardwareEncoder>,
) -> Response {
  serve_transcode_with_cache(
    ffmpeg_path,
    input,
    video,
    start,
    audio_index,
    cache_target.map(|target| (state.clone(), target)),
    hardware,
  )
  .await
}

struct TranscodeCache {
  state: Arc<AppState>,
  target: PathBuf,
  temp: PathBuf,
  file: tokio::fs::File,
}

fn temp_transcode_path(target: &std::path::Path) -> PathBuf {
  let stamp = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|duration| duration.as_millis())
    .unwrap_or(0);
  let mut temp = target.as_os_str().to_os_string();
  temp.push(format!(".{}.{}.tmp", std::process::id(), stamp));
  PathBuf::from(temp)
}

async fn prepare_transcode_cache(
  state: &Arc<AppState>,
  target: PathBuf,
  first: &[u8],
) -> Option<TranscodeCache> {
  {
    let mut jobs = lock(&state.transcode_jobs);
    if jobs.contains(&target) || target.exists() {
      return None;
    }
    jobs.insert(target.clone());
  }
  let temp = temp_transcode_path(&target);
  let mut file = match tokio::fs::File::create(&temp).await {
    Ok(file) => file,
    Err(error) => {
      eprintln!("[streami] could not create transcode cache: {error}");
      lock(&state.transcode_jobs).remove(&target);
      return None;
    }
  };
  if let Err(error) = file.write_all(first).await {
    eprintln!("[streami] could not write transcode cache: {error}");
    drop(file);
    let _ = tokio::fs::remove_file(&temp).await;
    lock(&state.transcode_jobs).remove(&target);
    return None;
  }
  Some(TranscodeCache {
    state: state.clone(),
    target,
    temp,
    file,
  })
}

async fn discard_transcode_cache(cache: Option<TranscodeCache>) {
  let Some(TranscodeCache {
    state,
    target,
    temp,
    file,
  }) = cache
  else {
    return;
  };
  drop(file);
  let _ = tokio::fs::remove_file(&temp).await;
  lock(&state.transcode_jobs).remove(&target);
}

async fn commit_transcode_cache(cache: Option<TranscodeCache>) {
  let Some(TranscodeCache {
    state,
    target,
    temp,
    mut file,
  }) = cache
  else {
    return;
  };
  let flush_ok = file.flush().await.is_ok();
  drop(file);
  let mut committed = false;
  if flush_ok {
    if let Some(parent) = target.parent() {
      let _ = tokio::fs::create_dir_all(parent).await;
    }
    if tokio::fs::rename(&temp, &target).await.is_ok() {
      committed = true;
    }
  }
  if !committed {
    let _ = tokio::fs::remove_file(&temp).await;
  }
  lock(&state.transcode_jobs).remove(&target);
}

struct TranscodeStart {
  child: tokio::process::Child,
  stdout: tokio::process::ChildStdout,
  stderr_task: Option<tokio::task::JoinHandle<()>>,
  first: Vec<u8>,
  count: usize,
}

async fn start_transcode(
  ffmpeg_path: &std::path::Path,
  input: &str,
  video: bool,
  start: f64,
  audio_index: usize,
  hardware: Option<&ffmpeg::HardwareEncoder>,
) -> Result<TranscodeStart, String> {
  let args = ffmpeg::transcode_args(input, video, start, audio_index, hardware);
  let mut command = Command::new(ffmpeg_path);
  command
    .args(&args)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
  let mut child = command
    .spawn()
    .map_err(|_| "Audio conversion failed.".to_string())?;
  let Some(mut stdout) = child.stdout.take() else {
    return Err("Audio conversion failed.".to_string());
  };
  let stderr_buffer = Arc::new(std::sync::Mutex::new(String::new()));
  let stderr_task = child.stderr.take().map(|mut stderr| {
    let buffer = stderr_buffer.clone();
    tokio::spawn(async move {
      let mut chunk = [0u8; 4096];
      loop {
        match stderr.read(&mut chunk).await {
          Ok(0) | Err(_) => break,
          Ok(count) => {
            let mut guard = buffer.lock().unwrap_or_else(|error| error.into_inner());
            guard.push_str(&String::from_utf8_lossy(&chunk[..count]));
            if guard.len() > 4000 {
              let drain = guard.len() - 4000;
              guard.drain(..drain);
            }
          }
        }
      }
    })
  });
  let mut first = vec![0u8; 64 * 1024];
  let first_read = tokio::time::timeout(Duration::from_secs(30), stdout.read(&mut first)).await;
  let count = match first_read {
    Ok(Ok(count)) if count > 0 => count,
    _ => {
      let _ = child.kill().await;
      if let Some(task) = stderr_task {
        let _ = task.await;
      }
      let message = stderr_buffer
        .lock()
        .map(|value| value.clone())
        .unwrap_or_default();
      return Err(if message.is_empty() {
        "Audio conversion failed.".to_string()
      } else {
        message
      });
    }
  };
  Ok(TranscodeStart {
    child,
    stdout,
    stderr_task,
    first,
    count,
  })
}

async fn serve_transcode_with_cache(
  ffmpeg_path: &std::path::Path,
  input: &str,
  video: bool,
  start: f64,
  audio_index: usize,
  cache_spec: Option<(Arc<AppState>, PathBuf)>,
  hardware: Option<ffmpeg::HardwareEncoder>,
) -> Response {
  let started = match start_transcode(
    ffmpeg_path,
    input,
    video,
    start,
    audio_index,
    hardware.as_ref(),
  )
  .await
  {
    Ok(started) => started,
    Err(error) if hardware.is_some() => {
      eprintln!("[streami] hardware transcode failed, falling back to software: {error}");
      match start_transcode(ffmpeg_path, input, video, start, audio_index, None).await {
        Ok(started) => started,
        Err(error) => return plain(StatusCode::INTERNAL_SERVER_ERROR, error.as_str()),
      }
    }
    Err(error) => return plain(StatusCode::INTERNAL_SERVER_ERROR, error.as_str()),
  };
  let TranscodeStart {
    mut child,
    mut stdout,
    stderr_task,
    first,
    count,
  } = started;

  let cache = match cache_spec {
    Some((state, target)) => prepare_transcode_cache(&state, target, &first[..count]).await,
    None => None,
  };
  let first = Bytes::copy_from_slice(&first[..count]);
  let (sender, receiver) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
  tokio::spawn(async move {
    let mut cache = cache;
    if sender.send(Ok(first)).await.is_err() {
      let _ = child.kill().await;
      discard_transcode_cache(cache).await;
      if let Some(task) = stderr_task {
        let _ = task.await;
      }
      return;
    }
    let mut buffer = vec![0u8; 64 * 1024];
    let mut aborted = false;
    loop {
      match stdout.read(&mut buffer).await {
        Ok(0) => break,
        Ok(count) => {
          let mut cache_failed = false;
          if let Some(cache_ref) = cache.as_mut() {
            if cache_ref.file.write_all(&buffer[..count]).await.is_err() {
              cache_failed = true;
            }
          }
          if cache_failed {
            discard_transcode_cache(cache.take()).await;
          }
          if sender
            .send(Ok(Bytes::copy_from_slice(&buffer[..count])))
            .await
            .is_err()
          {
            aborted = true;
            break;
          }
        }
        Err(error) => {
          let _ = sender.send(Err(error)).await;
          aborted = true;
          break;
        }
      }
    }
    if aborted {
      let _ = child.kill().await;
      discard_transcode_cache(cache).await;
    } else {
      let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
      match status {
        Ok(Ok(status)) if status.success() => commit_transcode_cache(cache).await,
        _ => {
          let _ = child.kill().await;
          discard_transcode_cache(cache).await;
        }
      }
    }
    if let Some(task) = stderr_task {
      let _ = task.await;
    }
  });

  let body = Body::from_stream(ReceiverStream::new(receiver));
  Response::builder()
    .status(StatusCode::OK)
    .header(header::CONTENT_TYPE, "video/mp4")
    .header(header::ACCEPT_RANGES, "none")
    .header(header::CACHE_CONTROL, "no-store")
    .body(body)
    .unwrap_or_else(|_| plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not build response"))
}

enum RangeResult {
  Ignore,
  Unsatisfiable,
  Satisfiable(u64, u64),
}

fn parse_range_header(header: &str, size: u64) -> RangeResult {
  let value = header.trim();
  let Some(rest) = value.strip_prefix("bytes=") else {
    return RangeResult::Ignore;
  };
  if rest.contains(',') {
    return RangeResult::Ignore;
  }
  let Some((raw_start, raw_end)) = rest.split_once('-') else {
    return RangeResult::Ignore;
  };
  if raw_start.is_empty() && raw_end.is_empty() {
    return RangeResult::Ignore;
  }
  if raw_start.is_empty() {
    let Ok(suffix) = raw_end.parse::<u64>() else {
      return RangeResult::Ignore;
    };
    if suffix == 0 || size == 0 {
      return RangeResult::Unsatisfiable;
    }
    let start = size.saturating_sub(suffix);
    return RangeResult::Satisfiable(start, size - 1);
  }
  let Ok(start) = raw_start.parse::<u64>() else {
    return RangeResult::Ignore;
  };
  let end = if raw_end.is_empty() {
    size.saturating_sub(1)
  } else {
    match raw_end.parse::<u64>() {
      Ok(value) => value.min(size.saturating_sub(1)),
      Err(_) => return RangeResult::Ignore,
    }
  };
  if start >= size || start > end {
    return RangeResult::Unsatisfiable;
  }
  RangeResult::Satisfiable(start, end)
}

fn parse_start_offset(value: Option<&str>) -> f64 {
  let Some(value) = value else {
    return 0.0;
  };
  match value.parse::<f64>() {
    Ok(start) if start.is_finite() && start > 0.0 => start.min(24.0 * 60.0 * 60.0),
    _ => 0.0,
  }
}

fn parse_audio_index(value: Option<&str>) -> usize {
  let Some(value) = value else {
    return 0;
  };
  match value.parse::<usize>() {
    Ok(index) => index.min(63),
    Err(_) => 0,
  }
}

fn plain(status: StatusCode, message: &str) -> Response {
  Response::builder()
    .status(status)
    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
    .body(Body::from(message.to_string()))
    .unwrap_or_else(|_| Response::new(Body::empty()))
}
