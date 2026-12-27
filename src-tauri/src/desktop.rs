use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::bail;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::state::lock;

const INSTANCE_FILE: &str = "instance.json";

pub fn extract_magnet_url(value: &str) -> Option<String> {
  static RE: OnceLock<Regex> = OnceLock::new();
  let re = RE.get_or_init(|| Regex::new(r#"(?i)magnet:\?[^\s"'<>]+"#).unwrap());
  re.find(value).map(|found| found.as_str().to_string())
}

pub fn collect_magnet_urls<I, S>(args: I) -> Vec<String>
where
  I: IntoIterator<Item = S>,
  S: AsRef<str>,
{
  let mut magnets = Vec::new();
  for arg in args {
    if let Some(magnet) = extract_magnet_url(arg.as_ref()) {
      if !magnets.contains(&magnet) {
        magnets.push(magnet);
      }
    }
  }
  magnets
}

pub struct DesktopState {
  pub tray_available: AtomicBool,
  pub quitting: AtomicBool,
}

impl DesktopState {
  pub fn new() -> Self {
    Self {
      tray_available: AtomicBool::new(false),
      quitting: AtomicBool::new(false),
    }
  }
}

pub struct MagnetQueue {
  pending: Mutex<Vec<String>>,
  renderer_ready: AtomicBool,
  app_handle: OnceLock<AppHandle>,
}

impl MagnetQueue {
  pub fn new() -> Self {
    Self {
      pending: Mutex::new(Vec::new()),
      renderer_ready: AtomicBool::new(false),
      app_handle: OnceLock::new(),
    }
  }

  pub fn attach(&self, handle: AppHandle) {
    let _ = self.app_handle.set(handle);
  }

  pub fn queue(&self, raw: &str) {
    let Some(magnet) = extract_magnet_url(raw) else {
      return;
    };
    {
      let mut pending = lock(&self.pending);
      if !pending.iter().any(|item| item == &magnet) {
        pending.push(magnet);
      }
    }
    if let Some(handle) = self.app_handle.get() {
      show_main_window(handle);
    }
    self.flush();
  }

  pub fn flush(&self) {
    if !self.renderer_ready.load(Ordering::SeqCst) {
      return;
    }
    let Some(handle) = self.app_handle.get() else {
      return;
    };
    let magnets = {
      let mut pending = lock(&self.pending);
      std::mem::take(&mut *pending)
    };
    for magnet in magnets {
      let _ = handle.emit("app:open-magnet", magnet);
    }
  }

  pub fn set_renderer_ready(&self, ready: bool) {
    self.renderer_ready.store(ready, Ordering::SeqCst);
    if ready {
      self.flush();
    }
  }
}

pub fn show_main_window(app: &AppHandle) {
  let Some(window) = app.get_webview_window("main") else {
    return;
  };
  #[cfg(desktop)]
  if window.is_minimized().unwrap_or(false) {
    let _ = window.unminimize();
  }
  let _ = window.show();
  let _ = window.set_focus();
}

#[derive(Debug, Serialize, Deserialize)]
struct InstanceInfo {
  pid: u32,
  port: u16,
  token: String,
}

pub struct InstanceLock {
  lock_path: PathBuf,
}

impl Drop for InstanceLock {
  fn drop(&mut self) {
    let _ = std::fs::remove_file(&self.lock_path);
  }
}

pub enum InstanceAcquisition {
  Primary(InstanceLock),
  Secondary,
}

fn read_instance_info(path: &Path) -> Option<InstanceInfo> {
  let raw = std::fs::read_to_string(path).ok()?;
  let info: InstanceInfo = serde_json::from_str(&raw).ok()?;
  if info.port == 0 || info.token.is_empty() {
    return None;
  }
  Some(info)
}

fn forward_to_instance(info: &InstanceInfo, magnets: &[String]) -> bool {
  let address = SocketAddr::from(([127, 0, 0, 1], info.port));
  let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(800)) else {
    return false;
  };
  let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
  let payload = json!({
    "token": info.token,
    "magnets": magnets,
    "show": true,
  });
  let line = format!("{payload}\n");
  stream.write_all(line.as_bytes()).is_ok()
}

fn spawn_listener<F>(listener: TcpListener, token: String, on_message: F)
where
  F: Fn(Vec<String>) + Send + Sync + 'static,
{
  std::thread::spawn(move || {
    for stream in listener.incoming() {
      let Ok(stream) = stream else {
        continue;
      };
      let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
      let Ok(reader_stream) = stream.try_clone() else {
        continue;
      };
      let mut reader = BufReader::new(reader_stream).take(1024 * 1024);
      let mut line = String::new();
      if reader.read_line(&mut line).is_err() {
        continue;
      }
      let Ok(payload) = serde_json::from_str::<Value>(&line) else {
        continue;
      };
      if payload.get("token").and_then(Value::as_str) != Some(token.as_str()) {
        continue;
      }
      let magnets: Vec<String> = payload
        .get("magnets")
        .and_then(Value::as_array)
        .map(|items| {
          items
            .iter()
            .filter_map(Value::as_str)
            .map(|value| value.to_string())
            .collect()
        })
        .unwrap_or_default();
      on_message(magnets);
    }
  });
}

pub fn acquire_instance<F>(
  data_dir: &Path,
  initial_magnets: &[String],
  on_message: F,
) -> anyhow::Result<InstanceAcquisition>
where
  F: Fn(Vec<String>) + Send + Sync + 'static,
{
  std::fs::create_dir_all(data_dir)?;
  let lock_path = data_dir.join(INSTANCE_FILE);
  for attempt in 0..30 {
    match OpenOptions::new().write(true).create_new(true).open(&lock_path) {
      Ok(mut file) => {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let info = InstanceInfo {
          pid: std::process::id(),
          port,
          token: token.clone(),
        };
        let text = serde_json::to_string(&info)?;
        file.write_all(text.as_bytes())?;
        let _ = file.sync_all();
        spawn_listener(listener, token, on_message);
        return Ok(InstanceAcquisition::Primary(InstanceLock { lock_path }));
      }
      Err(error) if error.kind() == ErrorKind::AlreadyExists => {
        if let Some(info) = read_instance_info(&lock_path) {
          if forward_to_instance(&info, initial_magnets) {
            return Ok(InstanceAcquisition::Secondary);
          }
        }
        if attempt < 15 {
          std::thread::sleep(Duration::from_millis(100));
          continue;
        }
        let _ = std::fs::remove_file(&lock_path);
        std::thread::sleep(Duration::from_millis(20));
      }
      Err(error) => return Err(error.into()),
    }
  }
  bail!("Could not acquire the single-instance lock.")
}

pub fn valid_window_bounds_for_areas(
  bounds: &Value,
  areas: &[(f64, f64, f64, f64)],
) -> Option<(f64, f64, f64, f64)> {
  let x = bounds.get("x")?.as_f64()?;
  let y = bounds.get("y")?.as_f64()?;
  let width = bounds.get("width")?.as_f64()?;
  let height = bounds.get("height")?.as_f64()?;
  if ![x, y, width, height]
    .iter()
    .all(|value| value.is_finite())
  {
    return None;
  }
  if width < 800.0 || height < 600.0 {
    return None;
  }
  let visible = areas.iter().any(|(area_x, area_y, area_width, area_height)| {
    x < area_x + area_width
      && x + width > *area_x
      && y < area_y + area_height
      && y + height > *area_y
  });
  if visible {
    Some((x, y, width, height))
  } else {
    None
  }
}

pub fn valid_window_bounds(
  bounds: &Value,
  monitors: &[tauri::Monitor],
) -> Option<(f64, f64, f64, f64)> {
  let areas: Vec<(f64, f64, f64, f64)> = monitors
    .iter()
    .filter_map(|monitor| {
      let scale = monitor.scale_factor();
      if !scale.is_finite() || scale <= 0.0 {
        return None;
      }
      let area = monitor.work_area();
      Some((
        area.position.x as f64 / scale,
        area.position.y as f64 / scale,
        area.size.width as f64 / scale,
        area.size.height as f64 / scale,
      ))
    })
    .collect();
  valid_window_bounds_for_areas(bounds, &areas)
}

#[cfg(target_os = "linux")]
fn linux_desktop_entry(exec: &str) -> String {
  let escaped = exec.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%");
  format!(
    "[Desktop Entry]\nType=Application\nName=Streami\nComment=Stream torrent videos and save them to watch later\nExec=\"{escaped}\" %U\nIcon=streami\nTerminal=false\nCategories=AudioVideo;Video;\nMimeType=x-scheme-handler/magnet;\nStartupWMClass=streami\n"
  )
}

#[cfg(target_os = "linux")]
fn register_magnet_protocol() {
  if cfg!(debug_assertions) {
    return;
  }
  let override_desktop = std::env::var("STREAMI_DESKTOP_FILE").ok();
  let desktop = override_desktop.clone().unwrap_or_else(|| "Streami.desktop".to_string());
  if override_desktop.is_none() {
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
      let data_home = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")));
      if let Some(data_home) = data_home {
        let dir = data_home.join("applications");
        if std::fs::create_dir_all(&dir).is_ok() {
          let _ = std::fs::write(dir.join(&desktop), linux_desktop_entry(&appimage.to_string_lossy()));
        }
      }
    }
  }
  let _ = std::process::Command::new("xdg-mime")
    .args(["default", &desktop, "x-scheme-handler/magnet"])
    .status();
}

#[cfg(target_os = "windows")]
fn register_magnet_protocol() {
  if cfg!(debug_assertions) {
    return;
  }
  let Ok(exe) = std::env::current_exe() else {
    return;
  };
  let exe = exe.to_string_lossy();
  let _ = std::process::Command::new("reg")
    .args([
      "add",
      "HKCU\\Software\\Classes\\magnet",
      "/ve",
      "/d",
      "URL:Streami Magnet Link",
      "/f",
    ])
    .status();
  let _ = std::process::Command::new("reg")
    .args([
      "add",
      "HKCU\\Software\\Classes\\magnet",
      "/v",
      "URL Protocol",
      "/d",
      "",
      "/f",
    ])
    .status();
  let _ = std::process::Command::new("reg")
    .args([
      "add",
      "HKCU\\Software\\Classes\\magnet\\shell\\open\\command",
      "/ve",
      "/d",
      &format!("\"{exe}\" \"%1\""),
      "/f",
    ])
    .status();
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn register_magnet_protocol() {}

pub fn register_protocol() {
  register_magnet_protocol();
}

#[cfg(desktop)]
fn resize_rgba(
  source: &[u8],
  width: u32,
  height: u32,
  target_width: u32,
  target_height: u32,
) -> Vec<u8> {
  let mut output = vec![0u8; (target_width * target_height * 4) as usize];
  if width == 0 || height == 0 || target_width == 0 || target_height == 0 {
    return output;
  }
  for y in 0..target_height {
    for x in 0..target_width {
      let start_x = x * width / target_width;
      let end_x = (((x + 1) * width / target_width).max(start_x + 1)).min(width);
      let start_y = y * height / target_height;
      let end_y = (((y + 1) * height / target_height).max(start_y + 1)).min(height);
      let mut sums = [0u64; 4];
      let mut count = 0u64;
      for source_y in start_y..end_y {
        for source_x in start_x..end_x {
          let offset = ((source_y * width + source_x) * 4) as usize;
          if offset + 3 < source.len() {
            for channel in 0..4 {
              sums[channel] += source[offset + channel] as u64;
            }
            count += 1;
          }
        }
      }
      let output_offset = ((y * target_width + x) * 4) as usize;
      if count > 0 {
        for channel in 0..4 {
          output[output_offset + channel] = (sums[channel] / count) as u8;
        }
      }
    }
  }
  output
}

#[cfg(desktop)]
fn load_tray_icon() -> Option<tauri::image::Image<'static>> {
  let bytes = include_bytes!("../../assets/icon.png");
  let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
  let mut reader = decoder.read_info().ok()?;
  let mut buffer = vec![0u8; reader.output_buffer_size()?];
  let info = reader.next_frame(&mut buffer).ok()?;
  if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
    return None;
  }
  let rgba = &buffer[..info.buffer_size()];
  let resized = resize_rgba(rgba, info.width, info.height, 32, 32);
  Some(tauri::image::Image::new_owned(resized, 32, 32))
}

#[cfg(desktop)]
fn build_tray(app: &AppHandle, desktop: &Arc<DesktopState>) -> tauri::Result<()> {
  use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
  use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

  let show = MenuItem::with_id(app, "tray-show", "Show Streami", true, None::<&str>)?;
  let separator = PredefinedMenuItem::separator(app)?;
  let quit = MenuItem::with_id(app, "tray-quit", "Quit", true, None::<&str>)?;
  let menu = Menu::with_items(app, &[&show, &separator, &quit])?;
  let quit_desktop = desktop.clone();
  let mut builder = TrayIconBuilder::with_id("main")
    .menu(&menu)
    .tooltip("Streami")
    .show_menu_on_left_click(false)
    .on_menu_event(move |app, event| match event.id.as_ref() {
      "tray-show" => show_main_window(app),
      "tray-quit" => {
        quit_desktop.quitting.store(true, Ordering::SeqCst);
        if let Some(state) = app.try_state::<Arc<crate::state::AppState>>() {
          if let Some(window) = app.get_webview_window("main") {
            crate::desktop::persist_window_bounds(&window, &state);
          }
        }
        app.exit(0);
      }
      _ => {}
    })
    .on_tray_icon_event(|tray, event| {
      if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
      } = event
      {
        show_main_window(tray.app_handle());
      }
    });
  if let Some(icon) = load_tray_icon() {
    builder = builder.icon(icon);
  }
  builder.build(app)?;
  Ok(())
}

#[cfg(desktop)]
pub fn update_tray(app: &AppHandle, desktop: &Arc<DesktopState>, enabled: bool) -> bool {
  if !enabled {
    let _ = app.remove_tray_by_id("main");
    desktop.tray_available.store(false, Ordering::SeqCst);
    return false;
  }
  if app.tray_by_id("main").is_some() {
    desktop.tray_available.store(true, Ordering::SeqCst);
    return true;
  }
  match build_tray(app, desktop) {
    Ok(()) => {
      desktop.tray_available.store(true, Ordering::SeqCst);
      true
    }
    Err(error) => {
      eprintln!("[streami] tray is not available: {error}");
      let _ = app.remove_tray_by_id("main");
      desktop.tray_available.store(false, Ordering::SeqCst);
      false
    }
  }
}

#[cfg(not(desktop))]
pub fn update_tray(_app: &AppHandle, desktop: &Arc<DesktopState>, _enabled: bool) -> bool {
  desktop.tray_available.store(false, Ordering::SeqCst);
  false
}

pub fn persist_window_bounds(window: &tauri::WebviewWindow, state: &Arc<crate::state::AppState>) {
  if window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
    return;
  }
  let Ok(position) = window.outer_position() else {
    return;
  };
  let Ok(size) = window.outer_size() else {
    return;
  };
  let scale = window.scale_factor().unwrap_or(1.0);
  if !scale.is_finite() || scale <= 0.0 {
    return;
  }
  let bounds = json!({
    "x": position.x as f64 / scale,
    "y": position.y as f64 / scale,
    "width": size.width as f64 / scale,
    "height": size.height as f64 / scale,
  });
  state.update_settings(&json!({ "windowBounds": bounds }));
}

pub fn apply_window_bounds(window: &tauri::WebviewWindow, state: &Arc<crate::state::AppState>) {
  let Some(bounds) = state.window_bounds() else {
    return;
  };
  let mut monitors = window.available_monitors().unwrap_or_default();
  if monitors.is_empty() {
    if let Ok(Some(primary)) = window.primary_monitor() {
      monitors.push(primary);
    }
  }
  let Some((x, y, width, height)) = valid_window_bounds(&bounds, &monitors) else {
    return;
  };
  let _ = window.set_size(tauri::LogicalSize::new(width, height));
  let _ = window.set_position(tauri::LogicalPosition::new(x, y));
}

pub fn schedule_persist_window_bounds(
  window: tauri::WebviewWindow,
  state: Arc<crate::state::AppState>,
  generation: Arc<std::sync::atomic::AtomicU64>,
) {
  let current = generation.fetch_add(1, Ordering::SeqCst) + 1;
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(Duration::from_millis(600)).await;
    if generation.load(Ordering::SeqCst) != current {
      return;
    }
    persist_window_bounds(&window, &state);
  });
}
