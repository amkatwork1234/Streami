use serde_json::{json, Value};
use tauri::AppHandle;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::Emitter;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_updater::UpdaterExt;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn emit_progress(app: &AppHandle, stage: &str, downloaded: u64, total: Option<u64>) {
  let percent = total
    .filter(|value| *value > 0)
    .map(|value| ((downloaded as f64 / value as f64) * 100.0).min(100.0));
  let _ = app.emit(
    "update:progress",
    json!({
      "stage": stage,
      "downloaded": downloaded,
      "total": total,
      "percent": percent,
    }),
  );
}

#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<Value, String> {
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    Ok(match update {
      Some(update) => json!({
        "available": true,
        "version": update.version,
        "currentVersion": update.current_version,
        "date": update.date.map(|value| value.to_string()),
        "body": update.body,
      }),
      None => json!({
        "available": false,
        "currentVersion": env!("CARGO_PKG_VERSION"),
      }),
    })
  }
  #[cfg(any(target_os = "android", target_os = "ios"))]
  {
    let _ = app;
    Err("Updates are not available on this device.".to_string())
  }
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<Value, String> {
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let update = updater
      .check()
      .await
      .map_err(|error| error.to_string())?
      .ok_or_else(|| "Streami is already up to date.".to_string())?;
    let progress_app = app.clone();
    let finish_app = app.clone();
    let mut downloaded = 0u64;
    update
      .download_and_install(
        move |chunk, total| {
          downloaded += chunk as u64;
          emit_progress(&progress_app, "downloading", downloaded, total);
        },
        move || {
          emit_progress(&finish_app, "installing", 0, None);
        },
      )
      .await
      .map_err(|error| error.to_string())?;
    emit_progress(&app, "restarting", 0, None);
    app.restart()
  }
  #[cfg(any(target_os = "android", target_os = "ios"))]
  {
    let _ = app;
    Err("Updates are not available on this device.".to_string())
  }
}
