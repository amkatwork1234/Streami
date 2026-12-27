use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use serde::Serialize;
use tokio::process::Command;

const DIRECT_AUDIO_CODECS: &[&str] = &["aac", "mp3", "opus", "vorbis", "flac"];
const UNSUPPORTED_VIDEO_CODECS: &[&str] = &["hevc", "mpeg4", "mpeg2video", "vc1", "wmv3", "h263"];

const STREAMABLE_VIDEO_EXTENSIONS: &[&str] = &["mp4", "m4v", "webm", "mov", "mkv", "ogv", "ogm"];
const OTHER_VIDEO_EXTENSIONS: &[&str] = &["avi", "wmv", "flv", "mpg", "mpeg", "ts", "m2ts", "3gp", "3g2", "vob"];
const AUDIO_EXTENSIONS: &[&str] = &["mp3", "m4a", "aac", "flac", "wav", "ogg", "oga", "opus", "wma"];

#[derive(Debug, Clone, Serialize)]
pub struct AudioTrack {
  pub ordinal: usize,
  pub codec: String,
  pub language: Option<String>,
  pub label: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SubtitleTrack {
  pub ordinal: usize,
  pub codec: String,
  pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Probe {
  #[serde(rename = "videoCodec")]
  pub video_codec: Option<String>,
  #[serde(rename = "audioCodec")]
  pub audio_codec: Option<String>,
  #[serde(rename = "needsAudioTranscode")]
  pub needs_audio_transcode: bool,
  pub duration: Option<f64>,
  pub audios: Vec<AudioTrack>,
  pub subtitles: Vec<SubtitleTrack>,
}

struct StreamInfo {
  language: Option<String>,
  kind: String,
  codec: String,
}

fn platform_dir() -> String {
  let os = match std::env::consts::OS {
    "windows" => "win32",
    "macos" => "darwin",
    other => other,
  };
  let arch = match std::env::consts::ARCH {
    "x86_64" => "x64",
    "aarch64" => "arm64",
    other => other,
  };
  format!("{os}-{arch}")
}

fn binary_name() -> &'static str {
  if cfg!(windows) {
    "ffmpeg.exe"
  } else {
    "ffmpeg"
  }
}

pub fn resolve_ffmpeg_path(resource_dir: Option<&Path>) -> Option<PathBuf> {
  let dir = platform_dir();
  let exe = binary_name();
  let mut candidates = Vec::new();

  if let Ok(value) = std::env::var("STREAMI_FFMPEG") {
    if !value.trim().is_empty() {
      candidates.push(PathBuf::from(value));
    }
  }
  if let Some(resources) = resource_dir {
    candidates.push(resources.join("vendor").join("ffmpeg").join(&dir).join(exe));
    candidates.push(resources.join("vendor").join("ffmpeg").join(exe));
  }
  candidates.push(
    Path::new(env!("CARGO_MANIFEST_DIR"))
      .join("..")
      .join("vendor")
      .join("ffmpeg")
      .join(&dir)
      .join(exe),
  );
  if let Ok(current) = std::env::current_exe() {
    if let Some(parent) = current.parent() {
      candidates.push(parent.join("vendor").join("ffmpeg").join(&dir).join(exe));
      candidates.push(parent.join("resources").join("vendor").join("ffmpeg").join(&dir).join(exe));
    }
  }

  for candidate in candidates {
    if candidate.is_file() {
      return Some(candidate);
    }
  }

  if let Ok(path) = std::env::var("PATH") {
    for entry in std::env::split_paths(&path) {
      let candidate = entry.join(exe);
      if candidate.is_file() {
        return Some(candidate);
      }
    }
  }
  None
}

fn normalize_language(raw: Option<&str>) -> Option<String> {
  let value = raw?.trim().to_ascii_lowercase();
  if value.is_empty() {
    return None;
  }
  let code = value.split(['-', '_']).next().unwrap_or(&value);
  let mapped = match code {
    "eng" => "en",
    "fre" | "fra" => "fr",
    "spa" => "es",
    "ger" | "deu" => "de",
    "ita" => "it",
    "por" => "pt",
    "rus" => "ru",
    "jpn" => "ja",
    "kor" => "ko",
    "chi" | "zho" => "zh",
    "ara" => "ar",
    "hin" => "hi",
    "tha" => "th",
    "mya" | "bur" => "my",
    other => other,
  };
  Some(mapped.to_string())
}

fn language_label(code: &str) -> String {
  match code {
    "en" => "English".to_string(),
    "fr" => "French".to_string(),
    "es" => "Spanish".to_string(),
    "de" => "German".to_string(),
    "it" => "Italian".to_string(),
    "pt" => "Portuguese".to_string(),
    "ru" => "Russian".to_string(),
    "ja" => "Japanese".to_string(),
    "ko" => "Korean".to_string(),
    "zh" => "Chinese".to_string(),
    "ar" => "Arabic".to_string(),
    "hi" => "Hindi".to_string(),
    "th" => "Thai".to_string(),
    "my" => "Burmese".to_string(),
    other => other.to_ascii_uppercase(),
  }
}

pub async fn probe(ffmpeg: &Path, input: &str, timeout: Duration) -> Option<Probe> {
  let mut command = Command::new(ffmpeg);
  command
    .args(["-hide_banner", "-nostdin", "-i", input])
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
  let output = tokio::time::timeout(timeout, command.output()).await.ok()?.ok()?;
  let text = String::from_utf8_lossy(&output.stderr);
  parse_probe(&text)
}

fn parse_probe(text: &str) -> Option<Probe> {
  static STREAM_RE: OnceLock<Regex> = OnceLock::new();
  static DURATION_RE: OnceLock<Regex> = OnceLock::new();
  let stream_re = STREAM_RE.get_or_init(|| {
    Regex::new(r"Stream #\d+:(\d+)(?:\[[^\]]+\])?(?:\(([^)]+)\))?: (Video|Audio|Subtitle): ([a-zA-Z0-9_]+)").unwrap()
  });
  let duration_re = DURATION_RE.get_or_init(|| Regex::new(r"Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)").unwrap());

  let streams: Vec<StreamInfo> = stream_re
    .captures_iter(text)
    .map(|capture| StreamInfo {
      language: capture.get(2).map(|value| value.as_str().to_string()),
      kind: capture.get(3).map(|value| value.as_str().to_ascii_lowercase()).unwrap_or_default(),
      codec: capture.get(4).map(|value| value.as_str().to_ascii_lowercase()).unwrap_or_default(),
    })
    .collect();

  let video = streams.iter().find(|stream| stream.kind == "video");
  let audio = streams.iter().find(|stream| stream.kind == "audio");
  let audios: Vec<AudioTrack> = streams
    .iter()
    .filter(|stream| stream.kind == "audio")
    .enumerate()
    .map(|(ordinal, stream)| {
      let language = normalize_language(stream.language.as_deref());
      let label = format!(
        "{} · {}",
        language.as_deref().map(language_label).unwrap_or_else(|| "Unknown".to_string()),
        stream.codec
      );
      AudioTrack {
        ordinal,
        codec: stream.codec.clone(),
        language,
        label,
      }
    })
    .collect();
  let subtitles: Vec<SubtitleTrack> = streams
    .iter()
    .filter(|stream| stream.kind == "subtitle")
    .enumerate()
    .map(|(ordinal, stream)| SubtitleTrack {
      ordinal,
      codec: stream.codec.clone(),
      language: normalize_language(stream.language.as_deref()),
    })
    .collect();

  if video.is_none() && audio.is_none() && subtitles.is_empty() {
    return None;
  }

  let duration = duration_re.captures(text).and_then(|capture| {
    let hours: f64 = capture.get(1)?.as_str().parse().ok()?;
    let minutes: f64 = capture.get(2)?.as_str().parse().ok()?;
    let seconds: f64 = capture.get(3)?.as_str().parse().ok()?;
    Some(hours * 3600.0 + minutes * 60.0 + seconds)
  });

  Some(Probe {
    video_codec: video.map(|stream| stream.codec.clone()),
    audio_codec: audio.map(|stream| stream.codec.clone()),
    needs_audio_transcode: audio
      .map(|stream| !DIRECT_AUDIO_CODECS.contains(&stream.codec.as_str()))
      .unwrap_or(false),
    duration,
    audios,
    subtitles,
  })
}

pub fn extension_of(name: &str) -> String {
  Path::new(name)
    .extension()
    .and_then(|value| value.to_str())
    .map(|value| value.to_ascii_lowercase())
    .filter(|value| !value.is_empty() && value.len() <= 8 && value.chars().all(|c| c.is_ascii_alphanumeric()))
    .unwrap_or_default()
}

pub fn is_streamable_video(name: &str) -> bool {
  STREAMABLE_VIDEO_EXTENSIONS.contains(&extension_of(name).as_str())
}

pub fn is_video_file(name: &str) -> bool {
  let ext = extension_of(name);
  STREAMABLE_VIDEO_EXTENSIONS.contains(&ext.as_str()) || OTHER_VIDEO_EXTENSIONS.contains(&ext.as_str())
}

pub fn is_audio_file(name: &str) -> bool {
  AUDIO_EXTENSIONS.contains(&extension_of(name).as_str())
}

pub fn is_media_file(name: &str) -> bool {
  is_video_file(name) || is_audio_file(name)
}

pub fn display_title(file_name: &str) -> String {
  let base = Path::new(file_name)
    .file_stem()
    .and_then(|value| value.to_str())
    .unwrap_or(file_name);
  let pretty = base.replace(['.', '_'], " ");
  let pretty = pretty.split_whitespace().collect::<Vec<_>>().join(" ");
  if pretty.is_empty() {
    file_name.to_string()
  } else {
    pretty
  }
}

pub fn guess_mime(file_name: &str) -> String {
  mime_guess::from_path(file_name)
    .first_or_octet_stream()
    .to_string()
}

pub fn needs_video_transcode(probe: Option<&Probe>, file_name: &str) -> bool {
  if let Some(codec) = probe.and_then(|value| value.video_codec.as_deref()) {
    return UNSUPPORTED_VIDEO_CODECS.contains(&codec);
  }
  static HEVC_RE: OnceLock<Regex> = OnceLock::new();
  let re = HEVC_RE.get_or_init(|| {
    Regex::new(r"(?i)(?:^|[^a-z0-9])(?:x265|h[ ._-]?265|hevc)(?:$|[^a-z0-9])").unwrap()
  });
  re.is_match(file_name)
}

pub fn needs_audio_conversion(probe: Option<&Probe>, file_name: &str) -> bool {
  let extension = extension_of(file_name);
  let direct_extension = matches!(extension.as_str(), "mp4" | "m4v" | "webm");
  let Some(probe) = probe else {
    return !direct_extension;
  };
  let Some(audio_codec) = probe.audio_codec.as_deref() else {
    return !direct_extension;
  };
  if extension == "webm" {
    return !matches!(audio_codec, "opus" | "vorbis");
  }
  if matches!(extension.as_str(), "mp4" | "m4v") {
    return !matches!(audio_codec, "aac" | "mp3");
  }
  true
}

pub fn needs_local_transcode(probe: Option<&Probe>, file_name: &str) -> bool {
  if cfg!(target_os = "linux")
    && extension_of(file_name) == "mkv"
    && probe.and_then(|value| value.video_codec.as_deref()) == Some("av1")
    && probe.and_then(|value| value.audio_codec.as_deref()) == Some("opus")
  {
    return false;
  }
  needs_audio_conversion(probe, file_name) || needs_video_transcode(probe, file_name)
}

pub fn transcode_args(input: &str, video: bool, start: f64, audio_index: usize) -> Vec<String> {
  let mut args: Vec<String> = vec![
    "-hide_banner".into(),
    "-loglevel".into(),
    "error".into(),
    "-nostdin".into(),
  ];
  if start > 0.0 {
    args.push("-ss".into());
    args.push(format!("{start}"));
  }
  args.extend([
    "-probesize".into(),
    "5000000".into(),
    "-analyzeduration".into(),
    "5000000".into(),
    "-i".into(),
    input.to_string(),
    "-map".into(),
    "0:v:0?".into(),
    "-map".into(),
    format!("0:a:{audio_index}?"),
  ]);
  if video {
    args.extend([
      "-c:v".into(),
      "libx264".into(),
      "-preset".into(),
      "ultrafast".into(),
      "-tune".into(),
      "zerolatency".into(),
      "-crf".into(),
      "23".into(),
      "-pix_fmt".into(),
      "yuv420p".into(),
      "-vf".into(),
      "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2".into(),
      "-g".into(),
      "24".into(),
    ]);
  } else {
    args.extend(["-c:v".into(), "copy".into()]);
  }
  args.extend([
    "-c:a".into(),
    "aac".into(),
    "-b:a".into(),
    "256k".into(),
    "-ac".into(),
    "2".into(),
    "-max_muxing_queue_size".into(),
    "1024".into(),
    "-movflags".into(),
    "+frag_keyframe+empty_moov+default_base_moof".into(),
    "-f".into(),
    "mp4".into(),
    "pipe:1".into(),
  ]);
  args
}
