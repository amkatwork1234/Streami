use serde_json::{json, Value};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{Manager, State, Wry};

pub struct PlayerHandle {
  #[cfg_attr(not(mobile), allow(dead_code))]
  handle: Option<PluginHandle<Wry>>,
}

impl PlayerHandle {
  #[cfg(mobile)]
  async fn call(&self, command: &str, payload: Value) -> Result<Value, String> {
    let Some(handle) = &self.handle else {
      return Err("The native player is only available on Android.".to_string());
    };
    handle
      .run_mobile_plugin_async::<Value>(command, payload)
      .await
      .map_err(|error| error.to_string())
  }

  #[cfg(not(mobile))]
  async fn call(&self, _command: &str, _payload: Value) -> Result<Value, String> {
    Err("The native player is only available on Android.".to_string())
  }

  pub async fn pick_local_video(&self) -> Result<Value, String> {
    self.call("pickLocalVideo", json!({})).await
  }
}

#[tauri::command]
async fn load(
  state: State<'_, PlayerHandle>,
  options: Value,
) -> Result<Value, String> {
  state.call("load", options).await
}

#[tauri::command]
async fn play(state: State<'_, PlayerHandle>) -> Result<Value, String> {
  state.call("play", json!({})).await
}

#[tauri::command]
async fn pause(state: State<'_, PlayerHandle>) -> Result<Value, String> {
  state.call("pause", json!({})).await
}

#[tauri::command]
async fn seek(
  state: State<'_, PlayerHandle>,
  position: f64,
) -> Result<Value, String> {
  state.call("seek", json!({ "position": position })).await
}

#[tauri::command]
async fn set_speed(
  state: State<'_, PlayerHandle>,
  speed: f64,
) -> Result<Value, String> {
  state.call("setSpeed", json!({ "speed": speed })).await
}

#[tauri::command]
async fn stop(state: State<'_, PlayerHandle>) -> Result<Value, String> {
  state.call("stop", json!({})).await
}

#[tauri::command]
async fn set_rect(
  state: State<'_, PlayerHandle>,
  x: f64,
  y: f64,
  width: f64,
  height: f64,
  dpr: f64,
) -> Result<Value, String> {
  state
    .call(
      "setRect",
      json!({ "x": x, "y": y, "width": width, "height": height, "dpr": dpr }),
    )
    .await
}

#[tauri::command]
async fn set_fullscreen(
  state: State<'_, PlayerHandle>,
  fullscreen: bool,
) -> Result<Value, String> {
  state
    .call("setFullscreen", json!({ "fullscreen": fullscreen }))
    .await
}

#[tauri::command]
async fn select_audio(
  state: State<'_, PlayerHandle>,
  index: i32,
) -> Result<Value, String> {
  state.call("selectAudio", json!({ "index": index })).await
}

#[tauri::command]
async fn select_subtitle(
  state: State<'_, PlayerHandle>,
  index: i32,
) -> Result<Value, String> {
  state.call("selectSubtitle", json!({ "index": index })).await
}

#[tauri::command]
async fn consume_magnets(state: State<'_, PlayerHandle>) -> Result<Value, String> {
  state.call("consumeMagnets", json!({})).await
}

#[tauri::command]
async fn set_subtitle_text(
  state: State<'_, PlayerHandle>,
  text: String,
) -> Result<Value, String> {
  state.call("setSubtitleText", json!({ "text": text })).await
}

#[tauri::command]
async fn set_subtitle_style(
  state: State<'_, PlayerHandle>,
  scale: f64,
  background: f64,
  position: f64,
) -> Result<Value, String> {
  state
    .call(
      "setSubtitleStyle",
      json!({ "scale": scale, "background": background, "position": position }),
    )
    .await
}

pub fn init() -> TauriPlugin<Wry> {
  Builder::new("streami-player")
    .invoke_handler(tauri::generate_handler![
      load,
      play,
      pause,
      seek,
      set_speed,
      stop,
      set_rect,
      set_fullscreen,
      select_audio,
      select_subtitle,
      consume_magnets,
      set_subtitle_text,
      set_subtitle_style
    ])
    .setup(|app, api| {
      #[cfg(target_os = "android")]
      let handle = Some(api.register_android_plugin("app.streami.desktop", "StreamiPlayerPlugin")?);
      #[cfg(not(target_os = "android"))]
      let handle: Option<PluginHandle<Wry>> = {
        let _ = api;
        None
      };
      app.manage(PlayerHandle { handle });
      Ok(())
    })
    .build()
}
