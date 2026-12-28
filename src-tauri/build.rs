fn main() {
  tauri_build::try_build(
    tauri_build::Attributes::new().plugin(
      "streami-player",
      tauri_build::InlinedPlugin::new()
        .commands(&[
          "load",
          "play",
          "pause",
          "seek",
          "set_speed",
          "stop",
          "set_rect",
          "set_fullscreen",
          "select_audio",
          "select_subtitle",
          "consume_magnets",
          "set_subtitle_text",
          "set_subtitle_style",
        ])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
    ),
  )
  .expect("failed to run tauri-build");
}
