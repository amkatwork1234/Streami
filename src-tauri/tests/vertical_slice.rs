use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use axum::body::Body;
use axum::extract::State;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use librqbit::spawn_utils::BlockingSpawner;
use librqbit::{
  create_torrent, AddTorrent, AddTorrentOptions, AddTorrentResponse, CreateTorrentOptions,
  ListenerMode, ListenerOptions, Session, SessionOptions,
};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

use streami_lib::ffmpeg;
use streami_lib::media;
use streami_lib::state::AppState;

async fn run_ffmpeg(ffmpeg_path: &Path, args: &[&str]) -> anyhow::Result<()> {
  let status = tokio::process::Command::new(ffmpeg_path)
    .args(args)
    .status()
    .await
    .context("spawn ffmpeg")?;
  if !status.success() {
    bail!("ffmpeg failed with {status}");
  }
  Ok(())
}

async fn announce(State(port): State<Arc<AtomicU16>>) -> Response {
  let port = port.load(Ordering::Relaxed);
  let mut body = b"d8:intervali60e5:peers6:".to_vec();
  body.extend_from_slice(&[127, 0, 0, 1, (port >> 8) as u8, (port & 0xff) as u8]);
  body.push(b'e');
  Response::builder()
    .status(200)
    .header("Content-Type", "text/plain")
    .body(Body::from(body))
    .unwrap()
}

async fn http_request(port: u16, path: &str, extra_headers: &str) -> anyhow::Result<(String, Vec<u8>)> {
  let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
  let request = format!(
    "GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n{extra_headers}\r\n"
  );
  stream.write_all(request.as_bytes()).await?;
  let mut response = Vec::new();
  tokio::time::timeout(Duration::from_secs(30), stream.read_to_end(&mut response))
    .await
    .map_err(|_| anyhow!("timed out reading response"))??;
  let split = response
    .windows(4)
    .position(|window| window == b"\r\n\r\n")
    .ok_or_else(|| anyhow!("response has no header terminator"))?;
  let head = String::from_utf8_lossy(&response[..split]).to_string();
  let mut body = response[split + 4..].to_vec();
  if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
    body = decode_chunked(&body);
  }
  Ok((head, body))
}

fn decode_chunked(body: &[u8]) -> Vec<u8> {
  let mut output = Vec::new();
  let mut index = 0;
  while index < body.len() {
    let Some(line_end) = body[index..].windows(2).position(|window| window == b"\r\n").map(|offset| index + offset) else {
      break;
    };
    let line = String::from_utf8_lossy(&body[index..line_end]);
    let size_text = line.split(';').next().unwrap_or("").trim();
    let Ok(size) = usize::from_str_radix(size_text, 16) else {
      break;
    };
    index = line_end + 2;
    if size == 0 {
      break;
    }
    let end = (index + size).min(body.len());
    output.extend_from_slice(&body[index..end]);
    index = end + 2;
  }
  output
}

async fn add_seed_torrent(
  seeder: &Arc<Session>,
  torrent: &librqbit::CreateTorrentResult,
) -> anyhow::Result<()> {
  let handle = match seeder
    .add_torrent(
      AddTorrent::from_bytes(torrent.as_bytes()?),
      Some(AddTorrentOptions {
        overwrite: true,
        ..Default::default()
      }),
    )
    .await?
  {
    AddTorrentResponse::Added(_, handle) | AddTorrentResponse::AlreadyManaged(_, handle) => handle,
    AddTorrentResponse::ListOnly(_) => bail!("unexpected list-only response"),
  };
  handle.wait_until_initialized().await?;
  let _ = tokio::time::timeout(Duration::from_secs(10), handle.wait_until_completed()).await;
  Ok(())
}

#[test]
fn failed_probe_assumes_direct_play_for_mp4_and_webm() {
  assert!(!ffmpeg::needs_audio_conversion(None, "movie.mp4"));
  assert!(!ffmpeg::needs_audio_conversion(None, "movie.m4v"));
  assert!(!ffmpeg::needs_audio_conversion(None, "movie.webm"));
  assert!(ffmpeg::needs_audio_conversion(None, "movie.mkv"));
  assert!(ffmpeg::needs_audio_conversion(None, "movie.avi"));
  assert!(!ffmpeg::needs_local_transcode(None, "movie.mp4"));
  assert!(ffmpeg::needs_local_transcode(None, "movie.mkv"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn vertical_slice_add_magnet_stream_probe_transcode() -> anyhow::Result<()> {
  let root = std::env::temp_dir().join(format!("streami-rust-test-{}", Uuid::new_v4()));
  let seed_dir = root.join("seed");
  let data_dir = root.join("data");
  let download_dir = root.join("downloads");
  std::fs::create_dir_all(&seed_dir)?;
  std::fs::create_dir_all(&data_dir)?;
  std::fs::create_dir_all(&download_dir)?;

  let ffmpeg_path = ffmpeg::resolve_ffmpeg_path(None).ok_or_else(|| anyhow!("ffmpeg not found"))?;
  let sample_mp4 = seed_dir.join("sample.mp4");
  let sample_mkv = seed_dir.join("sample.mkv");
  run_ffmpeg(
    &ffmpeg_path,
    &[
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc=size=160x120:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "64k", "-shortest",
      sample_mp4.to_str().unwrap(),
    ],
  )
  .await?;
  run_ffmpeg(
    &ffmpeg_path,
    &[
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc=size=160x120:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "ac3", "-b:a", "192k", "-shortest",
      sample_mkv.to_str().unwrap(),
    ],
  )
  .await?;

  let probe = ffmpeg::probe(&ffmpeg_path, sample_mp4.to_str().unwrap(), Duration::from_secs(10))
    .await
    .ok_or_else(|| anyhow!("probe failed"))?;
  assert_eq!(probe.video_codec.as_deref(), Some("h264"));
  assert_eq!(probe.audio_codec.as_deref(), Some("aac"));
  assert!(probe.duration.unwrap_or(0.0) > 1.0);

  let tracker_port = Arc::new(AtomicU16::new(0));
  let tracker_listener = TcpListener::bind("127.0.0.1:0").await?;
  let tracker_addr = tracker_listener.local_addr()?;
  let tracker_router = Router::new()
    .route("/announce", get(announce))
    .with_state(tracker_port.clone());
  tokio::spawn(async move {
    let _ = axum::serve(tracker_listener, tracker_router).await;
  });
  let tracker_url = format!("http://127.0.0.1:{}/announce", tracker_addr.port());

  let mp4_torrent = create_torrent(
    &sample_mp4,
    CreateTorrentOptions {
      trackers: vec![tracker_url.clone()],
      piece_length: Some(32 * 1024),
      ..Default::default()
    },
    &BlockingSpawner::new(1),
  )
  .await?;
  let mkv_torrent = create_torrent(
    &sample_mkv,
    CreateTorrentOptions {
      trackers: vec![tracker_url.clone()],
      piece_length: Some(32 * 1024),
      ..Default::default()
    },
    &BlockingSpawner::new(1),
  )
  .await?;

  let seeder = Session::new_with_opts(
    seed_dir.clone(),
    SessionOptions {
      dht: None,
      disable_trackers: true,
      listen: Some(ListenerOptions {
        mode: ListenerMode::TcpOnly,
        listen_addr: "127.0.0.1:0".parse()?,
        ..Default::default()
      }),
      ..Default::default()
    },
  )
  .await?;
  add_seed_torrent(&seeder, &mp4_torrent).await?;
  add_seed_torrent(&seeder, &mkv_torrent).await?;
  let seeder_addr = seeder.listen_addr().ok_or_else(|| anyhow!("seeder has no listen address"))?;
  tracker_port.store(seeder_addr.port(), Ordering::Relaxed);

  let media_listener = TcpListener::bind("127.0.0.1:0").await?;
  let media_port = media_listener.local_addr()?.port();
  let token = "testtoken".to_string();
  let media_base = format!("http://127.0.0.1:{media_port}/{token}");
  let state = Arc::new(AppState::new(
    None,
    data_dir.clone(),
    download_dir.clone(),
    token,
    media_base.clone(),
    Some(ffmpeg_path.clone()),
  ));
  let media_router = media::router(state.clone());
  tokio::spawn(async move {
    let _ = axum::serve(media_listener, media_router).await;
  });

  let mp4_hash = mp4_torrent.info_hash().as_string();
  let mp4_magnet = format!("magnet:?xt=urn:btih:{mp4_hash}&tr={tracker_url}");
  let (added_hash, existing) = state.add_magnet(&mp4_magnet, None).await?;
  assert_eq!(added_hash, mp4_hash);
  assert!(!existing);

  let snapshot = state.snapshot();
  let torrents = snapshot["torrents"].as_array().unwrap();
  assert_eq!(torrents.len(), 1);
  let torrent = &torrents[0];
  assert_eq!(torrent["ready"], true);
  assert_eq!(torrent["status"], "ready");
  let files = torrent["files"].as_array().unwrap();
  assert_eq!(files.len(), 1);
  assert_eq!(files[0]["name"], "sample.mp4");
  assert_eq!(files[0]["canStream"], true);

  let files_result = state.torrent_files(&mp4_hash)?;
  assert_eq!(files_result["filesTotal"], 1);

  let stream = state.stream_file(&mp4_hash, 0, None).await?;
  assert_eq!(stream["transcode"], false);
  let stream_url = stream["url"].as_str().unwrap();
  let stream_path = stream_url
    .strip_prefix(&format!("http://127.0.0.1:{media_port}"))
    .ok_or_else(|| anyhow!("unexpected stream url {stream_url}"))?;
  let original = std::fs::read(&sample_mp4)?;

  let (head, body) = http_request(media_port, stream_path, "Range: bytes=0-99\r\n").await?;
  assert!(head.starts_with("HTTP/1.1 206"), "range head: {head}");
  assert!(head.to_ascii_lowercase().contains("content-range: bytes 0-99/"), "range head: {head}");
  assert_eq!(body.len(), 100);
  assert_eq!(body, original[..100]);

  let (head, body) = http_request(media_port, stream_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "full head: {head}");
  assert_eq!(body.len(), original.len());

  let (head, _) = http_request(media_port, stream_path, "Range: bytes=999999-\r\n").await?;
  assert!(head.starts_with("HTTP/1.1 416"), "416 head: {head}");

  let progress = state.set_playback_progress(
    &json!({ "kind": "torrent", "infoHash": mp4_hash, "fileIndex": 0 }),
    12.0,
    Some(120.0),
    true,
  );
  assert_eq!(progress["saved"], true);
  let snapshot = state.snapshot();
  assert_eq!(snapshot["torrents"][0]["files"][0]["playback"]["position"], 12.0);

  let mkv_hash = mkv_torrent.info_hash().as_string();
  let mkv_magnet = format!("magnet:?xt=urn:btih:{mkv_hash}&tr={tracker_url}");
  let (added_hash, existing) = state.add_magnet(&mkv_magnet, None).await?;
  assert_eq!(added_hash, mkv_hash);
  assert!(!existing);
  let mkv_stream = state.stream_file(&mkv_hash, 0, None).await?;
  assert_eq!(mkv_stream["transcode"], true);
  assert_eq!(mkv_stream["videoTranscode"], false);
  let transcode_url = mkv_stream["url"].as_str().unwrap();
  assert!(transcode_url.contains("/transcode/torrent/"), "url: {transcode_url}");
  let transcode_path = transcode_url
    .strip_prefix(&format!("http://127.0.0.1:{media_port}"))
    .ok_or_else(|| anyhow!("unexpected transcode url {transcode_url}"))?;
  let (head, body) = http_request(media_port, transcode_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "transcode head: {head}");
  assert!(head.to_ascii_lowercase().contains("content-type: video/mp4"), "transcode head: {head}");
  assert!(body.len() > 1000, "transcode body too small: {}", body.len());
  assert_eq!(&body[4..8], b"ftyp", "transcoded body is not an MP4");

  let seek_path = format!("{transcode_path}?start=1");
  let (head, body) = http_request(media_port, &seek_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "seek head: {head}");
  assert!(body.len() > 1000, "seek body too small: {}", body.len());

  state.remove_torrent(&mp4_hash).await?;
  let snapshot = state.snapshot();
  assert_eq!(snapshot["torrents"].as_array().unwrap().len(), 1);

  drop(state);
  drop(seeder);
  let _ = std::fs::remove_dir_all(&root);
  Ok(())
}
