use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use librqbit::ManagedTorrent;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::io::ReaderStream;

use crate::ffmpeg;
use crate::library;
use crate::state::AppState;

pub fn router(state: Arc<AppState>) -> Router {
  Router::new()
    .route("/{token}/torrent/{hash}/{index}", get(handle_torrent))
    .route("/{token}/transcode/torrent/{hash}/{index}", get(handle_transcode))
    .route("/{token}/local/{id}", get(handle_local))
    .route("/{token}/poster/{id}", get(handle_poster))
    .with_state(state)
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
      return serve_transcode(&ffmpeg_path, &input, video_transcode, start, audio_index).await;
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
  serve_transcode(&ffmpeg_path, &input, video, start, audio_index).await
}

async fn serve_transcode(
  ffmpeg_path: &std::path::Path,
  input: &str,
  video: bool,
  start: f64,
  audio_index: usize,
) -> Response {
  let args = ffmpeg::transcode_args(input, video, start, audio_index);

  let mut command = Command::new(ffmpeg_path);
  command
    .args(&args)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
  let mut child = match command.spawn() {
    Ok(child) => child,
    Err(_) => return plain(StatusCode::INTERNAL_SERVER_ERROR, "Audio conversion failed."),
  };
  let Some(mut stdout) = child.stdout.take() else {
    return plain(StatusCode::INTERNAL_SERVER_ERROR, "Audio conversion failed.");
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
    Ok(Ok(count)) => count,
    _ => {
      let _ = child.kill().await;
      if let Some(task) = stderr_task {
        let _ = task.await;
      }
      let message = stderr_buffer
        .lock()
        .map(|value| value.clone())
        .unwrap_or_default();
      return plain(
        StatusCode::INTERNAL_SERVER_ERROR,
        if message.is_empty() {
          "Audio conversion failed."
        } else {
          message.as_str()
        },
      );
    }
  };
  if count == 0 {
    let _ = child.kill().await;
    if let Some(task) = stderr_task {
      let _ = task.await;
    }
    let message = stderr_buffer
      .lock()
      .map(|value| value.clone())
      .unwrap_or_default();
    return plain(
      StatusCode::INTERNAL_SERVER_ERROR,
      if message.is_empty() {
        "Audio conversion failed."
      } else {
        message.as_str()
      },
    );
  }

  let first = Bytes::copy_from_slice(&first[..count]);
  let (sender, receiver) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
  tokio::spawn(async move {
    if sender.send(Ok(first)).await.is_err() {
      let _ = child.kill().await;
      return;
    }
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
      match stdout.read(&mut buffer).await {
        Ok(0) => break,
        Ok(count) => {
          if sender.send(Ok(Bytes::copy_from_slice(&buffer[..count]))).await.is_err() {
            break;
          }
        }
        Err(error) => {
          let _ = sender.send(Err(error)).await;
          break;
        }
      }
    }
    let _ = child.kill().await;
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
