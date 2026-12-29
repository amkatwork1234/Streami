use std::num::NonZeroU32;
use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context};
use axum::body::Body;
use axum::extract::State;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use librqbit::limits::LimitsConfig;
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
use streami_lib::library::PersistedState;
use streami_lib::media;
use streami_lib::state::{AppState, CacheClearOptions, Entity, LibraryMediaOptions};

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

async fn http_request_method(
  port: u16,
  method: &str,
  path: &str,
  extra_headers: &str,
) -> anyhow::Result<(String, Vec<u8>)> {
  let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
  let request = format!(
    "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n{extra_headers}\r\n"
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

async fn http_request(port: u16, path: &str, extra_headers: &str) -> anyhow::Result<(String, Vec<u8>)> {
  http_request_method(port, "GET", path, extra_headers).await
}

fn decode_chunked(body: &[u8]) -> Vec<u8> {
  let mut output = Vec::new();
  let mut index = 0;
  while index < body.len() {
    let Some(line_end) = body[index..]
      .windows(2)
      .position(|window| window == b"\r\n")
      .map(|offset| index + offset)
    else {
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
  upload_bps: Option<u32>,
) -> anyhow::Result<()> {
  let handle = match seeder
    .add_torrent(
      AddTorrent::from_bytes(torrent.as_bytes()?),
      Some(AddTorrentOptions {
        overwrite: true,
        ratelimits: LimitsConfig {
          upload_bps: upload_bps.and_then(NonZeroU32::new),
          download_bps: None,
        },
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

fn write_blob(path: &Path, size: usize) -> anyhow::Result<()> {
  let mut data = vec![0u8; size];
  let mut state = 0x1234_5678u32;
  for byte in &mut data {
    state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
    *byte = (state >> 24) as u8;
  }
  std::fs::write(path, data)?;
  Ok(())
}

struct TestEnv {
  root: std::path::PathBuf,
  seed_dir: std::path::PathBuf,
  data_dir: std::path::PathBuf,
  download_dir: std::path::PathBuf,
  tracker_url: String,
  seeder: Arc<Session>,
  media_port: u16,
  media_base: String,
  state: Arc<AppState>,
  ffmpeg_path: std::path::PathBuf,
}

impl TestEnv {
  async fn new() -> anyhow::Result<Self> {
    let root = std::env::temp_dir().join(format!("streami-library-test-{}", Uuid::new_v4()));
    let seed_dir = root.join("seed");
    let data_dir = root.join("data");
    let download_dir = root.join("downloads");
    std::fs::create_dir_all(&seed_dir)?;
    std::fs::create_dir_all(&data_dir)?;
    std::fs::create_dir_all(&download_dir)?;
    let ffmpeg_path = ffmpeg::resolve_ffmpeg_path(None).ok_or_else(|| anyhow!("ffmpeg not found"))?;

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
    let seeder_addr = seeder
      .listen_addr()
      .ok_or_else(|| anyhow!("seeder has no listen address"))?;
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

    Ok(Self {
      root,
      seed_dir,
      data_dir,
      download_dir,
      tracker_url,
      seeder,
      media_port,
      media_base,
      state,
      ffmpeg_path,
    })
  }

  async fn make_sample_mp4(&self, path: &Path) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
      std::fs::create_dir_all(parent)?;
    }
    run_ffmpeg(
      &self.ffmpeg_path,
      &[
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=160x120:rate=24",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=44100",
        "-t",
        "2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        "-shortest",
        path.to_str().unwrap(),
      ],
    )
    .await
  }

  async fn create_and_seed(&self, path: &Path, upload_bps: Option<u32>) -> anyhow::Result<librqbit::CreateTorrentResult> {
    let torrent = create_torrent(
      path,
      CreateTorrentOptions {
        trackers: vec![self.tracker_url.clone()],
        piece_length: Some(32 * 1024),
        ..Default::default()
      },
      &BlockingSpawner::new(1),
    )
    .await?;
    add_seed_torrent(&self.seeder, &torrent, upload_bps).await?;
    Ok(torrent)
  }

  fn magnet(&self, torrent: &librqbit::CreateTorrentResult) -> String {
    format!(
      "magnet:?xt=urn:btih:{}&tr={}",
      torrent.info_hash().as_string(),
      self.tracker_url
    )
  }

  async fn wait_for_library(&self, count: usize) -> anyhow::Result<Vec<serde_json::Value>> {
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
      self.state.pump_downloads().await;
      self.state.check_downloads().await;
      let snapshot = self.state.snapshot();
      let library = snapshot["library"].as_array().cloned().unwrap_or_default();
      if library.len() >= count {
        return Ok(library);
      }
      if Instant::now() > deadline {
        bail!(
          "timed out waiting for {count} library entries; snapshot: {}",
          snapshot
        );
      }
      tokio::time::sleep(Duration::from_millis(100)).await;
    }
  }
}

impl Drop for TestEnv {
  fn drop(&mut self) {
    let _ = std::fs::remove_dir_all(&self.root);
  }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn library_downloads_local_media_poster_and_progress() -> anyhow::Result<()> {
  let env = TestEnv::new().await?;
  let pack_dir = env.seed_dir.join("pack");
  let episode_one = pack_dir.join("Show.S01E01.mp4");
  let episode_two = pack_dir.join("Show.S01E02.mp4");
  env.make_sample_mp4(&episode_one).await?;
  std::fs::copy(&episode_one, &episode_two)?;
  let original = std::fs::read(&episode_one)?;

  let torrent = env.create_and_seed(&pack_dir, None).await?;
  let hash = torrent.info_hash().as_string();
  let entity = Entity {
    id: "tt1234567".to_string(),
    kind: "series".to_string(),
    title: Some("Test Show".to_string()),
    poster: None,
  };
  let (added_hash, existing) = env.state.add_magnet(&env.magnet(&torrent), Some(entity)).await?;
  assert_eq!(added_hash, hash);
  assert!(!existing);

  let snapshot = env.state.snapshot();
  let torrent_snapshot = &snapshot["torrents"][0];
  assert_eq!(torrent_snapshot["ready"], true);
  let torrent_files = torrent_snapshot["files"].as_array().unwrap();
  assert_eq!(torrent_files.len(), 2);
  let mut paths: Vec<&str> = torrent_files
    .iter()
    .filter_map(|file| file["path"].as_str())
    .collect();
  paths.sort();
  assert_eq!(paths, vec!["pack/Show.S01E01.mp4", "pack/Show.S01E02.mp4"]);
  let episode_one_index = torrent_files
    .iter()
    .find(|file| file["name"] == "Show.S01E01.mp4")
    .and_then(|file| file["index"].as_u64())
    .ok_or_else(|| anyhow!("episode one index missing"))?;

  let result = env.state.download_files(&hash, vec![0, 1]).await?;
  assert_eq!(result["status"], "downloading");
  assert_eq!(result["fileIndices"], json!([0, 1]));

  let library = env.wait_for_library(2).await?;
  assert_eq!(library.len(), 2);
  let snapshot = env.state.snapshot();
  assert!(snapshot["torrents"].as_array().unwrap().is_empty());

  let mut entries = library.clone();
  entries.sort_by_key(|entry| entry["episode"].as_u64().unwrap_or(0));
  assert_eq!(entries[0]["id"], format!("{hash}:{episode_one_index}"));
  assert_eq!(entries[0]["title"], "Test Show S01E01");
  assert_eq!(entries[0]["fileName"], "Test Show S01E01.mp4");
  assert_eq!(entries[0]["relativePath"], "pack/Test Show S01E01.mp4");
  assert_eq!(entries[0]["season"], 1);
  assert_eq!(entries[0]["episode"], 1);
  assert_eq!(entries[0]["entityId"], "tt1234567");
  assert_eq!(entries[0]["entityType"], "series");
  assert_eq!(entries[0]["entityTitle"], "Test Show");
  assert_eq!(entries[0]["mediaType"], "video");
  assert_eq!(entries[0]["exists"], true);
  assert_eq!(entries[0]["canPlay"], true);
  assert!(entries[0]["url"].as_str().unwrap().contains("/local/"));
  assert_eq!(entries[1]["fileName"], "Test Show S01E02.mp4");
  assert_eq!(entries[1]["relativePath"], "pack/Test Show S01E02.mp4");
  assert_eq!(entries[1]["episode"], 2);
  assert!(env.download_dir.join("pack/Test Show S01E01.mp4").is_file());
  assert!(env.download_dir.join("pack/Test Show S01E02.mp4").is_file());

  let persisted = PersistedState::load(&env.data_dir);
  assert_eq!(persisted.library.len(), 2);
  assert!(persisted.downloads.is_empty());
  assert!(persisted.stream_progress.is_empty());

  let entry_id = entries[0]["id"].as_str().unwrap().to_string();
  let local_url = entries[0]["url"].as_str().unwrap();
  let local_path = local_url
    .strip_prefix(&format!("http://127.0.0.1:{}", env.media_port))
    .ok_or_else(|| anyhow!("unexpected local url {local_url}"))?;
  let (head, body) = http_request(env.media_port, local_path, "Range: bytes=0-99\r\n").await?;
  assert!(head.starts_with("HTTP/1.1 206"), "range head: {head}");
  assert!(head.to_ascii_lowercase().contains("content-range: bytes 0-99/"));
  assert_eq!(body, original[..100]);
  let (head, body) = http_request(env.media_port, local_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "full head: {head}");
  assert_eq!(body.len(), original.len());
  let (head, _) = http_request_method(env.media_port, "HEAD", local_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
  assert!(head
    .to_ascii_lowercase()
    .contains(&format!("content-length: {}", original.len())));
  let (head, _) = http_request(env.media_port, local_path, "Range: bytes=999999-\r\n").await?;
  assert!(head.starts_with("HTTP/1.1 416"), "416 head: {head}");

  let poster_bytes = b"\xff\xd8\xff\xe0fake-jpeg".to_vec();
  std::fs::create_dir_all(env.download_dir.join(".streami/posters"))?;
  std::fs::write(env.download_dir.join(".streami/posters/tt1234567.jpg"), &poster_bytes)?;
  {
    let mut state = env.state.state.lock().unwrap();
    let entry = state
      .library
      .iter_mut()
      .find(|entry| entry.id == entry_id)
      .ok_or_else(|| anyhow!("entry missing"))?;
    entry.poster_path = Some(".streami/posters/tt1234567.jpg".to_string());
  }
  env.state.save_state();
  let snapshot = env.state.snapshot();
  let poster_url = snapshot["library"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == entry_id)
    .and_then(|entry| entry["posterUrl"].as_str())
    .ok_or_else(|| anyhow!("poster url missing"))?
    .to_string();
  assert!(poster_url.starts_with(&format!("{}/poster/", env.media_base)));
  let poster_path = poster_url
    .strip_prefix(&format!("http://127.0.0.1:{}", env.media_port))
    .ok_or_else(|| anyhow!("unexpected poster url {poster_url}"))?;
  let (head, body) = http_request(env.media_port, poster_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "poster head: {head}");
  assert_eq!(body, poster_bytes);

  let info = env.state.get_library_media_info(&entry_id, None).await?;
  assert_eq!(info["transcode"], false);
  assert!(info["duration"].as_f64().unwrap_or(0.0) > 1.0);
  assert_eq!(info["audios"].as_array().unwrap().len(), 1);
  assert_eq!(info["progress"], 0.0);

  let progress = env.state.set_playback_progress(
    &json!({ "kind": "library", "id": entry_id }),
    12.0,
    Some(120.0),
    true,
  );
  assert_eq!(progress["saved"], true);
  let snapshot = env.state.snapshot();
  let entry = snapshot["library"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == entry_id)
    .unwrap();
  assert_eq!(entry["progress"], 12.0);
  assert_eq!(entry["duration"], 120.0);
  assert!(entry["lastPlayedAt"].as_str().is_some());
  let persisted = PersistedState::load(&env.data_dir);
  let stored = persisted
    .library
    .iter()
    .find(|entry| entry.id == entry_id)
    .unwrap();
  assert_eq!(stored.progress, Some(12.0));
  let info = env.state.get_library_media_info(&entry_id, None).await?;
  assert_eq!(info["progress"], 12.0);

  let cleared = env.state.set_playback_progress(
    &json!({ "kind": "library", "id": entry_id }),
    118.0,
    Some(120.0),
    true,
  );
  assert_eq!(cleared["saved"], false);
  let snapshot = env.state.snapshot();
  let entry = snapshot["library"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == entry_id)
    .unwrap();
  assert!(entry["progress"].is_null());

  let deleted = env.state.delete_library_item(&entry_id).await?;
  assert_eq!(deleted["deletedFile"], true);
  assert!(!env.download_dir.join("pack/Test Show S01E01.mp4").exists());
  assert_eq!(env.state.snapshot()["library"].as_array().unwrap().len(), 1);

  let local_dir = env.root.join("local");
  std::fs::create_dir_all(&local_dir)?;
  let local_file = local_dir.join("My.Local.Video.mp4");
  std::fs::copy(&episode_two, &local_file)?;
  let added = env.state.add_local_video(local_file.to_str().unwrap())?;
  assert_eq!(added["existing"], false);
  assert_eq!(added["title"], "My Local Video");
  let local_id = added["id"].as_str().unwrap().to_string();
  assert!(local_id.starts_with("local:"));
  let snapshot = env.state.snapshot();
  let local_entry = snapshot["library"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == local_id)
    .cloned()
    .ok_or_else(|| anyhow!("local entry missing"))?;
  assert_eq!(local_entry["source"], "local");
  assert_eq!(local_entry["exists"], true);
  assert_eq!(local_entry["canPlay"], true);
  let local_url = local_entry["url"].as_str().unwrap();
  let local_path = local_url
    .strip_prefix(&format!("http://127.0.0.1:{}", env.media_port))
    .ok_or_else(|| anyhow!("unexpected local url {local_url}"))?;
  let (head, body) = http_request(env.media_port, local_path, "Range: bytes=0-49\r\n").await?;
  assert!(head.starts_with("HTTP/1.1 206"), "local range head: {head}");
  assert_eq!(body.len(), 50);
  let info = env.state.get_library_media_info(&local_id, None).await?;
  assert_eq!(info["transcode"], false);
  let deleted = env.state.delete_library_item(&local_id).await?;
  assert_eq!(deleted["deletedFile"], false);
  assert!(local_file.is_file());
  assert_eq!(env.state.snapshot()["library"].as_array().unwrap().len(), 1);

  let local_mkv = local_dir.join("Local.Transcode.mkv");
  run_ffmpeg(
    &env.ffmpeg_path,
    &[
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=160x120:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=44100",
      "-t",
      "2",
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-map",
      "2:a:0",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "ac3",
      "-b:a",
      "192k",
      "-shortest",
      local_mkv.to_str().unwrap(),
    ],
  )
  .await?;
  let added = env.state.add_local_video(local_mkv.to_str().unwrap())?;
  let mkv_id = added["id"].as_str().unwrap().to_string();
  let info = env.state.get_library_media_info(&mkv_id, None).await?;
  assert_eq!(info["transcode"], true);
  assert_eq!(info["audios"].as_array().unwrap().len(), 2);
  let info = env
    .state
    .get_library_media_info(
      &mkv_id,
      Some(LibraryMediaOptions {
        audio_index: Some(1),
      }),
    )
    .await?;
  assert_eq!(info["transcode"], true);
  assert_eq!(info["audioIndex"], 1);
  let snapshot = env.state.snapshot();
  let mkv_entry = snapshot["library"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == mkv_id)
    .cloned()
    .ok_or_else(|| anyhow!("mkv entry missing"))?;
  let mkv_url = mkv_entry["url"].as_str().unwrap();
  let mkv_path = mkv_url
    .strip_prefix(&format!("http://127.0.0.1:{}", env.media_port))
    .ok_or_else(|| anyhow!("unexpected local url {mkv_url}"))?;
  let (head, body) = http_request(env.media_port, mkv_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "mkv transcode head: {head}");
  assert!(head.to_ascii_lowercase().contains("content-type: video/mp4"));
  assert!(body.len() > 1000, "mkv transcode body too small: {}", body.len());
  assert_eq!(&body[4..8], b"ftyp", "transcoded local body is not an MP4");

  let transcode_dir = env.data_dir.join("transcodes");
  let cache_files = || -> Vec<std::path::PathBuf> {
    std::fs::read_dir(&transcode_dir)
      .map(|entries| {
        entries
          .flatten()
          .map(|entry| entry.path())
          .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("mp4"))
          .collect()
      })
      .unwrap_or_default()
  };
  let cached_files = cache_files();
  assert_eq!(cached_files.len(), 1, "cache files: {cached_files:?}");
  let cached_path = cached_files[0].clone();
  assert_eq!(std::fs::read(&cached_path)?, body);
  assert!(!std::fs::read_dir(&transcode_dir)?
    .flatten()
    .any(|entry| entry.file_name().to_string_lossy().ends_with(".tmp")));
  let info = env.state.get_cache_info().await;
  assert_eq!(info["transcode"]["files"], 1);
  assert!(info["transcode"]["bytes"].as_u64().unwrap_or(0) >= body.len() as u64);

  let (head, cached_body) = http_request(env.media_port, mkv_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "cached head: {head}");
  assert!(head.to_ascii_lowercase().contains("accept-ranges: bytes"));
  assert_eq!(cached_body, body);
  let (head, range_body) = http_request(env.media_port, mkv_path, "Range: bytes=0-99\r\n").await?;
  assert!(head.starts_with("HTTP/1.1 206"), "cached range head: {head}");
  assert!(head
    .to_ascii_lowercase()
    .contains(&format!("content-range: bytes 0-99/{}", body.len())));
  assert_eq!(range_body, body[..100]);
  let (head, _) = http_request_method(env.media_port, "HEAD", mkv_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "cached HEAD: {head}");
  assert!(head
    .to_ascii_lowercase()
    .contains(&format!("content-length: {}", body.len())));

  let original_mkv = std::fs::read(&local_mkv)?;
  tokio::time::sleep(Duration::from_millis(20)).await;
  std::fs::write(&local_mkv, &original_mkv)?;
  let (head, refreshed_body) = http_request(env.media_port, mkv_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "refreshed head: {head}");
  assert!(refreshed_body.len() > 1000);
  let cached_files = cache_files();
  assert_eq!(cached_files.len(), 2, "cache files: {cached_files:?}");
  assert!(cached_files.iter().any(|path| path != &cached_path));

  let (head, body) = http_request(env.media_port, &format!("{mkv_path}?start=1"), "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "mkv seek head: {head}");
  assert!(body.len() > 1000, "mkv seek body too small: {}", body.len());
  assert_eq!(cache_files().len(), 2);
  assert!(!std::fs::read_dir(&transcode_dir)?
    .flatten()
    .any(|entry| entry.file_name().to_string_lossy().ends_with(".tmp")));

  let (head, body) = http_request(env.media_port, &format!("{mkv_path}?audio=1"), "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "mkv audio head: {head}");
  assert!(body.len() > 1000, "mkv audio body too small: {}", body.len());
  let cached_files = cache_files();
  assert_eq!(cached_files.len(), 3, "cache files: {cached_files:?}");
  assert!(cached_files
    .iter()
    .any(|path| path.file_name().and_then(|value| value.to_str()).unwrap_or("").contains("-a1-")));

  let deleted = env.state.delete_library_item(&mkv_id).await?;
  assert_eq!(deleted["deletedFile"], false);
  assert!(local_mkv.is_file());
  assert!(cache_files().is_empty(), "cache files left: {:?}", cache_files());
  assert_eq!(env.state.snapshot()["library"].as_array().unwrap().len(), 1);

  let local_mpeg4 = local_dir.join("Local.Video.Transcode.mkv");
  run_ffmpeg(
    &env.ffmpeg_path,
    &[
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=160x120:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100",
      "-t",
      "2",
      "-c:v",
      "mpeg4",
      "-c:a",
      "ac3",
      "-b:a",
      "192k",
      "-shortest",
      local_mpeg4.to_str().unwrap(),
    ],
  )
  .await?;
  let added = env.state.add_local_video(local_mpeg4.to_str().unwrap())?;
  let mpeg4_id = added["id"].as_str().unwrap().to_string();
  let snapshot = env.state.snapshot();
  let mpeg4_entry = snapshot["library"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == mpeg4_id)
    .cloned()
    .ok_or_else(|| anyhow!("mpeg4 entry missing"))?;
  let mpeg4_url = mpeg4_entry["url"].as_str().unwrap();
  let mpeg4_path = mpeg4_url
    .strip_prefix(&format!("http://127.0.0.1:{}", env.media_port))
    .ok_or_else(|| anyhow!("unexpected local url {mpeg4_url}"))?;
  let (head, body) = http_request(env.media_port, mpeg4_path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "mpeg4 head: {head}");
  assert!(body.len() > 1000, "mpeg4 body too small: {}", body.len());
  assert_eq!(&body[4..8], b"ftyp", "transcoded mpeg4 body is not an MP4");
  let cached_files = cache_files();
  assert_eq!(cached_files.len(), 1, "cache files: {cached_files:?}");
  assert!(cached_files[0]
    .file_name()
    .and_then(|value| value.to_str())
    .unwrap_or("")
    .contains("-video-"));
  let deleted = env.state.delete_library_item(&mpeg4_id).await?;
  assert_eq!(deleted["deletedFile"], false);
  assert!(local_mpeg4.is_file());
  assert!(cache_files().is_empty(), "cache files left: {:?}", cache_files());

  drop(env);
  Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_transcode_cache_protects_active_jobs_and_discards_aborted() -> anyhow::Result<()> {
  let env = TestEnv::new().await?;
  let local_dir = env.root.join("local-cache");
  std::fs::create_dir_all(&local_dir)?;
  let local_mkv = local_dir.join("Long.Transcode.mkv");
  run_ffmpeg(
    &env.ffmpeg_path,
    &[
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100",
      "-t",
      "30",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "ac3",
      "-b:a",
      "192k",
      "-shortest",
      local_mkv.to_str().unwrap(),
    ],
  )
  .await?;
  let added = env.state.add_local_video(local_mkv.to_str().unwrap())?;
  let id = added["id"].as_str().unwrap().to_string();
  let snapshot = env.state.snapshot();
  let entry = snapshot["library"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == id)
    .cloned()
    .ok_or_else(|| anyhow!("local entry missing"))?;
  let url = entry["url"].as_str().unwrap();
  let path = url
    .strip_prefix(&format!("http://127.0.0.1:{}", env.media_port))
    .ok_or_else(|| anyhow!("unexpected local url {url}"))?
    .to_string();
  let metadata = std::fs::metadata(&local_mkv)?;
  let mtime_ms = metadata.modified()?.duration_since(UNIX_EPOCH)?.as_millis();
  let hash: String = entry["infoHash"]
    .as_str()
    .unwrap()
    .chars()
    .filter(|character| character.is_ascii_alphanumeric())
    .collect();
  let cache_path = env
    .data_dir
    .join("transcodes")
    .join(format!("{hash}-0-{}-{mtime_ms}.mp4", metadata.len()));
  let transcode_dir = env.data_dir.join("transcodes");

  env
    .state
    .transcode_jobs
    .lock()
    .unwrap()
    .insert(cache_path.clone());
  let (head, body) = http_request(env.media_port, &path, "").await?;
  assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
  assert!(body.len() > 1000, "body too small: {}", body.len());
  assert!(!cache_path.exists());
  assert!(!std::fs::read_dir(&transcode_dir)?
    .flatten()
    .any(|entry| entry.file_name().to_string_lossy().ends_with(".tmp")));
  env.state.transcode_jobs.lock().unwrap().remove(&cache_path);

  let mut stream = TcpStream::connect(("127.0.0.1", env.media_port)).await?;
  let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
  stream.write_all(request.as_bytes()).await?;
  let mut header = Vec::new();
  let mut chunk = [0u8; 1024];
  let deadline = Instant::now() + Duration::from_secs(10);
  while !header.windows(4).any(|window| window == b"\r\n\r\n") {
    if Instant::now() > deadline {
      bail!("timed out waiting for transcode headers");
    }
    let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await??;
    if read == 0 {
      bail!("transcode closed before headers");
    }
    header.extend_from_slice(&chunk[..read]);
  }
  assert!(String::from_utf8_lossy(&header).starts_with("HTTP/1.1 200"));
  let deadline = Instant::now() + Duration::from_secs(5);
  while !env.state.transcode_jobs.lock().unwrap().contains(&cache_path) {
    if Instant::now() > deadline {
      bail!("transcode job was not registered");
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  drop(stream);
  let deadline = Instant::now() + Duration::from_secs(10);
  while !env.state.transcode_jobs.lock().unwrap().is_empty() {
    if Instant::now() > deadline {
      bail!("transcode job did not stop after abort");
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
  }
  assert!(!cache_path.exists());
  assert!(!std::fs::read_dir(&transcode_dir)?
    .flatten()
    .any(|entry| entry.file_name().to_string_lossy().ends_with(".tmp")));

  drop(env);
  Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn download_queue_pause_resume_move_and_remove() -> anyhow::Result<()> {
  let env = TestEnv::new().await?;
  let mut torrents = Vec::new();
  for name in ["a.bin", "b.bin", "c.bin"] {
    let path = env.seed_dir.join(name);
    write_blob(&path, 512 * 1024)?;
    let torrent = env.create_and_seed(&path, Some(128 * 1024)).await?;
    torrents.push(torrent);
  }
  env.state.update_settings(&json!({ "maxActiveDownloads": 1 }));
  let hashes: Vec<String> = torrents
    .iter()
    .map(|torrent| torrent.info_hash().as_string())
    .collect();
  for torrent in &torrents {
    let (_, existing) = env.state.add_magnet(&env.magnet(torrent), None).await?;
    assert!(!existing);
  }

  let first = env.state.download_files(&hashes[0], vec![0]).await?;
  assert_eq!(first["status"], "downloading");
  let second = env.state.download_files(&hashes[1], vec![0]).await?;
  assert_eq!(second["status"], "queued");
  let third = env.state.download_files(&hashes[2], vec![0]).await?;
  assert_eq!(third["status"], "queued");

  let snapshot = env.state.snapshot();
  let torrents_snapshot = snapshot["torrents"].as_array().unwrap();
  let find = |hash: &str| {
    torrents_snapshot
      .iter()
      .find(|torrent| torrent["infoHash"] == hash)
      .unwrap()
  };
  assert_eq!(find(&hashes[0])["download"]["status"], "downloading");
  assert_eq!(find(&hashes[1])["download"]["status"], "queued");
  assert_eq!(find(&hashes[1])["download"]["queuePosition"], 1);
  assert_eq!(find(&hashes[1])["download"]["queueLength"], 2);
  assert_eq!(find(&hashes[2])["download"]["queuePosition"], 2);

  let moved = env.state.move_download_in_queue(&hashes[2], "up").await?;
  assert_eq!(moved["moved"], true);
  assert_eq!(moved["queuePosition"], 1);
  let snapshot = env.state.snapshot();
  let torrents_snapshot = snapshot["torrents"].as_array().unwrap();
  let find = |hash: &str| {
    torrents_snapshot
      .iter()
      .find(|torrent| torrent["infoHash"] == hash)
      .unwrap()
  };
  assert_eq!(find(&hashes[2])["download"]["queuePosition"], 1);
  assert_eq!(find(&hashes[1])["download"]["queuePosition"], 2);

  let paused = env.state.pause_download(&hashes[0]).await?;
  assert_eq!(paused["status"], "paused");
  let snapshot = env.state.snapshot();
  let torrents_snapshot = snapshot["torrents"].as_array().unwrap();
  let find = |hash: &str| {
    torrents_snapshot
      .iter()
      .find(|torrent| torrent["infoHash"] == hash)
      .unwrap()
  };
  assert_eq!(find(&hashes[0])["download"]["status"], "paused");
  assert_eq!(find(&hashes[2])["download"]["status"], "downloading");
  assert_eq!(find(&hashes[1])["download"]["status"], "queued");

  let resumed = env.state.resume_download(&hashes[0]).await?;
  assert_eq!(resumed["status"], "queued");
  let snapshot = env.state.snapshot();
  let torrents_snapshot = snapshot["torrents"].as_array().unwrap();
  let find = |hash: &str| {
    torrents_snapshot
      .iter()
      .find(|torrent| torrent["infoHash"] == hash)
      .unwrap()
  };
  assert_eq!(find(&hashes[0])["download"]["queuePosition"], 2);
  assert_eq!(find(&hashes[1])["download"]["queuePosition"], 1);

  let moved = env.state.move_download_in_queue(&hashes[0], "up").await?;
  assert_eq!(moved["moved"], true);
  assert_eq!(moved["queuePosition"], 1);

  let library = env.wait_for_library(3).await?;
  assert_eq!(library.len(), 3);
  let snapshot = env.state.snapshot();
  assert!(snapshot["torrents"].as_array().unwrap().is_empty());
  let persisted = PersistedState::load(&env.data_dir);
  assert_eq!(persisted.library.len(), 3);
  assert!(persisted.downloads.is_empty());

  let remove_path = env.seed_dir.join("d.bin");
  write_blob(&remove_path, 512 * 1024)?;
  let remove_torrent = env.create_and_seed(&remove_path, Some(128 * 1024)).await?;
  let remove_hash = remove_torrent.info_hash().as_string();
  env.state.add_magnet(&env.magnet(&remove_torrent), None).await?;
  env.state.download_files(&remove_hash, vec![0]).await?;
  env.state.remove_torrent(&remove_hash).await?;
  let snapshot = env.state.snapshot();
  assert!(snapshot["torrents"].as_array().unwrap().is_empty());
  let persisted = PersistedState::load(&env.data_dir);
  assert!(persisted.downloads.is_empty());
  assert_eq!(persisted.library.len(), 3);
  assert!(!env.download_dir.join("d.bin").exists());

  drop(env);
  Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn saved_titles_and_cache_management() -> anyhow::Result<()> {
  let env = TestEnv::new().await?;
  let matrix = json!({
    "id": "tt0133093",
    "mediaType": "movie",
    "title": "The Matrix",
    "year": "1999",
    "poster": "https://images.metahub.space/poster/medium/tt0133093/img"
  });
  let saved = env.state.toggle_saved_title(&matrix, "watchlist")?;
  let entries = saved["savedTitles"].as_array().unwrap();
  assert_eq!(entries.len(), 1);
  assert_eq!(entries[0]["id"], "tt0133093");
  assert_eq!(entries[0]["mediaType"], "movie");
  assert_eq!(entries[0]["title"], "The Matrix");
  assert_eq!(entries[0]["watchlist"], true);
  assert_eq!(entries[0]["favorite"], false);
  assert!(entries[0]["addedAt"].as_str().is_some());

  let saved = env.state.toggle_saved_title(&matrix, "favorite")?;
  let entries = saved["savedTitles"].as_array().unwrap();
  assert_eq!(entries.len(), 1);
  assert_eq!(entries[0]["watchlist"], true);
  assert_eq!(entries[0]["favorite"], true);

  let saved = env.state.toggle_saved_title(&matrix, "watchlist")?;
  let entries = saved["savedTitles"].as_array().unwrap();
  assert_eq!(entries.len(), 1);
  assert_eq!(entries[0]["watchlist"], false);
  assert_eq!(entries[0]["favorite"], true);

  let saved = env.state.toggle_saved_title(&matrix, "favorite")?;
  assert!(saved["savedTitles"].as_array().unwrap().is_empty());
  assert!(env.state.snapshot()["savedTitles"].as_array().unwrap().is_empty());

  let anime = json!({
    "id": "anilist:20",
    "mediaType": "anime",
    "title": "Naruto",
    "year": "2002",
    "poster": "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx20.jpg"
  });
  let saved = env.state.toggle_saved_title(&anime, "favorite")?;
  assert_eq!(saved["savedTitles"].as_array().unwrap().len(), 1);
  assert_eq!(saved["savedTitles"][0]["id"], "anilist:20");
  assert_eq!(saved["savedTitles"][0]["favorite"], true);
  let persisted = PersistedState::load(&env.data_dir);
  assert_eq!(persisted.saved_titles.len(), 1);
  assert_eq!(persisted.saved_titles[0]["title"], "Naruto");

  let bad_poster = json!({
    "id": "tt1234567",
    "mediaType": "series",
    "title": "Bad Poster",
    "poster": "https://evil.example/poster.jpg"
  });
  let saved = env.state.toggle_saved_title(&bad_poster, "watchlist")?;
  let entry = saved["savedTitles"]
    .as_array()
    .unwrap()
    .iter()
    .find(|entry| entry["id"] == "tt1234567")
    .unwrap();
  assert!(entry["poster"].is_null());
  assert!(env
    .state
    .toggle_saved_title(&json!({ "id": "bad", "mediaType": "movie", "title": "Bad" }), "watchlist")
    .is_err());
  assert!(env.state.toggle_saved_title(&matrix, "unknown").is_err());

  let sample = env.seed_dir.join("cache-sample.mp4");
  env.make_sample_mp4(&sample).await?;
  let transcode_dir = env.data_dir.join("transcodes");
  std::fs::create_dir_all(&transcode_dir)?;
  std::fs::write(transcode_dir.join("cached.mp4"), vec![1u8; 100])?;
  std::fs::write(transcode_dir.join("active.tmp"), vec![2u8; 50])?;
  let info = env.state.get_cache_info().await;
  assert_eq!(info["transcode"]["files"], 2);
  assert_eq!(info["transcode"]["bytes"], 150);
  assert_eq!(info["dataPath"], env.data_dir.to_string_lossy().as_ref());
  assert_eq!(info["downloadsPath"], env.download_dir.to_string_lossy().as_ref());

  let _ = env
    .state
    .probe_media(sample.to_str().unwrap(), "test-probe", Duration::from_secs(5))
    .await;
  let torrent = env.create_and_seed(&sample, None).await?;
  let hash = torrent.info_hash().as_string();
  env.state.add_magnet(&env.magnet(&torrent), None).await?;
  let info = env.state.get_cache_info().await;
  assert!(info["probe"]["entries"].as_u64().unwrap_or(0) >= 1);
  assert_eq!(info["stream"]["torrents"], 1);

  let info = env.state.clear_cache("transcode", None).await?;
  assert_eq!(info["transcode"]["files"], 1);
  assert_eq!(info["transcode"]["bytes"], 50);
  assert!(!transcode_dir.join("cached.mp4").exists());
  assert!(transcode_dir.join("active.tmp").exists());

  let active_cache = transcode_dir.join("active-job.mp4");
  std::fs::write(&active_cache, vec![3u8; 25])?;
  env
    .state
    .transcode_jobs
    .lock()
    .unwrap()
    .insert(active_cache.clone());
  let info = env.state.clear_cache("transcode", None).await?;
  assert!(active_cache.exists());
  assert_eq!(info["transcode"]["files"], 2);
  assert_eq!(info["transcode"]["bytes"], 75);
  env.state.transcode_jobs.lock().unwrap().remove(&active_cache);
  let info = env.state.clear_cache("transcode", None).await?;
  assert!(!active_cache.exists());
  assert_eq!(info["transcode"]["files"], 1);
  assert_eq!(info["transcode"]["bytes"], 50);

  let info = env.state.clear_cache("probe", None).await?;
  assert_eq!(info["probe"]["entries"], 0);

  let info = env
    .state
    .clear_cache(
      "stream",
      Some(CacheClearOptions {
        keep_info_hash: Some(hash.clone()),
      }),
    )
    .await?;
  assert_eq!(info["stream"]["torrents"], 1);
  assert_eq!(env.state.snapshot()["torrents"].as_array().unwrap().len(), 1);

  let info = env.state.clear_cache("stream", None).await?;
  assert_eq!(info["stream"]["torrents"], 0);
  assert!(env.state.snapshot()["torrents"].as_array().unwrap().is_empty());
  assert!(env.state.clear_cache("bad", None).await.is_err());

  drop(env);
  Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn torrent_file_bytes_add_and_existing() -> anyhow::Result<()> {
  let env = TestEnv::new().await?;
  let sample = env.seed_dir.join("file-add.mp4");
  env.make_sample_mp4(&sample).await?;
  let torrent = env.create_and_seed(&sample, None).await?;
  let bytes = torrent.as_bytes()?.to_vec();
  let hash = torrent.info_hash().as_string();

  let (added_hash, existing) = env.state.add_torrent_file(bytes.clone(), None).await?;
  assert_eq!(added_hash, hash);
  assert!(!existing);
  assert!(env
    .data_dir
    .join("torrents")
    .join(format!("{hash}.torrent"))
    .is_file());
  let snapshot = env.state.snapshot();
  assert_eq!(snapshot["torrents"].as_array().unwrap().len(), 1);
  assert_eq!(snapshot["torrents"][0]["infoHash"], hash);
  assert_eq!(snapshot["torrents"][0]["ready"], true);

  let (again_hash, existing) = env.state.add_torrent_file(bytes, None).await?;
  assert_eq!(again_hash, hash);
  assert!(existing);
  assert_eq!(env.state.snapshot()["torrents"].as_array().unwrap().len(), 1);

  assert!(env.state.add_torrent_file(Vec::new(), None).await.is_err());
  assert!(env
    .state
    .add_torrent_file(b"not a torrent".to_vec(), None)
    .await
    .is_err());

  env.state.remove_torrent(&hash).await?;
  assert!(env.state.snapshot()["torrents"].as_array().unwrap().is_empty());
  drop(env);
  Ok(())
}
