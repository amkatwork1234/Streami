# Streami

A local desktop app for streaming torrent videos and saving the ones you want to
keep. No accounts, no sign-ups, no Streami servers: your library, downloads and
settings stay on your computer.

Streami does not host or index content itself. Browse queries public
third-party services (Cinemeta, Torrentio, AniList) and subtitle search queries
OpenSubtitles; Streami only plays torrents you choose, so use it with material
you have the right to access.

The current app is built with **Tauri 2** (Rust backend, vanilla HTML/CSS/JS
renderer). The earlier Electron implementation remains in `src/main/` for the
legacy smoke/playback tests, but it is not the app built by
`npm run tauri:build`.

## What you can do

- **Browse** movies and series from public catalogs, search by title, filter by
  genre, and load more results a page at a time.
- **Anime tab** for discovering anime titles, with genre filters and Load more
  pagination.
- **Torrent filters**: narrow a title's torrent options by quality, provider,
  or minimum seeders, then clear the filters to see everything again.
- **Watchlist and Favorites**: save any Browse title to your Watchlist or
  Favorites and reopen it from the Browse tabs.
- **Stream** a video while it downloads, or **download** it for later.
- **Library** keeps everything you saved together, with posters, in one place.
- **Resume playback**: Streami remembers where you stopped in Library videos
  and torrent files, shows a **Continue watching** row in the Library, and lets
  you start over from the beginning.
- **Next episode**: when an episode ends, Streami offers the next one with a
  5-second countdown (or plays it automatically) and can skip ahead from the
  Watch view.
- **Library tools**: search by title, filter Movies or Series, sort by
  recently added, title, or size, and reveal any item or episode in your file
  manager with **Show in folder**.
- **Add your own videos**: choose a local video file or import a folder from
  the Library. Local files stay where they are and play in the built-in player
  with sidecar, embedded, online or opened subtitle files.
- **Metadata matching**: match local videos to Cinemeta/AniList titles, pick
  from candidate matches, bulk-match unmatched items, and read embedded title,
  show, season, episode and year tags when available. Matched posters and
  thumbnails are cached for offline browsing.
- **Drag and drop**: drop a `.torrent` file or a magnet link anywhere in the
  window to add it without leaving the current view.
- **Magnet links**: click a `magnet:` link to open Streami and add the torrent.
  Packaged builds register Streami as the system magnet handler.
- **Playback speed**: choose 0.5x–2x in either player, or use `[` / `]` to
  slow down or speed up and `0` to reset. The chosen speed is remembered.
- **Picture-in-Picture**: pop either player into a floating window with the
  PiP button or `P`; playback keeps going while you browse the Library.
- **Subtitles**: use sidecar subtitle files from a torrent, embedded tracks
  and sidecar files for Library videos, search online, open your own `.srt` /
  `.vtt` / `.ass` / `.ssa` file, and nudge their position or timing while
  watching. A matching local sidecar or embedded subtitle is selected
  automatically without an online search. Manual online search keeps a results
  picker and recent search history.
- **Audio track** selection for torrents and Library videos with more than one
  audio track, including direct-play files (selecting a non-default track
  converts on the fly).
- **Automatic conversion** for audio formats the built-in player cannot play
  (AC-3, DTS and similar), and for video codecs it cannot decode (HEVC and
  similar are converted to H.264 720p). Hardware-accelerated encoding is used
  when available and falls back to software automatically.
- **Download queue** so only a few downloads run at once (configurable), with
  pause/resume, cancel, up/down queue controls, retry, and a total download
  speed limit.
- **Torrent details and media info** panels for inspecting a torrent's files,
  trackers, peers, speeds and the current video's codecs, resolution, bitrates
  and audio tracks.
- **Optional subtitle translation addon** installed from Settings; the default
  build ships with no addons enabled.
- **Updates**: desktop builds check GitHub Releases for signed updates and can
  download and install them from Settings.
- Day and night themes, close-to-tray, and a cache manager.

## Install

Streami is a Tauri app. The release workflow publishes Linux AppImage, Windows
NSIS installer and Android arm64 APK builds on GitHub Releases; local desktop
builds are produced with `npm run tauri:build` (see
[Build and run it yourself](#build-and-run-it-yourself)).

- **Linux**: run the `Streami-*.AppImage` from the release. If it does not
  start, your system is probably missing FUSE 2 (`libfuse2` / `libfuse2t64`);
  use `APPIMAGE_EXTRACT_AND_RUN=1` or run the unpacked binary instead.
- **Windows**: run the `Streami-*-windows-x64-setup.exe` NSIS installer. The
  release build downloads a static ffmpeg and bundles it for Windows.
- **Android**: install the `Streami-*-android-arm64.apk` (signed when the
  Android keystore secrets are configured, otherwise unsigned). Android
  updates are installed from a new APK.
- **Desktop updates**: Linux, Windows and macOS builds check the latest GitHub Release
  manifest. Open **Settings → Updates** to check, download and install a signed
  update; Streami restarts after installing.
- **macOS**: download the DMG for your Mac (`macos-aarch64` for Apple Silicon,
  `macos-x86_64` for Intel) and drag Streami into Applications. The build is
  ad-hoc signed but not notarized, so on first launch use right-click → Open
  (or clear quarantine). macOS builds bundle a static ffmpeg and support desktop
  auto-update.

Linux is the primary tested desktop platform; macOS builds are produced by the
release workflow but have not been run locally on this Linux machine.

## First steps

1. Open **Browse** and pick a movie, series or anime title.
2. Choose a torrent option from the list.
3. Play a file to stream it, or press the download button to save it.
4. Saved files appear in **Library**, where you can watch them offline.

You can also paste a magnet link, open a `.torrent` file, drag and drop a
`.torrent` file or magnet link anywhere in the window, or click a `magnet:`
link to open Streami and add it.

## Player controls

| Key | Action |
| --- | --- |
| `Space` | Play / pause |
| `Left` / `Right` | Seek 10 seconds |
| `Up` / `Down` | Volume |
| `M` | Mute |
| `[` / `]` | Slower / faster playback |
| `0` | Reset playback speed to 1x |
| `P` | Toggle Picture-in-Picture |
| `F11` or double-click | Fullscreen (`Esc` exits) |

Subtitles, audio tracks and subtitle timing are in the toolbar under the video.

## Where things are stored

- **App data** (settings, library list, torrent state, saved `.torrent` files,
  converted-video cache, codec-probe cache, addons):
  `~/.local/share/app.streami.desktop` on Linux,
  `%APPDATA%\app.streami.desktop` on Windows, and
  `~/Library/Application Support/app.streami.desktop` on macOS.
- **Downloads**: `~/Videos/Streami` by default. The sidebar has an
  **Open folder** button. Cached posters and thumbnails live under
  `<downloads>/.streami/`.
- **Overrides**: `STREAMI_DATA_DIR` and `STREAMI_DOWNLOAD_DIR` change the data
  and download directories; `STREAMI_FFMPEG` selects a specific ffmpeg binary.

Streami has no accounts, telemetry, or servers of its own. Network traffic goes
to torrent peers and trackers, plus the public catalog and subtitle services
used by Browse and subtitle search (Cinemeta, Torrentio, AniList, OpenSubtitles)
and their poster image hosts. Catalog, anime and Torrentio responses are cached
in memory for a short time to make navigation faster. Converted-video,
codec-probe and stream caches can be cleared in Settings; codec-probe entries
older than 30 days are pruned automatically.

## Settings

- Theme (day / night)
- Close to tray
- Maximum simultaneous downloads
- Download speed limit
- Auto-match local videos
- Hardware-accelerated transcoding
- Preferred subtitle language
- Subtitle position, sync, size and background
- Remember volume
- Cache management (converted videos, codec probes, stream cache)
- Updates (check for and install signed desktop updates)
- Addons (optional subtitle translation)

## Addons

Addons are optional packages installed from **Settings → Addons**. The default
build ships with no addons enabled. The bundled `subtitle-translate` addon
translates the active subtitle track on demand; see
[`addons/README.md`](addons/README.md) for details.

## Troubleshooting

- **Slow loading or streaming**: a VPN can slow or block peer-to-peer traffic.
  Try again with the VPN off to check.
- **AppImage will not launch**: install FUSE 2 (`libfuse2` / `libfuse2t64`),
  or run with `APPIMAGE_EXTRACT_AND_RUN=1`.
- **A video will not play**: HEVC and several other video codecs are converted
  to H.264 720p automatically (this is CPU-heavy and needs ffmpeg). AV1 and
  other codecs are copied as-is and may still fail on some systems.
- **No sound**: AC-3, DTS and similar audio is converted to AAC automatically;
  this needs ffmpeg (bundled on Linux x64, otherwise set `STREAMI_FFMPEG` or
  install `ffmpeg` on `PATH`).
- **Hardware transcoding**: enable it in Settings; Streami probes the available
  encoder and falls back to software if hardware encoding fails. The bundled
  Linux ffmpeg exposes limited hardware encoders; use a system ffmpeg via
  `STREAMI_FFMPEG` for NVENC/QSV/VAAPI/AMF support. macOS uses VideoToolbox
  when available.
- **macOS will not open**: the build is ad-hoc signed but not notarized.
  Right-click Streami.app → Open, or run
  `xattr -dr com.apple.quarantine /Applications/Streami.app`.

## Build and run it yourself

### Prerequisites

- Node 22+ and Rust (stable)
- Linux: WebKitGTK 4.1 and Tauri build dependencies, for example on Ubuntu:
  `sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils`
- macOS: Xcode Command Line Tools. Local macOS builds need `ffmpeg` on `PATH`
  or `STREAMI_FFMPEG`; release builds download and bundle a static ffmpeg.
- Install JS dependencies with `npm install` (or `bun install`; the committed
  lockfile is `bun.lock`).

### Run from source

```bash
npm run tauri:dev
```

This starts the Tauri desktop app with the renderer from `src/renderer/`.
Source edits show up on the next launch when running from source.

### Build a standalone app

```bash
npm run tauri:build
```

The Linux AppImage is written under
`src-tauri/target/release/bundle/appimage/`. `ffmpeg`
(`vendor/ffmpeg/linux-x64/`) is bundled as a Tauri resource so audio/video
conversion works in the packaged app on Linux x64.

### Checks and tests

```bash
npm run check:versions
cargo check --offline --manifest-path src-tauri/Cargo.toml
cargo test --offline --manifest-path src-tauri/Cargo.toml
node --check src/renderer/tauri-shim.js
node --check src/renderer/app.js
npm test
```

`npm test` runs the offline smoke test for the legacy Electron service.
`npm run test:player` runs the legacy Electron playback test. The current
Tauri backend is covered by `cargo test`.

### Releases

`.github/workflows/ci.yml` runs version checks, renderer syntax checks, the
smoke test, `cargo check` and `cargo test` on pushes and pull requests, plus
macOS checks and an Android debug APK build.
`.github/workflows/release.yml` builds the Linux AppImage, Windows NSIS
installer, macOS DMG/app archive (Apple Silicon and Intel) and Android arm64
APK for tags matching `v*` (for example `v0.1.0`), verifies that the tag
matches the app version, and publishes a GitHub Release with checksums and
`latest.json`. The Windows job downloads a static ffmpeg into
`vendor/ffmpeg/win32-x64/`; the macOS jobs download static ffmpeg builds into
`vendor/ffmpeg/darwin-arm64/` and `vendor/ffmpeg/darwin-x64/` before building.

Desktop auto-update requires the `TAURI_SIGNING_PRIVATE_KEY` repository secret
(the matching public key is in `src-tauri/tauri.conf.json`; set
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` too if the key has a password). The Linux,
Windows and macOS jobs sign their updater artifacts, and the release job runs
`scripts/generate-update-manifest.mjs` to build `latest.json` from the
signatures for `linux-x86_64`, `windows-x86_64`, `darwin-aarch64` and
`darwin-x86_64`. Without the signing secret the release workflow fails rather
than publishing an unsigned update manifest. Android updates are installed from
the APK.

All three version files (`package.json`, `src-tauri/Cargo.toml` and
`src-tauri/tauri.conf.json`) must stay in sync; `npm run check:versions`
enforces this.

## For developers

See [`AGENTS.md`](AGENTS.md) for the project structure, commands, invariants
and testing notes. `HANDOFF.md` contains historical notes from earlier
Electron debugging sessions.
