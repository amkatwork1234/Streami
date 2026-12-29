use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use axum::body::Body;
use axum::extract::State;
use axum::http::Uri;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use librqbit::spawn_utils::BlockingSpawner;
use librqbit::{
  create_torrent, AddTorrent, AddTorrentOptions, AddTorrentResponse, CreateTorrentOptions,
  ListenerMode, ListenerOptions, Session, SessionOptions,
};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use uuid::Uuid;

use streami_lib::ffmpeg;
use streami_lib::state::AppState;
use streami_lib::subtitles::{
  decode_subtitle_text, delete_sidecar_subtitles, detect_subtitle_format, is_allowed_subtitle_url,
  is_subtitle_file, language_from_name, language_label, normalize_language, rename_sidecar_files,
  title_candidates, to_vtt, tokenize_release, OnlineSubtitleOptions,
};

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

fn temp_root(label: &str) -> std::path::PathBuf {
  std::env::temp_dir().join(format!("streami-subtitles-{label}-{}", Uuid::new_v4()))
}

#[test]
fn subtitle_helpers_parse_languages_formats_and_titles() {
  assert_eq!(normalize_language("eng").as_deref(), Some("en"));
  assert_eq!(normalize_language("EN").as_deref(), Some("en"));
  assert_eq!(normalize_language("fre").as_deref(), Some("fr"));
  assert_eq!(normalize_language("en-US"), None);
  assert_eq!(normalize_language("xx"), None);
  assert_eq!(normalize_language("  "), None);
  assert_eq!(language_label("eng").as_deref(), Some("English"));
  assert_eq!(language_label("xx"), None);

  assert_eq!(
    language_from_name("Movie.eng.srt"),
    Some(("en".to_string(), "English".to_string()))
  );
  assert_eq!(
    language_from_name("Show.FR.srt"),
    Some(("fr".to_string(), "French".to_string()))
  );
  assert_eq!(
    language_from_name("Movie.ger.eng.srt"),
    Some(("en".to_string(), "English".to_string()))
  );
  assert_eq!(language_from_name("Movie.English.srt"), None);
  assert_eq!(language_from_name("Movie.2024.1080p.WEB-DL.srt"), None);

  assert!(is_subtitle_file("Movie.SRT"));
  assert!(is_subtitle_file("Movie.vtt"));
  assert!(is_subtitle_file("Movie.ass"));
  assert!(is_subtitle_file("Movie.ssa"));
  assert!(!is_subtitle_file("Movie.mp4"));
  assert!(!is_subtitle_file("Movie"));

  assert_eq!(detect_subtitle_format("movie.vtt", ""), "vtt");
  assert_eq!(detect_subtitle_format("movie.srt", "WEBVTT\n\n"), "vtt");
  assert_eq!(detect_subtitle_format("movie.ass", ""), "ass");
  assert_eq!(detect_subtitle_format("movie.txt", "[Script Info]\n"), "ass");
  assert_eq!(
    detect_subtitle_format("movie.txt", "1\n00:00:01,000 --> 00:00:02,000\nHi\n"),
    "srt"
  );
  assert_eq!(detect_subtitle_format("movie.bin", ""), "srt");

  assert_eq!(decode_subtitle_text(&[0xEF, 0xBB, 0xBF, b'H', b'i']), "Hi");
  assert_eq!(
    decode_subtitle_text(&[0xFF, 0xFE, b'H', 0, b'i', 0]),
    "Hi"
  );
  assert_eq!(
    decode_subtitle_text(&[0xFE, 0xFF, 0, b'H', 0, b'i']),
    "Hi"
  );
  assert_eq!(decode_subtitle_text(&[b'c', b'a', b'f', 0xE9]), "café");
  assert_eq!(decode_subtitle_text("café".as_bytes()), "café");

  let matrix = title_candidates("The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv");
  assert_eq!(matrix.title, "The Matrix");
  assert_eq!(matrix.year.as_deref(), Some("1999"));
  assert_eq!(matrix.episode, None);

  let show = title_candidates("Show.S01E02.1080p.WEB-DL.x264-GROUP.mkv");
  assert_eq!(show.title, "Show");
  assert_eq!(show.year, None);
  assert_eq!(show.episode, Some((1, 2)));

  let anime = title_candidates("Anime - 05 [1080p].mkv");
  assert_eq!(anime.title, "Anime");
  assert_eq!(anime.episode, Some((1, 5)));

  let x = title_candidates("Show.1x02.720p.mkv");
  assert_eq!(x.title, "Show");
  assert_eq!(x.episode, Some((1, 2)));

  let paren = title_candidates("Movie (2024) 1080p.mkv");
  assert_eq!(paren.title, "Movie");
  assert_eq!(paren.year.as_deref(), Some("2024"));

  let leading = title_candidates("S01E02 Show.mkv");
  assert_eq!(leading.title, "Show");
  assert_eq!(leading.episode, Some((1, 2)));

  let reloaded = title_candidates("The.Matrix.Reloaded.2003.1080p.mkv");
  assert_eq!(reloaded.title, "The Matrix Reloaded");
  assert_eq!(reloaded.year.as_deref(), Some("2003"));

  let tokens = tokenize_release("The.Matrix.1999.1080p");
  assert!(tokens.contains("the"));
  assert!(tokens.contains("matrix"));
  assert!(tokens.contains("1999"));
  assert!(tokens.contains("1080p"));
  assert!(!tokens.contains("the matrix"));

  assert!(is_allowed_subtitle_url("https://strem.io/sub.srt"));
  assert!(is_allowed_subtitle_url("https://sub.strem.io/sub.srt"));
  assert!(is_allowed_subtitle_url("https://opensubtitles.org/sub.srt"));
  assert!(is_allowed_subtitle_url("https://opensubtitles.com/sub.srt"));
  assert!(!is_allowed_subtitle_url("http://strem.io/sub.srt"));
  assert!(!is_allowed_subtitle_url("https://evil.example/sub.srt"));
  assert!(!is_allowed_subtitle_url("https://strem.io.evil.example/sub.srt"));
  assert!(!is_allowed_subtitle_url("https://evil-strem.io/sub.srt"));
  assert!(!is_allowed_subtitle_url("https://user:pass@strem.io/sub.srt"));
}

#[tokio::test]
async fn local_subtitles_list_load_download_and_cleanup() -> anyhow::Result<()> {
  let root = temp_root("local");
  let data_dir = root.join("data");
  let download_dir = root.join("downloads");
  std::fs::create_dir_all(&data_dir)?;
  std::fs::create_dir_all(&download_dir)?;
  let ffmpeg_path = ffmpeg::resolve_ffmpeg_path(None).ok_or_else(|| anyhow!("ffmpeg not found"))?;

  let converted = to_vtt(
    Some(&ffmpeg_path),
    b"1\n00:00:01,000 --> 00:00:02,000\nPlain\n",
    "plain.srt",
  )
  .await?;
  assert!(converted.contains("WEBVTT"), "vtt: {converted}");
  assert!(converted.contains("Plain"), "vtt: {converted}");
  let raw_vtt = to_vtt(
    None,
    b"00:00:01.000 --> 00:00:02.000\nNo header\n",
    "raw.vtt",
  )
  .await?;
  assert!(raw_vtt.starts_with("WEBVTT\n\n"), "vtt: {raw_vtt}");
  let already_vtt = to_vtt(
    None,
    b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n",
    "ok.vtt",
  )
  .await?;
  assert!(already_vtt.starts_with("WEBVTT"), "vtt: {already_vtt}");
  let srt_fallback = to_vtt(
    None,
    b"1\n00:00:01,000 --> 00:00:02,500\nFallback line\n",
    "fallback.srt",
  )
  .await?;
  assert!(srt_fallback.starts_with("WEBVTT\n\n"), "vtt: {srt_fallback}");
  assert!(
    srt_fallback.contains("00:00:01.000 --> 00:00:02.500"),
    "vtt: {srt_fallback}"
  );
  assert!(srt_fallback.contains("Fallback line"), "vtt: {srt_fallback}");
  let ass_fallback = to_vtt(
    None,
    b"[Script Info]\nTitle: Test\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\an8}Hello\\NWorld\n",
    "fallback.ass",
  )
  .await?;
  assert!(ass_fallback.starts_with("WEBVTT\n\n"), "vtt: {ass_fallback}");
  assert!(
    ass_fallback.contains("00:00:01.000 --> 00:00:03.500"),
    "vtt: {ass_fallback}"
  );
  assert!(ass_fallback.contains("Hello\nWorld"), "vtt: {ass_fallback}");

  let embedded_srt = root.join("embedded.srt");
  std::fs::write(
    &embedded_srt,
    "1\n00:00:00,000 --> 00:00:01,500\nEmbedded line\n",
  )?;
  let video = root.join("sample.mp4");
  run_ffmpeg(
    &ffmpeg_path,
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
      "-i",
      embedded_srt.to_str().unwrap(),
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-map",
      "2:s:0",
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
      "-c:s",
      "mov_text",
      "-metadata:s:s:0",
      "language=eng",
      "-shortest",
      video.to_str().unwrap(),
    ],
  )
  .await?;

  let sidecar = root.join("sample.en.srt");
  std::fs::write(
    &sidecar,
    "1\n00:00:00,000 --> 00:00:01,500\nSidecar line\n",
  )?;
  let unrelated = root.join("other.srt");
  std::fs::write(&unrelated, "1\n00:00:00,000 --> 00:00:01,000\nOther\n")?;
  let english_named = root.join("sample.English.srt");
  std::fs::write(&english_named, "1\n00:00:00,000 --> 00:00:01,000\nEnglish\n")?;

  let state = AppState::new(
    None,
    data_dir,
    download_dir,
    "token".to_string(),
    "http://127.0.0.1:1/token".to_string(),
    Some(ffmpeg_path.clone()),
  );
  let added = state.add_local_video(video.to_str().unwrap())?;
  let id = added["id"].as_str().ok_or_else(|| anyhow!("missing id"))?.to_string();
  let target = json!({ "kind": "library", "id": id });

  let tracks = state.list_subtitles(&target).await?;
  let tracks = tracks.as_array().ok_or_else(|| anyhow!("tracks missing"))?;
  let embedded = tracks
    .iter()
    .find(|track| track["id"] == "embedded:0")
    .ok_or_else(|| anyhow!("embedded track missing: {tracks:?}"))?;
  assert_eq!(embedded["language"], "en");
  let embedded_label = embedded["label"].as_str().unwrap_or("");
  assert!(embedded_label.contains("Embedded 1"), "label: {embedded_label}");
  assert!(embedded_label.contains("English"), "label: {embedded_label}");
  assert!(embedded_label.contains("mov_text"), "label: {embedded_label}");
  let sidecar_track = tracks
    .iter()
    .find(|track| track["id"] == "sidecar:sample.en.srt")
    .ok_or_else(|| anyhow!("sidecar track missing: {tracks:?}"))?;
  assert_eq!(sidecar_track["language"], "en");
  let unrelated_track = tracks
    .iter()
    .find(|track| track["id"] == "sidecar:other.srt")
    .ok_or_else(|| anyhow!("unrelated sidecar missing: {tracks:?}"))?;
  assert_eq!(unrelated_track["language"], Value::Null);
  let english_track = tracks
    .iter()
    .find(|track| track["id"] == "sidecar:sample.English.srt")
    .ok_or_else(|| anyhow!("English sidecar missing: {tracks:?}"))?;
  assert_eq!(english_track["language"], Value::Null);

  let embedded_loaded = state.load_subtitle(&target, "embedded:0").await?;
  assert_eq!(embedded_loaded["label"], "Embedded 1");
  assert_eq!(embedded_loaded["language"], Value::Null);
  let embedded_vtt = embedded_loaded["vtt"].as_str().unwrap_or("");
  assert!(embedded_vtt.contains("WEBVTT"), "vtt: {embedded_vtt}");
  assert!(embedded_vtt.contains("Embedded line"), "vtt: {embedded_vtt}");

  let sidecar_loaded = state.load_subtitle(&target, "sidecar:sample.en.srt").await?;
  assert_eq!(sidecar_loaded["label"], "sample.en.srt");
  assert_eq!(sidecar_loaded["language"], "en");
  let sidecar_vtt = sidecar_loaded["vtt"].as_str().unwrap_or("");
  assert!(sidecar_vtt.contains("WEBVTT"), "vtt: {sidecar_vtt}");
  assert!(sidecar_vtt.contains("Sidecar line"), "vtt: {sidecar_vtt}");

  let invalid = state.load_subtitle(&target, "sidecar:../evil.srt").await;
  assert!(invalid.is_err());

  let picked = root.join("picked.eng.srt");
  std::fs::write(
    &picked,
    "1\n00:00:00,000 --> 00:00:01,000\nPicked line\n",
  )?;
  let picked_result = state.subtitle_from_file(&picked, std::fs::read(&picked)?).await?;
  assert_eq!(picked_result["label"], "picked.eng.srt");
  assert_eq!(picked_result["language"], "en");
  assert!(picked_result["vtt"].as_str().unwrap_or("").contains("Picked line"));

  let bad_file = root.join("picked.txt");
  std::fs::write(&bad_file, "not a subtitle")?;
  assert!(state.subtitle_from_file(&bad_file, b"not a subtitle".to_vec()).await.is_err());
  assert!(state.subtitle_from_file(&picked, Vec::new()).await.is_err());

  let saved_vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSaved line\n";
  let downloaded = state
    .download_with_subtitle(
      &target,
      &json!({ "vtt": saved_vtt, "language": "fr" }),
    )
    .await?;
  assert_eq!(downloaded["downloading"], false);
  let subtitle_path = downloaded["subtitlePath"].as_str().unwrap_or("");
  assert!(subtitle_path.ends_with("sample.fr.vtt"), "path: {subtitle_path}");
  assert_eq!(std::fs::read_to_string(subtitle_path)?, saved_vtt);

  let tracks = state.list_subtitles(&target).await?;
  let tracks = tracks.as_array().unwrap();
  let saved_track = tracks
    .iter()
    .find(|track| track["id"] == "sidecar:sample.fr.vtt")
    .ok_or_else(|| anyhow!("saved sidecar missing: {tracks:?}"))?;
  assert_eq!(saved_track["language"], "fr");

  delete_sidecar_subtitles(&video);
  assert!(!sidecar.exists());
  assert!(!Path::new(subtitle_path).exists());
  assert!(unrelated.exists());
  assert!(english_named.exists());

  let rename_dir = root.join("rename");
  std::fs::create_dir_all(&rename_dir)?;
  let old_video = rename_dir.join("old.mp4");
  let new_video = rename_dir.join("new.mp4");
  let old_sidecar = rename_dir.join("old.en.vtt");
  std::fs::write(&old_sidecar, "WEBVTT\n\n")?;
  let renamed = rename_sidecar_files(&old_video, &new_video);
  assert_eq!(renamed.len(), 1);
  assert!(!old_sidecar.exists());
  assert!(rename_dir.join("new.en.vtt").exists());

  let _ = std::fs::remove_dir_all(&root);
  Ok(())
}

async fn mock_subtitles(State(port): State<u16>, uri: Uri) -> Response {
  let path = percent_encoding::percent_decode_str(uri.path())
    .decode_utf8_lossy()
    .to_string();
  let json_response = |body: Value| {
    Response::builder()
      .status(200)
      .header("content-type", "application/json")
      .body(Body::from(body.to_string()))
      .unwrap()
  };
  let text_response = |body: &'static str| {
    Response::builder()
      .status(200)
      .header("content-type", "text/plain; charset=utf-8")
      .body(Body::from(body))
      .unwrap()
  };
  match path.as_str() {
    "/catalog/movie/top/search=The Matrix.json" => json_response(json!({
      "metas": [{ "id": "tt0133093", "name": "The Matrix", "releaseInfo": "1999" }]
    })),
    "/catalog/series/top/search=Breaking Bad.json" => json_response(json!({
      "metas": [{ "id": "tt0903747", "name": "Breaking Bad", "releaseInfo": "2008–2013" }]
    })),
    "/subtitles/movie/tt0133093.json" => json_response(json!({
      "subtitles": [
        {
          "url": format!("http://127.0.0.1:{port}/subs/en.srt"),
          "lang": "eng",
          "subtitleFileName": "The.Matrix.1999.1080p.BluRay.x264-GROUP.srt",
          "releaseGroup": "GROUP",
          "movieReleaseName": "The.Matrix.1999.1080p.BluRay.x264-GROUP",
          "SubEncoding": "UTF-8"
        },
        {
          "url": format!("http://127.0.0.1:{port}/subs/fr.srt"),
          "lang": "fre",
          "subtitleFileName": "The.Matrix.1999.FRENCH.srt",
          "releaseGroup": "FR",
          "movieReleaseName": "The.Matrix.1999.FRENCH",
          "SubEncoding": "UTF-8"
        },
        {
          "url": "https://evil.example/sub.srt",
          "lang": "eng",
          "subtitleFileName": "evil.srt"
        },
        {
          "url": format!("http://127.0.0.1:{port}/subs/es.srt"),
          "lang": "spa",
          "subtitleFileName": "The.Matrix.1999.SPANISH.srt",
          "releaseGroup": "ES",
          "movieReleaseName": "The.Matrix.1999.SPANISH"
        }
      ]
    })),
    "/subtitles/series/tt0903747:1:2.json" => json_response(json!({
      "subtitles": [{
        "url": format!("http://127.0.0.1:{port}/subs/en.srt"),
        "lang": "en",
        "subtitleFileName": "Breaking.Bad.S01E02.srt"
      }]
    })),
    "/subtitles/movie/tt0000000.json" => Response::builder()
      .status(500)
      .body(Body::from("server error"))
      .unwrap(),
    "/subs/en.srt" => text_response(
      "1\n00:00:01,000 --> 00:00:02,000\nHello from online\n",
    ),
    "/subs/fr.srt" => text_response(
      "1\n00:00:01,000 --> 00:00:02,000\nBonjour\n",
    ),
    "/subs/es.srt" => text_response(
      "1\n00:00:01,000 --> 00:00:02,000\nHola\n",
    ),
    _ if path.starts_with("/catalog/") => json_response(json!({ "metas": [] })),
    _ if path.starts_with("/subtitles/") => json_response(json!({ "subtitles": [] })),
    _ => Response::builder()
      .status(404)
      .body(Body::from("not found"))
      .unwrap(),
  }
}

#[tokio::test]
async fn online_subtitles_search_and_load_with_mock_service() -> anyhow::Result<()> {
  let listener = TcpListener::bind("127.0.0.1:0").await?;
  let port = listener.local_addr()?.port();
  let router = Router::new().fallback(mock_subtitles).with_state(port);
  tokio::spawn(async move {
    let _ = axum::serve(listener, router).await;
  });
  std::env::set_var("STREAMI_CINEMETA_BASE", format!("http://127.0.0.1:{port}"));
  std::env::set_var("STREAMI_OPENSUBTITLES_BASE", format!("http://127.0.0.1:{port}"));
  std::env::set_var("STREAMI_SUBTITLE_ALLOW_LOCAL", "1");

  assert!(is_allowed_subtitle_url(&format!(
    "http://127.0.0.1:{port}/subs/en.srt"
  )));
  assert!(!is_allowed_subtitle_url("http://example.com/sub.srt"));
  assert!(is_allowed_subtitle_url("https://strem.io/sub.srt"));

  let root = temp_root("online");
  let data_dir = root.join("data");
  let download_dir = root.join("downloads");
  std::fs::create_dir_all(&data_dir)?;
  std::fs::create_dir_all(&download_dir)?;
  let ffmpeg_path = ffmpeg::resolve_ffmpeg_path(None).ok_or_else(|| anyhow!("ffmpeg not found"))?;
  let state = AppState::new(
    None,
    data_dir,
    download_dir,
    "token".to_string(),
    "http://127.0.0.1:1/token".to_string(),
    Some(ffmpeg_path),
  );
  let target = json!({ "kind": "library", "id": "local:test" });
  let hint = "The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv";

  let result = state
    .search_online_subtitles(
      &target,
      &OnlineSubtitleOptions {
        hint: Some(hint.to_string()),
        query: None,
        preferred_language: Some("en".to_string()),
        imdb_id: None,
        imdb_type: None,
      },
    )
    .await?;
  assert_eq!(result["resolvedTitle"], "The Matrix");
  assert_eq!(result["defaultId"], "online:0");
  let tracks = result["tracks"].as_array().ok_or_else(|| anyhow!("tracks missing"))?;
  assert_eq!(tracks.len(), 3, "tracks: {tracks:?}");
  assert_eq!(tracks[0]["id"], "online:0");
  assert_eq!(tracks[0]["language"], "en");
  assert_eq!(tracks[1]["language"], "fr");
  assert_eq!(tracks[2]["language"], "es");
  assert!(tracks[0]["label"].as_str().unwrap_or("").contains("English"));
  assert!(tracks[0]["label"].as_str().unwrap_or("").contains("GROUP"));

  let loaded = state.load_subtitle(&target, "online:0").await?;
  assert_eq!(loaded["label"], "The.Matrix.1999.1080p.BluRay.x264-GROUP.srt");
  assert_eq!(loaded["language"], "en");
  let vtt = loaded["vtt"].as_str().unwrap_or("");
  assert!(vtt.contains("WEBVTT"), "vtt: {vtt}");
  assert!(vtt.contains("Hello from online"), "vtt: {vtt}");

  let french = state
    .search_online_subtitles(
      &target,
      &OnlineSubtitleOptions {
        hint: Some(hint.to_string()),
        query: None,
        preferred_language: Some("fr".to_string()),
        imdb_id: None,
        imdb_type: None,
      },
    )
    .await?;
  assert_eq!(french["defaultId"], "online:0");
  let french_tracks = french["tracks"].as_array().unwrap();
  assert_eq!(french_tracks[0]["language"], "fr");
  let french_loaded = state.load_subtitle(&target, "online:0").await?;
  assert_eq!(french_loaded["language"], "fr");
  assert!(french_loaded["vtt"].as_str().unwrap_or("").contains("Bonjour"));

  let movie = state
    .search_online_subtitles(
      &target,
      &OnlineSubtitleOptions {
        hint: Some("whatever".to_string()),
        query: None,
        preferred_language: Some("en".to_string()),
        imdb_id: Some("tt0133093".to_string()),
        imdb_type: Some("movie".to_string()),
      },
    )
    .await?;
  assert_eq!(movie["resolvedTitle"], "");
  assert_eq!(movie["tracks"].as_array().unwrap().len(), 3);

  let series = state
    .search_online_subtitles(
      &target,
      &OnlineSubtitleOptions {
        hint: Some("Breaking.Bad.S01E02.1080p.mkv".to_string()),
        query: None,
        preferred_language: Some("en".to_string()),
        imdb_id: Some("tt0903747".to_string()),
        imdb_type: Some("series".to_string()),
      },
    )
    .await?;
  assert_eq!(series["resolvedTitle"], "");
  let series_tracks = series["tracks"].as_array().unwrap();
  assert_eq!(series_tracks.len(), 1);
  assert_eq!(series_tracks[0]["label"], "English · Breaking.Bad.S01E02.srt");
  let series_loaded = state.load_subtitle(&target, "online:0").await?;
  assert_eq!(series_loaded["label"], "Breaking.Bad.S01E02.srt");

  let resolved_series = state
    .search_online_subtitles(
      &target,
      &OnlineSubtitleOptions {
        hint: Some("Breaking.Bad.S01E02.1080p.mkv".to_string()),
        query: None,
        preferred_language: Some("en".to_string()),
        imdb_id: None,
        imdb_type: None,
      },
    )
    .await?;
  assert_eq!(resolved_series["resolvedTitle"], "Breaking Bad");
  assert_eq!(resolved_series["tracks"].as_array().unwrap().len(), 1);

  let none = state
    .search_online_subtitles(
      &target,
      &OnlineSubtitleOptions {
        hint: Some("zzzz".to_string()),
        query: None,
        preferred_language: Some("en".to_string()),
        imdb_id: None,
        imdb_type: None,
      },
    )
    .await?;
  assert_eq!(none["tracks"].as_array().unwrap().len(), 0);
  assert_eq!(none["defaultId"], Value::Null);
  assert_eq!(none["resolvedTitle"], Value::Null);

  let http_error = state
    .search_online_subtitles(
      &target,
      &OnlineSubtitleOptions {
        hint: Some("whatever".to_string()),
        query: None,
        preferred_language: Some("en".to_string()),
        imdb_id: Some("tt0000000".to_string()),
        imdb_type: Some("movie".to_string()),
      },
    )
    .await;
  let error = http_error.err().ok_or_else(|| anyhow!("expected error"))?;
  assert!(error.to_string().contains("HTTP 500"), "error: {error}");

  let missing = state.load_subtitle(&target, "online:99").await;
  assert!(missing.is_err());

  let _ = std::fs::remove_dir_all(&root);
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn torrent_subtitles_list_load_download_and_cleanup() -> anyhow::Result<()> {
  let root = temp_root("torrent");
  let seed_dir = root.join("seed");
  let bundle_dir = seed_dir.join("bundle");
  let data_dir = root.join("data");
  let download_dir = root.join("downloads");
  std::fs::create_dir_all(&bundle_dir)?;
  std::fs::create_dir_all(&data_dir)?;
  std::fs::create_dir_all(&download_dir)?;
  let ffmpeg_path = ffmpeg::resolve_ffmpeg_path(None).ok_or_else(|| anyhow!("ffmpeg not found"))?;

  let video = bundle_dir.join("video.mp4");
  run_ffmpeg(
    &ffmpeg_path,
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
      video.to_str().unwrap(),
    ],
  )
  .await?;
  let subtitle = bundle_dir.join("video.en.srt");
  std::fs::write(
    &subtitle,
    "1\n00:00:00,000 --> 00:00:01,500\nTorrent subtitle\n",
  )?;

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

  let torrent = create_torrent(
    &bundle_dir,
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
  add_seed_torrent(&seeder, &torrent).await?;
  let seeder_addr = seeder.listen_addr().ok_or_else(|| anyhow!("seeder has no listen address"))?;
  tracker_port.store(seeder_addr.port(), Ordering::Relaxed);

  let state = AppState::new(
    None,
    data_dir,
    download_dir,
    "token".to_string(),
    "http://127.0.0.1:1/token".to_string(),
    Some(ffmpeg_path.clone()),
  );
  let hash = torrent.info_hash().as_string();
  let magnet = format!("magnet:?xt=urn:btih:{hash}&tr={tracker_url}");
  let (added_hash, existing) = state.add_magnet(&magnet, None).await?;
  assert_eq!(added_hash, hash);
  assert!(!existing);

  let snapshot = state.snapshot();
  let files = snapshot["torrents"][0]["files"]
    .as_array()
    .ok_or_else(|| anyhow!("files missing"))?;
  let video_index = files
    .iter()
    .find(|file| file["name"].as_str().unwrap_or("").ends_with(".mp4"))
    .and_then(|file| file["index"].as_u64())
    .ok_or_else(|| anyhow!("video file missing: {files:?}"))? as usize;
  let subtitle_index = files
    .iter()
    .find(|file| file["name"].as_str().unwrap_or("").ends_with(".srt"))
    .and_then(|file| file["index"].as_u64())
    .ok_or_else(|| anyhow!("subtitle file missing: {files:?}"))? as usize;

  let target = json!({ "kind": "torrent", "infoHash": hash, "fileIndex": video_index });
  let tracks = state.list_subtitles(&target).await?;
  let tracks = tracks.as_array().ok_or_else(|| anyhow!("tracks missing"))?;
  let track = tracks
    .iter()
    .find(|track| track["id"] == format!("file:{subtitle_index}"))
    .ok_or_else(|| anyhow!("torrent subtitle missing: {tracks:?}"))?;
  assert_eq!(track["language"], "en");
  assert!(track["label"].as_str().unwrap_or("").ends_with("video.en.srt"));

  let loaded = state
    .load_subtitle(&target, &format!("file:{subtitle_index}"))
    .await?;
  assert_eq!(loaded["label"], "video.en.srt");
  assert_eq!(loaded["language"], "en");
  let vtt = loaded["vtt"].as_str().unwrap_or("");
  assert!(vtt.contains("WEBVTT"), "vtt: {vtt}");
  assert!(vtt.contains("Torrent subtitle"), "vtt: {vtt}");

  let saved_vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nTorrent saved\n";
  let downloaded = state
    .download_with_subtitle(&target, &json!({ "vtt": saved_vtt, "language": "fr" }))
    .await?;
  assert_eq!(downloaded["downloading"], true);
  let subtitle_path = downloaded["subtitlePath"].as_str().unwrap_or("");
  assert!(subtitle_path.ends_with("video.fr.vtt"), "path: {subtitle_path}");
  assert_eq!(std::fs::read_to_string(subtitle_path)?, saved_vtt);

  let mut library_id = None;
  for _ in 0..100 {
    state.check_downloads().await;
    let snapshot = state.snapshot();
    if let Some(entry) = snapshot["library"]
      .as_array()
      .and_then(|library| {
        library.iter().find(|entry| {
          entry["infoHash"] == hash && entry["fileIndex"].as_u64() == Some(video_index as u64)
        })
      })
    {
      library_id = entry["id"].as_str().map(|value| value.to_string());
      break;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
  }
  let library_id = library_id.ok_or_else(|| anyhow!("download did not finalize"))?;
  let library_target = json!({ "kind": "library", "id": library_id });
  let library_tracks = state.list_subtitles(&library_target).await?;
  let library_tracks = library_tracks.as_array().unwrap();
  assert!(
    library_tracks
      .iter()
      .any(|track| track["id"] == "sidecar:video.fr.vtt" && track["language"] == "fr"),
    "library tracks: {library_tracks:?}"
  );

  state.delete_library_item(&library_id).await?;
  assert!(!Path::new(subtitle_path).exists());
  state.remove_torrent(&hash).await?;

  drop(state);
  drop(seeder);
  let _ = std::fs::remove_dir_all(&root);
  Ok(())
}
