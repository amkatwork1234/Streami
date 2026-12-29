use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::process::Command;

const DIRECT_AUDIO_CODECS: &[&str] = &["aac", "mp3", "opus", "vorbis", "flac"];
const UNSUPPORTED_VIDEO_CODECS: &[&str] = &["hevc", "av1", "mpeg4", "mpeg2video", "vc1", "wmv3", "h263"];

const STREAMABLE_VIDEO_EXTENSIONS: &[&str] = &["mp4", "m4v", "webm", "mov", "mkv", "ogv", "ogm"];
const OTHER_VIDEO_EXTENSIONS: &[&str] = &["avi", "wmv", "flv", "mpg", "mpeg", "ts", "m2ts", "3gp", "3g2", "vob"];
const AUDIO_EXTENSIONS: &[&str] = &["mp3", "m4a", "aac", "flac", "wav", "ogg", "oga", "opus", "wma"];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioTrack {
  pub ordinal: usize,
  pub codec: String,
  pub language: Option<String>,
  pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleTrack {
  pub ordinal: usize,
  pub codec: String,
  pub language: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Probe {
  #[serde(rename = "videoCodec", default)]
  pub video_codec: Option<String>,
  #[serde(rename = "audioCodec", default)]
  pub audio_codec: Option<String>,
  #[serde(rename = "videoWidth", default)]
  pub video_width: Option<u32>,
  #[serde(rename = "videoHeight", default)]
  pub video_height: Option<u32>,
  #[serde(rename = "videoBitrate", default)]
  pub video_bitrate: Option<u64>,
  #[serde(rename = "audioBitrate", default)]
  pub audio_bitrate: Option<u64>,
  #[serde(rename = "needsAudioTranscode", default)]
  pub needs_audio_transcode: bool,
  #[serde(default)]
  pub duration: Option<f64>,
  #[serde(default)]
  pub audios: Vec<AudioTrack>,
  #[serde(default)]
  pub subtitles: Vec<SubtitleTrack>,
  #[serde(rename = "mediaTitle", default)]
  pub media_title: Option<String>,
  #[serde(default)]
  pub show: Option<String>,
  #[serde(default)]
  pub season: Option<u32>,
  #[serde(default)]
  pub episode: Option<u32>,
  #[serde(default)]
  pub year: Option<u32>,
  #[serde(rename = "probedAt", default)]
  pub probed_at: Option<i64>,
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

fn parse_metadata(text: &str) -> HashMap<String, String> {
  let mut metadata = HashMap::new();
  let mut in_metadata = false;
  let mut parsed_global = false;
  let mut seen_input = false;
  let mut seen_stream = false;
  for line in text.lines() {
    let trimmed = line.trim();
    if trimmed.starts_with("Input #") {
      seen_input = true;
      continue;
    }
    if trimmed.starts_with("Stream #") {
      seen_stream = true;
      in_metadata = false;
      continue;
    }
    if trimmed == "Metadata:" {
      if parsed_global || !seen_input || seen_stream {
        break;
      }
      in_metadata = true;
      parsed_global = true;
      continue;
    }
    if !in_metadata {
      continue;
    }
    if trimmed.is_empty() || !line.starts_with("    ") {
      in_metadata = false;
      continue;
    }
    let Some((key, value)) = line.trim().split_once(':') else {
      continue;
    };
    let key = key.trim().to_ascii_lowercase().replace([' ', '-'], "_");
    let value = value.trim();
    if key.is_empty() || value.is_empty() {
      continue;
    }
    metadata.entry(key).or_insert_with(|| value.to_string());
  }
  metadata
}

fn first_number(value: &str) -> Option<u32> {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"\d+").unwrap());
  re.find(value)?.as_str().parse().ok()
}

fn first_year(value: &str) -> Option<u32> {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"(?:19|20)\d{2}").unwrap());
  re.find(value)?.as_str().parse().ok()
}

fn parse_dimensions(line: &str) -> Option<(u32, u32)> {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"(?:^|[^0-9])(\d{2,5})x(\d{2,5})(?:[^0-9]|$)").unwrap());
  let captures = re.captures(line)?;
  let width = captures.get(1)?.as_str().parse().ok()?;
  let height = captures.get(2)?.as_str().parse().ok()?;
  Some((width, height))
}

fn parse_bitrate(line: &str) -> Option<u64> {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r"(\d+(?:\.\d+)?)\s*kb/s").unwrap());
  let captures = re.captures(line)?;
  let kbps: f64 = captures.get(1)?.as_str().parse().ok()?;
  Some((kbps * 1000.0).round() as u64)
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

  let video_line = text.lines().find(|line| {
    let trimmed = line.trim();
    trimmed.starts_with("Stream #") && trimmed.contains(": Video:")
  });
  let audio_line = text.lines().find(|line| {
    let trimmed = line.trim();
    trimmed.starts_with("Stream #") && trimmed.contains(": Audio:")
  });
  let (video_width, video_height) = match video_line.and_then(parse_dimensions) {
    Some((width, height)) => (Some(width), Some(height)),
    None => (None, None),
  };
  let video_bitrate = video_line.and_then(parse_bitrate);
  let audio_bitrate = audio_line.and_then(parse_bitrate);

  let metadata = parse_metadata(text);
  let media_title = metadata
    .get("title")
    .or_else(|| metadata.get("originaltitle"))
    .or_else(|| metadata.get("original_title"))
    .or_else(|| metadata.get("sort_title"))
    .or_else(|| metadata.get("sorttitle"))
    .cloned();
  let show = metadata
    .get("show")
    .or_else(|| metadata.get("series"))
    .or_else(|| metadata.get("tvshow"))
    .or_else(|| metadata.get("tv_show"))
    .or_else(|| metadata.get("program"))
    .cloned();
  let season = metadata
    .get("season")
    .or_else(|| metadata.get("season_number"))
    .or_else(|| metadata.get("seasonnumber"))
    .or_else(|| metadata.get("season_num"))
    .and_then(|value| first_number(value));
  let episode = metadata
    .get("episode")
    .or_else(|| metadata.get("episode_id"))
    .or_else(|| metadata.get("episode_sort"))
    .or_else(|| metadata.get("episode_number"))
    .or_else(|| metadata.get("episodenumber"))
    .or_else(|| metadata.get("episode_num"))
    .and_then(|value| first_number(value));
  let year = metadata
    .get("year")
    .or_else(|| metadata.get("date"))
    .or_else(|| metadata.get("release_date"))
    .or_else(|| metadata.get("releasedate"))
    .or_else(|| metadata.get("originaldate"))
    .and_then(|value| first_year(value));

  Some(Probe {
    video_codec: video.map(|stream| stream.codec.clone()),
    audio_codec: audio.map(|stream| stream.codec.clone()),
    video_width,
    video_height,
    video_bitrate,
    audio_bitrate,
    needs_audio_transcode: audio
      .map(|stream| !DIRECT_AUDIO_CODECS.contains(&stream.codec.as_str()))
      .unwrap_or(false),
    duration,
    audios,
    subtitles,
    media_title,
    show,
    season,
    episode,
    year,
    probed_at: None,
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
  static AV1_RE: OnceLock<Regex> = OnceLock::new();
  let hevc = HEVC_RE.get_or_init(|| {
    Regex::new(r"(?i)(?:^|[^a-z0-9])(?:x265|h[ ._-]?265|hevc)(?:$|[^a-z0-9])").unwrap()
  });
  let av1 = AV1_RE.get_or_init(|| {
    Regex::new(r"(?i)(?:^|[^a-z0-9])(?:av1|av01)(?:$|[^a-z0-9])").unwrap()
  });
  hevc.is_match(file_name) || av1.is_match(file_name)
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

const SCALE_FILTER: &str = "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HardwareEncoderKind {
  Nvenc,
  Qsv,
  Vaapi,
  Amf,
  VideoToolbox,
  V4l2m2m,
}

impl HardwareEncoderKind {
  pub fn name(self) -> &'static str {
    match self {
      Self::Nvenc => "nvenc",
      Self::Qsv => "qsv",
      Self::Vaapi => "vaapi",
      Self::Amf => "amf",
      Self::VideoToolbox => "videotoolbox",
      Self::V4l2m2m => "v4l2m2m",
    }
  }

  pub fn label(self) -> &'static str {
    match self {
      Self::Nvenc => "NVIDIA NVENC",
      Self::Qsv => "Intel Quick Sync",
      Self::Vaapi => "VA-API",
      Self::Amf => "AMD AMF",
      Self::VideoToolbox => "VideoToolbox",
      Self::V4l2m2m => "V4L2 M2M",
    }
  }

  fn encoder_name(self) -> &'static str {
    match self {
      Self::Nvenc => "h264_nvenc",
      Self::Qsv => "h264_qsv",
      Self::Vaapi => "h264_vaapi",
      Self::Amf => "h264_amf",
      Self::VideoToolbox => "h264_videotoolbox",
      Self::V4l2m2m => "h264_v4l2m2m",
    }
  }
}

#[derive(Debug, Clone)]
pub struct HardwareEncoder {
  pub kind: HardwareEncoderKind,
  pub device: Option<PathBuf>,
}

impl HardwareEncoder {
  pub fn name(&self) -> &'static str {
    self.kind.name()
  }

  pub fn label(&self) -> &'static str {
    self.kind.label()
  }

  fn global_args(&self) -> Vec<String> {
    match self.kind {
      HardwareEncoderKind::Vaapi => {
        let device = self
          .device
          .as_ref()
          .map(|path| path.to_string_lossy().to_string())
          .unwrap_or_else(|| "/dev/dri/renderD128".to_string());
        vec![
          "-init_hw_device".into(),
          format!("vaapi=va:{device}"),
          "-filter_hw_device".into(),
          "va".into(),
        ]
      }
      _ => Vec::new(),
    }
  }

  fn video_args(&self, scale_filter: &str) -> Vec<String> {
    match self.kind {
      HardwareEncoderKind::Nvenc => vec![
        "-c:v".into(),
        "h264_nvenc".into(),
        "-preset".into(),
        "p1".into(),
        "-tune".into(),
        "ll".into(),
        "-rc".into(),
        "vbr".into(),
        "-cq".into(),
        "23".into(),
        "-b:v".into(),
        "0".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-vf".into(),
        scale_filter.to_string(),
        "-g".into(),
        "24".into(),
      ],
      HardwareEncoderKind::Qsv => vec![
        "-c:v".into(),
        "h264_qsv".into(),
        "-preset".into(),
        "veryfast".into(),
        "-global_quality".into(),
        "23".into(),
        "-look_ahead".into(),
        "0".into(),
        "-vf".into(),
        scale_filter.to_string(),
        "-g".into(),
        "24".into(),
      ],
      HardwareEncoderKind::Vaapi => vec![
        "-vf".into(),
        format!("{scale_filter},format=nv12,hwupload"),
        "-c:v".into(),
        "h264_vaapi".into(),
        "-qp".into(),
        "23".into(),
        "-g".into(),
        "24".into(),
      ],
      HardwareEncoderKind::Amf => vec![
        "-c:v".into(),
        "h264_amf".into(),
        "-quality".into(),
        "speed".into(),
        "-rc".into(),
        "cqp".into(),
        "-qp_i".into(),
        "23".into(),
        "-qp_p".into(),
        "23".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-vf".into(),
        scale_filter.to_string(),
        "-g".into(),
        "24".into(),
      ],
      HardwareEncoderKind::VideoToolbox => vec![
        "-c:v".into(),
        "h264_videotoolbox".into(),
        "-b:v".into(),
        "5M".into(),
        "-maxrate".into(),
        "8M".into(),
        "-bufsize".into(),
        "10M".into(),
        "-allow_sw".into(),
        "0".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-vf".into(),
        scale_filter.to_string(),
        "-g".into(),
        "24".into(),
      ],
      HardwareEncoderKind::V4l2m2m => vec![
        "-c:v".into(),
        "h264_v4l2m2m".into(),
        "-b:v".into(),
        "4M".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-vf".into(),
        scale_filter.to_string(),
        "-g".into(),
        "24".into(),
      ],
    }
  }
}

fn hardware_candidates() -> Vec<HardwareEncoderKind> {
  if cfg!(target_os = "macos") {
    vec![HardwareEncoderKind::VideoToolbox]
  } else if cfg!(target_os = "windows") {
    vec![
      HardwareEncoderKind::Nvenc,
      HardwareEncoderKind::Qsv,
      HardwareEncoderKind::Amf,
    ]
  } else if cfg!(target_os = "linux") {
    vec![
      HardwareEncoderKind::Nvenc,
      HardwareEncoderKind::Vaapi,
      HardwareEncoderKind::Qsv,
      HardwareEncoderKind::V4l2m2m,
    ]
  } else {
    vec![
      HardwareEncoderKind::Nvenc,
      HardwareEncoderKind::Qsv,
      HardwareEncoderKind::Vaapi,
      HardwareEncoderKind::Amf,
      HardwareEncoderKind::VideoToolbox,
      HardwareEncoderKind::V4l2m2m,
    ]
  }
}

fn vaapi_device() -> Option<PathBuf> {
  if let Ok(value) = std::env::var("STREAMI_VAAPI_DEVICE") {
    let path = PathBuf::from(value);
    if path.exists() {
      return Some(path);
    }
  }
  let mut candidates: Vec<PathBuf> = std::fs::read_dir("/dev/dri")
    .ok()?
    .filter_map(|entry| {
      let path = entry.ok()?.path();
      let name = path.file_name()?.to_str()?;
      if name.starts_with("renderD") {
        Some(path)
      } else {
        None
      }
    })
    .collect();
  candidates.sort();
  candidates.into_iter().next()
}

async fn test_hardware_encoder(ffmpeg: &Path, encoder: &HardwareEncoder) -> bool {
  let mut args: Vec<String> = vec![
    "-hide_banner".into(),
    "-loglevel".into(),
    "error".into(),
    "-nostdin".into(),
  ];
  args.extend(encoder.global_args());
  args.extend([
    "-f".into(),
    "lavfi".into(),
    "-i".into(),
    "color=c=black:s=256x144:r=24:d=0.2".into(),
    "-an".into(),
  ]);
  args.extend(encoder.video_args(SCALE_FILTER));
  args.extend([
    "-frames:v".into(),
    "3".into(),
    "-f".into(),
    "null".into(),
    "-".into(),
  ]);
  let mut command = Command::new(ffmpeg);
  command
    .args(&args)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .kill_on_drop(true);
  matches!(
    tokio::time::timeout(Duration::from_secs(8), command.status()).await,
    Ok(Ok(status)) if status.success()
  )
}

pub async fn detect_hardware_encoder(ffmpeg: &Path) -> Option<HardwareEncoder> {
  let mut list_command = Command::new(ffmpeg);
  list_command
    .args(["-hide_banner", "-encoders"])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
  let output = tokio::time::timeout(Duration::from_secs(5), list_command.output())
    .await
    .ok()?
    .ok()?;
  let text = format!(
    "{}\n{}",
    String::from_utf8_lossy(&output.stdout),
    String::from_utf8_lossy(&output.stderr)
  );
  for kind in hardware_candidates() {
    if !text
      .lines()
      .any(|line| line.split_whitespace().any(|token| token == kind.encoder_name()))
    {
      continue;
    }
    let device = if kind == HardwareEncoderKind::Vaapi {
      match vaapi_device() {
        Some(device) => Some(device),
        None => continue,
      }
    } else {
      None
    };
    let encoder = HardwareEncoder { kind, device };
    if test_hardware_encoder(ffmpeg, &encoder).await {
      return Some(encoder);
    }
  }
  None
}

pub fn transcode_args(
  input: &str,
  video: bool,
  start: f64,
  audio_index: usize,
  hardware: Option<&HardwareEncoder>,
) -> Vec<String> {
  let mut args: Vec<String> = vec![
    "-hide_banner".into(),
    "-loglevel".into(),
    "error".into(),
    "-nostdin".into(),
  ];
  if video {
    if let Some(encoder) = hardware {
      args.extend(encoder.global_args());
    }
  }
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
    if let Some(encoder) = hardware {
      args.extend(encoder.video_args(SCALE_FILTER));
    } else {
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
        SCALE_FILTER.into(),
        "-g".into(),
        "24".into(),
      ]);
    }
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

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn parses_embedded_media_tags() {
    let text = r#"Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'test.mp4':
  Metadata:
    major_brand     : isom
    title           : The Mentalist
    date            : 2008-09-23
    show            : The Mentalist
    episode_sort    : 7
    season_number   : 1
  Duration: 00:00:01.00, start: 0.000000, bitrate: 19 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 64x64, 8 kb/s, 25 fps, 25 tbr, 12800 tbn (default)
      Metadata:
        handler_name    : VideoHandler
        title           : Stream Title
"#;
    let probe = parse_probe(text).unwrap();
    assert_eq!(probe.media_title.as_deref(), Some("The Mentalist"));
    assert_eq!(probe.show.as_deref(), Some("The Mentalist"));
    assert_eq!(probe.season, Some(1));
    assert_eq!(probe.episode, Some(7));
    assert_eq!(probe.year, Some(2008));
  }

  #[test]
  fn parses_movie_metadata_tags() {
    let text = r#"Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'movie.mp4':
  Metadata:
    title           : From Beijing with Love
    date            : 1994-01-01
  Duration: 00:01:00.00, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720, 800 kb/s, 25 fps
  Stream #0:1[0x2](eng): Audio: aac (LC), 48000 Hz, stereo, fltp, 128 kb/s
"#;
    let probe = parse_probe(text).unwrap();
    assert_eq!(probe.media_title.as_deref(), Some("From Beijing with Love"));
    assert_eq!(probe.show, None);
    assert_eq!(probe.season, None);
    assert_eq!(probe.episode, None);
    assert_eq!(probe.year, Some(1994));
    assert_eq!(probe.video_width, Some(1280));
    assert_eq!(probe.video_height, Some(720));
    assert_eq!(probe.video_bitrate, Some(800_000));
    assert_eq!(probe.audio_bitrate, Some(128_000));
  }

  fn has_pair(args: &[String], first: &str, second: &str) -> bool {
    args.windows(2).any(|pair| pair[0] == first && pair[1] == second)
  }

  #[test]
  fn transcode_args_use_software_by_default() {
    let args = transcode_args("input.mkv", true, 0.0, 0, None);
    assert!(has_pair(&args, "-c:v", "libx264"));
    assert!(!args.iter().any(|arg| arg.contains("nvenc")));
  }

  #[test]
  fn transcode_args_use_hardware_encoder_when_available() {
    let nvenc = HardwareEncoder {
      kind: HardwareEncoderKind::Nvenc,
      device: None,
    };
    let args = transcode_args("input.mkv", true, 0.0, 0, Some(&nvenc));
    assert!(has_pair(&args, "-c:v", "h264_nvenc"));
    assert!(!args.iter().any(|arg| arg == "libx264"));

    let vaapi = HardwareEncoder {
      kind: HardwareEncoderKind::Vaapi,
      device: Some(PathBuf::from("/dev/dri/renderD128")),
    };
    let args = transcode_args("input.mkv", true, 0.0, 0, Some(&vaapi));
    assert!(has_pair(&args, "-init_hw_device", "vaapi=va:/dev/dri/renderD128"));
    assert!(has_pair(&args, "-c:v", "h264_vaapi"));
    assert!(args.iter().any(|arg| arg.contains("hwupload")));
  }

  #[test]
  fn hardware_encoder_args_cover_all_encoders() {
    for kind in [
      HardwareEncoderKind::Nvenc,
      HardwareEncoderKind::Qsv,
      HardwareEncoderKind::Vaapi,
      HardwareEncoderKind::Amf,
      HardwareEncoderKind::VideoToolbox,
      HardwareEncoderKind::V4l2m2m,
    ] {
      let encoder = HardwareEncoder {
        kind,
        device: if kind == HardwareEncoderKind::Vaapi {
          Some(PathBuf::from("/dev/dri/renderD128"))
        } else {
          None
        },
      };
      let args = transcode_args("input.mkv", true, 0.0, 0, Some(&encoder));
      assert!(has_pair(&args, "-c:v", kind.encoder_name()));
      assert!(!args.iter().any(|arg| arg == "libx264"));
    }
  }

  #[cfg(unix)]
  #[tokio::test]
  async fn detects_available_hardware_encoder_from_ffmpeg_output() {
    use std::os::unix::fs::PermissionsExt;
    let path = std::env::temp_dir().join(format!("streami-fake-ffmpeg-{}.sh", std::process::id()));
    std::fs::write(
      &path,
      "#!/bin/sh\nif [ \"$2\" = \"-encoders\" ]; then\n  echo ' V....D h264_nvenc NVIDIA NVENC'\n  echo ' V....D h264_qsv Intel Quick Sync'\n  echo ' V....D h264_vaapi VA-API'\n  echo ' V....D h264_amf AMD AMF'\n  echo ' V....D h264_videotoolbox VideoToolbox'\n  echo ' V....D h264_v4l2m2m V4L2 M2M'\n  exit 0\nfi\nexit 0\n",
    )
    .unwrap();
    let mut permissions = std::fs::metadata(&path).unwrap().permissions();
    permissions.set_mode(0o755);
    std::fs::set_permissions(&path, permissions).unwrap();
    let encoder = detect_hardware_encoder(&path).await;
    let _ = std::fs::remove_file(&path);
    assert!(encoder.is_some());
  }

  #[tokio::test]
  async fn detects_bundled_ffmpeg_without_panicking() {
    let Some(ffmpeg) = resolve_ffmpeg_path(None) else {
      return;
    };
    if let Some(encoder) = detect_hardware_encoder(&ffmpeg).await {
      assert!(!encoder.name().is_empty());
    }
  }

  #[test]
  fn transcode_args_ignore_hardware_for_audio_only() {
    let nvenc = HardwareEncoder {
      kind: HardwareEncoderKind::Nvenc,
      device: None,
    };
    let args = transcode_args("input.mkv", false, 0.0, 0, Some(&nvenc));
    assert!(has_pair(&args, "-c:v", "copy"));
    assert!(!args.iter().any(|arg| arg.contains("nvenc")));
  }

  #[test]
  fn ignores_stream_metadata_titles() {
    let text = r#"Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'movie.mp4':
  Duration: 00:01:00.00, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720, 800 kb/s, 25 fps
      Metadata:
        title           : Stream Title
"#;
    let probe = parse_probe(text).unwrap();
    assert_eq!(probe.media_title, None);
    assert_eq!(probe.show, None);
  }
}
