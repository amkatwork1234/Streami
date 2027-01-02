# AGENTS.md — Streami

Guide for agents working on this repository. Read this file first.
`HANDOFF.md` is historical Electron debugging history; if anything there
conflicts with this file or the current code, the current code wins.

## What this app is

Streami is a local desktop app built with **Tauri 2**. It streams torrent video
in the app and saves chosen files to a Library for later viewing. It runs
entirely on the user's machine: no accounts, no Streami backend, no telemetry.
Browse and subtitle search call public third-party APIs directly (Cinemeta,
Torrentio, AniList, OpenSubtitles); torrent traffic goes to peers and trackers.

- Backend: Rust in `src-tauri/src/`, Tauri `2.13.1`, `librqbit` for torrents,
  `reqwest` + rustls for HTTP, bundled ffmpeg for probing/transcoding.
- Renderer: plain HTML/CSS/JS in `src/renderer/` (no React, bundler or
  TypeScript). `tauri-shim.js` exposes `window.streami` over Tauri IPC.
- Version: `0.1.0` in `package.json`, `src-tauri/Cargo.toml` and
  `src-tauri/tauri.conf.json`. Keep all three in sync; `npm run check:versions`
  enforces this.
- The earlier Electron implementation remains in `src/main/` and is still used
  by `npm test` and `npm run test:player`. It is not the app built by
  `npm run tauri:build`.

## Quick commands

```bash
# Run the current Tauri app from source
npm run tauri:dev

# Build the Linux AppImage (output under src-tauri/target/release/bundle/)
npm run tauri:build

# Version alignment check
npm run check:versions

# Rust checks/tests
cargo check --offline --manifest-path src-tauri/Cargo.toml
cargo test --offline --manifest-path src-tauri/Cargo.toml

# Renderer syntax
node --check src/renderer/tauri-shim.js
node --check src/renderer/app.js

# Legacy Electron smoke test and playback test
npm test
npm run test:player
```

There is no linter or typechecker. Use `node --check` for JS and `cargo check`
for Rust. Linux builds need WebKitGTK 4.1 and the Tauri build dependencies
(`libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils`).

## File map

| Path | Role |
| --- | --- |
| `src-tauri/src/lib.rs` | Tauri setup, commands, tick loop, single-instance/magnet queue wiring, tray/window lifecycle, shutdown flush. |
| `src-tauri/src/state.rs` | `AppState`: librqbit session, torrents, downloads, Library, playback progress, probe cache, snapshots, cache cleanup, metadata matching, local import. |
| `src-tauri/src/library.rs` | Persisted state/settings structs, path safety, media-name parsing, episode naming, poster URL allowlist, folder scanning. |
| `src-tauri/src/ffmpeg.rs` | ffmpeg path resolution, media probing, codec decisions, transcode arguments, hardware encoder detection/fallback. |
| `src-tauri/src/catalog.rs` | Cinemeta catalog/search/meta and Torrentio streams; shared response cache access. |
| `src-tauri/src/anime.rs` | AniList GraphQL discovery/meta/matching, mapped to IMDb ids via Cinemeta. |
| `src-tauri/src/http.rs` | Shared reqwest client builder and bounded `TtlCache`. |
| `src-tauri/src/subtitles.rs` | Subtitle detection, language hints, WebVTT conversion, online search scoring, host allowlists. |
| `src-tauri/src/media.rs` | Token-protected local HTTP media server: torrent/transcode/local/poster/thumb/addon routes. |
| `src-tauri/src/addons.rs` | Optional addon package validation, install/enable, host-allowlisted fetch proxy. |
| `src-tauri/src/desktop.rs` | Magnet protocol registration, single-instance forwarding, tray, window bounds, desktop integration. |
| `src-tauri/src/updater.rs` | Desktop auto-update commands: check GitHub Release manifest, download/install signed update, progress events, restart. |
| `src-tauri/src/player.rs` | Native mobile player plugin bridge (desktop builds use the HTML video players). |
| `src/renderer/index.html` | Static markup for Browse / Player / Library / Watch / Settings, dialogs, icon sprite, meta CSP. |
| `src/renderer/app.js` | Vanilla JS UI state, IPC calls, rendering, players, subtitles, addons, catalog/anime views. |
| `src/renderer/tauri-shim.js` | Sandboxed `window.streami` API over Tauri IPC; returns `{ ok, data }` or `{ ok: false, error }`. |
| `src/renderer/styles.css` | All styles; dark theme. |
| `src/main/` | Legacy Electron app/service, kept for `npm test` and `npm run test:player`. |
| `src-tauri/tauri.conf.json` | Tauri config: version, window, CSP, deep-link plugin, bundle metadata. |
| `src-tauri/tauri.macos.conf.json` | macOS overlay titlebar, app/DMG targets, minimum macOS version and ad-hoc signing. |
| `src-tauri/tauri.windows.conf.json` | Windows NSIS bundle target and bundled ffmpeg resource mapping. |
| `src-tauri/gen/android/` | Generated Android project, including `MainActivity.kt` (system-bar insets) and the native `StreamiPlayerPlugin.kt` used by the APK build. |
| `src-tauri/capabilities/default.json` | Tauri capability permissions for the main window. |
| `scripts/check-versions.mjs` | Verifies package/Cargo/Tauri versions match. |
| `scripts/generate-update-manifest.mjs` | Builds release `latest.json` from Linux/Windows/macOS updater artifacts and signatures. |
| `scripts/verify-macos-bundle.sh` | Verifies a macOS `.app`/DMG: Info.plist, ad-hoc signature, architecture, bundled ffmpeg and `--self-check`. |
| `.github/workflows/ci.yml` | Desktop checks (version alignment, renderer syntax, smoke test, `cargo check`, `cargo test`), macOS checks and Android debug APK build. |
| `.github/workflows/release.yml` | Tag/manual Linux AppImage, Windows NSIS installer, macOS arm64/Intel DMG and Android arm64 APK release, version/tag validation, checksums, signed updater artifacts and `latest.json`. |
| `vendor/ffmpeg/linux-x64/` | Bundled static ffmpeg and its `LICENSE`; copied as a Tauri resource. |
| `addons/` | Optional addon packages and build script; default build ships no enabled addon. |
| `test/smoke.mjs` | Legacy Electron service smoke test (`npm test`). |
| `test/player-electron.cjs` | Legacy Electron playback test (`npm run test:player`). |

## Data and directories

`lib.rs:resolve_data_dir()` / `resolve_download_dir()` pick paths:

- `dataDir`: Tauri app data dir (Linux: `~/.local/share/app.streami.desktop`),
  or `STREAMI_DATA_DIR`.
- `downloadDir`: `STREAMI_DOWNLOAD_DIR`, else `<Videos>/Streami` on normal
  runs, else `<STREAMI_DATA_DIR>/downloads` when `STREAMI_DATA_DIR` is set.

Inside `dataDir`:

- `state.json`: `{ version: 1, downloads: [...], library: [...], streamProgress: {...}, savedTitles: [...] }`.
  - `downloads[]`: `infoHash`, `name`, `status` (`queued` / `downloading` /
    `paused` / `error`), `startedAt`, `queuedAt`, `fileIndices`, `filesMeta`,
    optional `entity` (`{ id, type, title, poster }` from Browse).
  - `library[]`: `id` (`<infoHash>:<fileIndex>`), `infoHash`, `fileIndex`,
    `title`, `fileName`, `relativePath`, `size`, `mediaType`, `addedAt`, and
    optional `entityId`, `entityType`, `entityTitle`, `posterUrl`, `posterPath`,
    `season`, `episode`, plus playback fields `progress`, `duration`,
    `lastPlayedAt`. Local videos use `source: 'local'`, an absolute
    `localPath`, `relativePath: ''`, `infoHash: local<sha1>` and
    `fileIndex: 0`. Downloaded episodes are renamed to `Series SxxEyy.ext`;
    posters are cached once under `downloadDir/.streami/posters/`.
  - `streamProgress`: map keyed `<infoHash>:<fileIndex>` with
    `{ position, duration, updatedAt }` for torrent files not yet saved.
    Progress under 5 s or within the last 5% (max 10 s) is cleared; finished
    downloads move progress onto the Library entry.
  - `savedTitles[]`: `id`, `mediaType` (`movie` / `series` / `anime`),
    `title`, `year`, `poster`, `watchlist`, `favorite`, `addedAt`. Toggling
    the last list removes the entry; poster URLs are restricted to
    `images.metahub.space` / `s4.anilist.co`.
- `torrents/<infoHash>.torrent`: saved torrent metadata for restarting a
  download; needed by `resume_downloads`.
- `transcodes/<infoHash>-<fileIndex>[-video][-a<n>]-<size>-<mtime>.mp4`: cached
  converted Library video. The size/mtime suffix invalidates the cache when the
  source changes.
- `probe-cache.json`: ffmpeg codec probe results (codecs, duration, audio
  tracks, subtitle streams, embedded tags) keyed by media id. Entries store a
  `probedAt` unix timestamp; entries older than 30 days are pruned on startup
  and periodically by the tick loop. Writes are throttled (2 s) and flushed by
  the tick loop, on exit, and at metadata-match boundaries.
- `settings.json`: `closeToTray`, `maxActiveDownloads`, `downloadLimitKbps`,
  `autoMatchLocal`, `hardwareTranscode`, `windowBounds`, `enabledAddons`,
  `addonSettings`. The renderer keeps theme, preferred subtitle language,
  subtitle size/background/position/sync and volume in localStorage.
- `addons/<id>.streami-addon`: installed optional addon packages.

Downloads and partial pieces live under `downloadDir`, using each torrent's
relative paths. Stream-only torrents are not saved in `state.json`; their cache
pieces are deleted when the app exits. Library entries whose file is missing
are pruned on startup.

Environment variables:

- `STREAMI_DATA_DIR`, `STREAMI_DOWNLOAD_DIR`: override paths (use temp dirs
  for tests; never touch the user's real data).
- `STREAMI_FFMPEG`: explicit ffmpeg path.
- `STREAMI_VAAPI_DEVICE`: VAAPI device override for hardware encoding.
- `STREAMI_CINEMETA_BASE`, `STREAMI_TORRENTIO_BASE`, `STREAMI_ANILIST_API`,
  `STREAMI_OPENSUBTITLES_BASE`: test/mock service base URLs.
- `STREAMI_SUBTITLE_ALLOW_LOCAL=1`: allow local subtitle hosts in tests.
- `STREAMI_DESKTOP_FILE`: override the Linux desktop entry path.

## Core flows

- **Add magnet / .torrent**: IPC `add_magnet` / `open_torrent_file` /
  `add_torrent_file_buffer` validate input, add to librqbit with
  `only_files: Some(vec![])` so metadata is fetched without downloading files,
  save `.torrent` metadata, and emit a snapshot. A 45 s timeout reports when no
  peers send metadata.
- **Drag and drop**: dropping `.torrent` files or magnet text anywhere in the
  window adds them without leaving the current view. The renderer reads dropped
  `.torrent` files with `file.arrayBuffer()` and sends bytes through
  `add_torrent_file_buffer`; magnet text is extracted from `text/uri-list` /
  `text/plain` and sent through `add_magnet`. A full-window overlay appears
  while a recognized payload is dragged over the window.
- **Magnet protocol / single instance**: `desktop.rs` registers the `magnet`
  scheme, forwards URLs from a second instance to the primary instance, and
  queues magnets until the renderer is ready (`app:open-magnet`). Packaged
  builds register the system handler; source runs still handle argv magnets.
- **Snapshot/UI updates**: `AppState::emit_snapshot()` builds `getSnapshot()`
  and dedupes identical snapshots via `last_snapshot`. The tick loop runs every
  1 s; busy work (active downloads, loading torrents, live transfer) emits every
  tick, idle work every 4 s. The renderer receives `state:update`, skips
  identical snapshots, coalesces renders while media plays, and caches torrent
  cards (`torrentCardCache`) and change-only DOM text updates. Torrent
  snapshots cap `files` at 500 entries and include `filesTotal` /
  `filesTruncated`; `torrent_files` returns the full list on demand.
- **Stream**: `stream_file(hash, index, { audioIndex, forceTranscode })`
  checks the session/download state, rejects non-media files, probes with
  ffmpeg (5 s timeout for torrents, 15 s for local files, cached), and returns a
  local media-server URL. Direct-play streams use the native `<video>` path;
  transcoded streams with a known duration use MSE in the renderer.
  - Direct torrent route: `/<token>/torrent/<hash>/<index>` reads through
    librqbit file streams and supports a single byte range.
  - Transcode route: `/<token>/transcode/torrent/<hash>/<index>` pipes ffmpeg
    fragmented MP4; MSE seeking restarts ffmpeg with `?start=`.
- **Local media server**: HTTP server bound to `127.0.0.1` on a random port.
  Every URL starts with `/<random-token>/`. Routes:
  `/<token>/torrent/<hash>/<index>`, `/<token>/transcode/torrent/<hash>/<index>`,
  `/<token>/local/<libraryId>`, `/<token>/poster/<libraryId>`,
  `/<token>/thumb/<libraryId>`, `/<token>/addon/<id>/bootstrap.html`,
  `/<token>/addon/<id>/main.js`. GET/HEAD only; streams are destroyed when the
  response closes.
- **Audio/video transcoding**: Chromium/WebKit has no AC-3/E-AC-3/DTS/TrueHD
  decoder and cannot decode some video codecs. `ffmpeg.rs` probes codecs and
  decides when audio/video must be converted. Unsupported video codecs (HEVC,
  MPEG-4, MPEG-2, VC-1, WMV3, H.263) convert to H.264 720p; other video codecs
  are copied. MKV is always transcoded except the Linux AV1/Opus direct-play
  case; WebM/MP4/M4V only when audio is unsupported. Hardware encoding is used
  when enabled and available, with automatic software fallback. Library/local
  transcodes are cached under `transcodes/`; torrent transcodes are live only.
  `resolveFfmpegPath()` checks `STREAMI_FFMPEG`, packaged resources, repo
  `vendor/ffmpeg/<platform>-<arch>/`, then `PATH`.
- **MSE playback**: transcoded content with a known duration uses Media Source
  Extensions. The probe duration is declared on the MediaSource, ffmpeg's
  fragmented MP4 is appended to a SourceBuffer, and seeking outside the buffered
  range restarts conversion with `?start=<seconds>` (renderer sets
  `timestampOffset`). `start > 0` disables transcode cache writes. Direct-play
  streams and streams without a probe duration yet keep the native `<video>`
  path and upgrade to MSE after the background probe.
- **Audio tracks**: `probe_media` returns `audios`; `stream_file` and
  `get_library_media_info` validate the requested track and return
  `audioIndex` / `audios`. Selecting a non-default track forces a transcode
  even for direct-play files; local transcode caches include `-a<n>`.
- **Subtitles**: `list_subtitles(target)` / `load_subtitle(target, id)` where
  target is `{ kind: 'torrent', infoHash, fileIndex }` or
  `{ kind: 'library', id }`. Torrents offer sidecar subtitle files from the
  same torrent; Library files offer embedded tracks (extracted with ffmpeg and
  cached in memory) plus sidecar files next to the video. `open_subtitle_file`
  loads SRT/VTT/ASS/SSA from disk. Everything is converted to WebVTT and
  attached as a blob `<track>`. Embedded subtitles of a streaming torrent are
  deliberately not offered. `search_online_subtitles` resolves the release
  name to an IMDb id via Cinemeta, queries `opensubtitles-v3.strem.io`, scores
  results, and keeps them in memory per target; `load_subtitle` accepts
  `online:<n>` ids. Online URLs are restricted to HTTPS on `strem.io`,
  `opensubtitles.org` and `opensubtitles.com` (and subdomains). Manual search
  keeps the modal open with a results picker and history; choosing a result
  applies it and closes. `download_with_subtitle` writes a WebVTT sidecar next
  to the video and tracks it for cleanup/renaming.
- **Downloads**: `download_files(hash, indices)` adds indices to the download
  record, selects them via librqbit, and saves state. Completion is detected by
  `check_downloads` / `finalize_download`: adds Library entries, renames
  episodes, caches posters, removes the download record/session, and emits a
  success notice. Downloads are queued: at most `maxActiveDownloads` run at
  once; `pump_downloads` starts the oldest queued item (FIFO by `queuedAt`;
  a not-yet-ready head blocks for a 15 s grace period, then is skipped).
  Statuses are `queued` / `downloading` / `paused` / `error`;
  `retry_download` re-queues errors; `move_download_in_queue` reorders queued
  items. `downloadLimitKbps` applies a live session download rate limit.
- **Pause / resume**: `pause_download` sets status to paused and deselects
  files; it also works for queued downloads. `resume_download` re-queues the
  item. Paused torrents keep peer discovery alive; a paused torrent cannot be
  streamed until resumed. `pause_all_downloads` / `resume_all_downloads`
  operate on all records.
- **Resume playback / Continue watching**: the renderer reports position via
  `set_playback_progress(target, position, duration, immediate)` every ~5 s,
  on pause/seek/close, and clears on `ended` or Start over. Periodic saves are
  throttled to 15 s; immediate updates flush immediately. Library progress is
  stored on the entry; torrent-file progress in `state.streamProgress`.
  Progress under 5 s or near the end is cleared. The Library shows a Continue
  watching row; the Watch view has Start over; torrent rows show Resume.
- **Next episode / autoplay**: when a Library episode ends, the Watch view finds
  the next playable episode in the same series group and shows an Up next
  overlay with a 5 s countdown, Play next and Cancel. The Stream player offers
  the next streamable file in the torrent, or the next Library episode for the
  entity. Starting the next episode clears the overlay and resumes progress.
- **Library search, sort and filter**: title search (matches title, entity title
  and file name; all words must match), All/Movies/Series filter, and sort
  (recently added, title A–Z, largest group first). Filtering applies to Saved
  and Continue watching; Downloading stays visible. State lives in
  `state.libraryView`; `/` focuses search; empty results show Clear filters.
  `renderLibrary` memoizes by `libraryRenderKey`.
- **Add local video / folder**: `add_local_video` and `add_local_folder` add
  Library entries with `source: 'local'` and an absolute `localPath`. Folder
  import skips hidden entries/symlinks and existing Library entries without
  overwriting metadata; auto-match runs in the background when enabled. Local
  entries resolve through `library::entry_absolute_path` and keep the original
  file and sidecar subtitles when removed from the Library.
- **Metadata matching**: `match_library_metadata`, `match_unmatched_library_metadata`,
  `library_metadata_candidates`, `apply_library_metadata`,
  `clear_library_metadata`. Matching uses embedded ffmpeg tags when available,
  falls back to filename parsing, searches Cinemeta and AniList, scores
  candidates, and can apply a chosen candidate to siblings. Posters are cached
  under `.streami/posters/`; thumbnails under `.streami/thumbnails/` and served
  by `/thumb/<libraryId>`.
- **Show in folder**: `show_library_item_in_folder` resolves downloaded files
  through `abs_for_relative` and local entries through `entry_absolute_path`;
  missing entries/files return an error toast.
- **Remove / delete**: `remove_torrent` removes the session/download record and
  deletes stream-only data when no Library entry uses the hash.
  `delete_library_item` deletes the file (except local sources), transcode
  cache, sidecar subtitles, saved `.torrent` metadata when unused,
  probe/subtitle/online-subtitle caches, playback progress, thumbnails, and
  state entry. Local entries only remove the Library entry and caches.
- **Browse / Anime**: `catalog.rs` uses Cinemeta + Torrentio; `anime.rs` uses
  AniList GraphQL and maps titles to IMDb ids via Cinemeta. Catalog lists
  paginate with Cinemeta `skip` (page size 50); search is not paginated. Anime
  supports genre filters and Load more pagination. Torrent options can be
  filtered by quality, provider and minimum seeders; filtered rows keep their
  original stream index. Loading an option adds the torrent and returns to the
  active torrent list; it never opens the player. Watchlist/Favorites persist
  in `state.savedTitles`.
- **Response caching**: `http::TtlCache` backs a shared 5-minute, 256-entry
  cache used by `catalog::fetch_json` (Cinemeta/Torrentio) and
  `anime::graphql` (AniList). Only successful responses are cached; errors are
  not. `catalog::clear_response_cache()` clears it for tests.
- **Settings / cache**: `get_cache_info` reports transcode, probe and
  stream-only usage; `clear_cache(target, { keepInfoHash })` clears
  `transcode` / `probe` / `stream` / `all`. Library files, saved `.torrent`
  files and active downloads are never touched; the playing torrent is
  protected by `keepInfoHash`; active transcode jobs/temp files are skipped.
  Settings include close-to-tray (tray icon Show/Quit; refused if no tray),
  max active downloads, download speed limit, auto-match local videos,
  hardware transcoding, subtitle preferences, volume, theme, and addons.
- **Auto-update**: desktop builds use `tauri-plugin-updater` with the public
  key and GitHub `latest.json` endpoint in `tauri.conf.json`. The renderer
  silently checks on startup and exposes **Settings → Updates** for manual
  checks and installs. `check_for_update` returns version/notes; `install_update`
  downloads and verifies the signed artifact, emits `update:progress` events,
  installs, and restarts. Android shows an APK-install note instead.
- **Renderer navigation**: five views: Browse (`view-discover`), Player
  (`view-player`, transient), Library (`view-library`), Watch
  (`view-watch`), Settings (`view-settings`). Playback uses
  `#stream-video` for torrents and `#local-video` for Library Watch.
  At `max-width: 860px` the sidebar becomes a bottom navigation bar and the
  main view uses the full width; `MainActivity.kt` pads the content view for
  Android system bars, display cutouts and the IME.
- **Playback speed / PiP / controls**: both players have Speed selects
  (0.5x–2x) and PiP buttons; `[` / `]` step speed, `0` resets, `P` toggles
  PiP, F11/double-click toggles fullscreen, Esc exits. Space/arrows/M control
  playback/seek/volume/mute. Keys are ignored while typing or when a control
  has focus. Closing the player stops playback, MSE and transcodes.
- **Addons**: optional packages installed from Settings. The default build ships
  no enabled addon and no translation code/URL/key. Addon code runs in a
  sandboxed iframe (`sandbox="allow-scripts"`) served from the local media
  server; network requests go through the Rust `addon_fetch` proxy with a
  host allowlist from the addon manifest. The bundled `subtitle-translate`
  addon is optional and off by default; auto-translate defaults to false.

## Invariants and traps (read before editing)

1. **Security model**: keep Tauri capabilities minimal
   (`src-tauri/capabilities/default.json`), keep the explicit CSP in
   `tauri.conf.json` (and the meta CSP in `index.html`) aligned with renderer
   needs, keep the local media server token-protected and bound to
   `127.0.0.1`, and keep addon iframes sandboxed with host-allowlisted fetch.
   Do not weaken these without a reason.
2. **Path safety**: use `library::abs_for_relative` for stored/relative paths;
   it rejects paths escaping `downloadDir`. Local Library entries
   (`source: 'local'`) are the exception: `entry_absolute_path` accepts only an
   absolute `localPath` whose basename has a video extension, and deleting a
   local entry never unlinks the source file or sidecar subtitles.
3. **Probe cache compatibility**: `Probe` fields must stay serde-default so old
   `probe-cache.json` files still load. Entries without `probedAt` are stamped
   on load; entries older than 30 days are pruned. Probe writes are throttled
   (2 s) and flushed by the tick loop/exit/match boundaries; removals persist
   immediately. Keep the generation/dirty tracking so concurrent probes cannot
   lose a flush.
4. **Library existence cache**: `snapshot()` uses a 3-second existence cache
   for video/poster checks. Invalidate/clear it on library/poster mutations so
   deleted or newly added files reflect promptly.
5. **Response cache**: catalog/anime/Torrentio caching is in-memory only, 5 min,
   256 entries, successful responses only. Tests use env-overridden mock bases;
   cache keys include the full URL/base so tests do not collide. Clear with
   `catalog::clear_response_cache()` if needed.
6. **Lock order**: avoid nested locks. `save_state` locks `save_lock` → clones
   `progress` → locks `state`. `torrent_files` locks `progress` then calls
   `library_playback_for` (locks `state`). Keep progress → state order or avoid
   nesting.
7. **Hardware transcoding**: hardware encoder detection runs a tiny test encode
   and caches the result; if hardware start fails, retry software. Keep the
   software fallback. The bundled Linux ffmpeg exposes limited hardware
   encoders; system ffmpeg via `STREAMI_FFMPEG` is needed for NVENC/QSV/VAAPI/AMF.
8. **ffmpeg packaging**: do not remove the Tauri resource setup or
   `vendor/ffmpeg/<platform>-<arch>/` lookup. ffmpeg must sit outside the app
   bundle archive so it can be executed in packaged builds. Linux ships
   `linux-x64/`; Windows and macOS download their binary into
   `win32-x64/` and `darwin-arm64/` / `darwin-x64/` during release builds.
9. **Version alignment**: `package.json`, `src-tauri/Cargo.toml` and
   `src-tauri/tauri.conf.json` must match; `npm run check:versions` and CI
   enforce it. Release tags must match the version (`v0.1.0` for `0.1.0`).
10. **Optional addon**: keep the default build free of translation code/URL/key
    and no addon installed. The addon iframe must remain sandboxed and served
    from the local media server.
11. **Legacy Electron invariants** (only when editing `src/main/`): keep
    `utp: false`, keep HTTP(S) trackers in `DEFAULT_TRACKERS`, keep
    `deselect: true` when adding torrents, and do not call `torrent.pause()`.
    `npm test` and `npm run test:player` must keep passing.
12. **Style**: follow existing code style: 2-space indent, no semicolons, single
    quotes in JS, plain functions, no new dependencies unless needed. Keep
    user-facing text short and simple.
13. **Updater signing**: desktop auto-update requires signed artifacts. Keep the
    updater public key in `tauri.conf.json` in sync with the
    `TAURI_SIGNING_PRIVATE_KEY` GitHub secret; never commit the private key.
    Release builds must fail if the signing secret is missing. `latest.json`
    signatures must match the uploaded artifacts, and `requireSignedVersion`
    must stay enabled.

## Environment traps on this machine

- **Linux WebKitGTK deps**: Tauri builds need `libwebkit2gtk-4.1-dev`,
  `build-essential`, `curl`, `wget`, `file`, `libxdo-dev`, `libssl-dev`,
  `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`, `xdg-utils`.
- **VPN / P2P slowdown**: a VPN can slow or block peer-to-peer traffic. When
  debugging slow loading, check `ip route`, `pgrep -a openvpn`, and test
  without the VPN. Do not disable the user's VPN without asking.
- **Public torrents are unreliable in tests**: use local seeders/trackers or
  the mocked HTTP services in Rust tests for deterministic checks.
- **Never disturb the user's running app or real data**: use temp
  `STREAMI_DATA_DIR`/`STREAMI_DOWNLOAD_DIR` for tests; do not touch
  `~/.local/share/app.streami.desktop` or the user's downloads.
- **User testing preference**: avoid rebuilding release binaries for every
  change; the user tests via `npm run tauri:dev`. Do not use remote desktop
  unless asked.

## Testing recipe

- **Rust backend**: `cargo test --offline --lib --manifest-path src-tauri/Cargo.toml`.
  Tests cover ffmpeg parsing/hardware detection, catalog/anime response caching,
  TTL cache expiry/eviction, probe cache throttling/flush/pruning, existence cache
  expiry/invalidation, metadata matching, local folder import, download
  pause/resume/queue, progress save throttling, cache cleanup, and legacy
  service behavior.
- **Renderer syntax**: `node --check src/renderer/tauri-shim.js` and
  `node --check src/renderer/app.js`.
- **Desktop self-check**: `./src-tauri/target/debug/streami --self-check`
  resolves ffmpeg, runs `ffmpeg -version`, initializes `AppState` in a temp
  dir and checks the snapshot version without opening a window. macOS CI and
  release jobs run it against the bundled app; they also verify the `.app`
  Info.plist, ad-hoc signature, architecture, bundled ffmpeg and DMG with
  `scripts/verify-macos-bundle.sh`.
- **Legacy Electron smoke**: `npm test` (offline local seeder/tracker).
- **Legacy Electron playback**: `npm run test:player` (real Electron playback
  test; needs `--no-sandbox` on this machine).
- **UI checks**: when changing renderer markup/behavior, run the app with
  `npm run tauri:dev` and verify the affected view; use temp data/download dirs
  for scripted checks. Clean up temp artifacts and test processes when done.

## Build and release

- `npm run tauri:build` builds the Linux AppImage under
  `src-tauri/target/release/bundle/appimage/`. `vendor/ffmpeg/linux-x64/` is
  bundled as a Tauri resource. `npm run android:build` builds the Android APK
  from `src-tauri/gen/android/`.
- `.github/workflows/ci.yml` runs version alignment, renderer syntax, `npm test`,
  `cargo check` and `cargo test` on pushes/PRs, plus macOS checks (`cargo check`,
  `cargo test --lib`, debug app/DMG build and `verify-macos-bundle.sh` on
  `macos-15`) and an Android debug APK build.
- `.github/workflows/release.yml` runs for `v*` tags or manual dispatch:
  validates the tag against the app version, builds the Linux AppImage, Windows
  NSIS installer, macOS arm64/Intel DMG and app archive, and Android arm64 APK,
  collects checksums and `latest.json`, and publishes a GitHub Release. The
  Windows job downloads a static ffmpeg into `vendor/ffmpeg/win32-x64/`; the
  macOS jobs download static ffmpeg into `vendor/ffmpeg/darwin-arm64/` and
  `vendor/ffmpeg/darwin-x64/`, map the arch-specific binary into the app
  resources via `--config`, and run `scripts/verify-macos-bundle.sh` against
  the app and DMG before uploading. Desktop builds require the
  `TAURI_SIGNING_PRIVATE_KEY` / optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
  secrets: Linux, Windows and macOS builds enable `createUpdaterArtifacts`,
  collect their `.sig` files, and `scripts/generate-update-manifest.mjs` creates
  `latest.json` for the GitHub `latest` endpoint with `linux-x86_64`,
  `windows-x86_64`, `darwin-aarch64` and `darwin-x86_64` entries. The workflow
  fails if the signing key is missing. Android signing uses
  `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`
  and `ANDROID_KEY_PASSWORD` when configured; otherwise the APK is unsigned.
  Android updates are installed from a new APK (no in-app updater).
- Git: remote `origin` is `git@github.com:amkatwork1234/Streami.git`, branch
  `main`. Only commit or push when the user asks.

## Known issues / limitations

- **Windows/macOS/Android packaging**: Windows NSIS, macOS arm64/Intel and
  Android arm64 APK jobs are configured in the release workflow but have not
  been verified on this Linux machine. Windows downloads ffmpeg at build time;
  macOS downloads static ffmpeg for each architecture at build time. macOS
  builds are ad-hoc signed only (no Apple Developer ID or notarization), so
  Gatekeeper warns on first launch. Local macOS builds need a matching
  `vendor/ffmpeg/darwin-arm64/` or `vendor/ffmpeg/darwin-x64/`, or
  `STREAMI_FFMPEG` / `ffmpeg` on `PATH`. Hosted macOS CI verifies the bundle
  and runs the headless `--self-check`; it does not exercise the GUI/WebKit UI,
  playback or updater flow, which still need a real Mac smoke test.
- **Codec limits**: unsupported video codecs convert to H.264 720p (CPU-heavy,
  lower resolution); AV1 and other codecs are copied and may still fail on some
  systems. Transcode HTTP routes have no range support; MSE seeking restarts
  ffmpeg with `?start=`.
- **Subtitle limits**: embedded subtitle tracks are only offered for Library
  files; streaming torrents expose sidecar files only. ASS/SSA styling is
  flattened to WebVTT. One subtitle track is active at a time. Online search
  depends on opensubtitles-v3.strem.io and title resolution.
- **Probe cache**: writes are throttled; stale entries are pruned on
  removal/clear paths and entries older than 30 days are pruned on startup and
  periodically by the tick loop.
- **Stream-only sessions** are not persisted in `state.json`; only downloads
  and Library items survive restart. Torrent-file progress is kept in
  `streamProgress`.
- **Playback progress** periodic saves are throttled to 15 s; immediate updates
  flush on pause/seek/close/ended/start-over. An abrupt crash can lose the last
  few seconds.
- **Autoplay** uses a fixed 5 s countdown with Cancel; no setting to disable it.
- **Local Library videos** are referenced in place, not copied; missing entries
  are pruned on startup.
- **Performance**: snapshots are deduped and emitted every 1 s while busy / 4 s
  idle; renderer caches torrent cards and skips unchanged DOM text. Large
  libraries have not been profiled.
- **Auto-update**: desktop updates require the updater signing secret in CI and
  a published `latest.json`; Android has no in-app updater and updates by
  installing a new APK.
