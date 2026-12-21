# AGENTS.md — Streami

Guide for agents working on this repository. Read this file first.
`HANDOFF.md` has the longer history of earlier fixes. If anything in
`HANDOFF.md` conflicts with this file or the current code, the current code
wins. (For example, `DEFAULT_TRACKERS` now includes HTTP(S) trackers; the
older tracker list in `HANDOFF.md` section 2 is out of date.)

## What this app is

Streami is a local Electron desktop app. It streams torrent video in the app
and saves chosen files to a Library for later viewing. It runs entirely on the
user's machine: no accounts, backend, telemetry, or cloud services.

- Electron `^45.8.2`, WebTorrent `^3.0.21`, `parse-torrent`, `mime`.
- Renderer is plain HTML/CSS/JS. No React, bundler, or TypeScript.
- Package type is `"module"` (ESM in `src/main`; preload is `.cjs`).
- Platform targets in `package.json`: Linux AppImage (main target), Windows
  NSIS, macOS DMG. Only Linux is tested here.

## Quick commands

```bash
# Run from source (this machine needs --no-sandbox; see Environment traps)
./node_modules/.bin/electron . --no-sandbox
./node_modules/.bin/electron . --no-sandbox --dev   # open DevTools

# Syntax-check main-process files
node --check src/main/main.js
node --check src/main/torrent-service.js

# Deterministic smoke test (local seeder + tracker, no network)
npm test

# Build Linux AppImage + linux-unpacked
./node_modules/.bin/electron-builder --linux AppImage --x64
# If the electron-builder executable fails on this machine, use Bun:
"$FREEBUFF_BUN" node_modules/electron-builder/out/cli/cli.js --linux AppImage --x64

# Build to a scratch directory (safe while the user's app is running)
"$FREEBUFF_BUN" node_modules/electron-builder/out/cli/cli.js \
  --linux AppImage --x64 --config.directories.output=/tmp/streami-build
```

`test/smoke.mjs` covers the service end to end with a local seeder and
tracker. There is no linter or typechecker; use `node --check` for syntax.

## File map

| Path | Role |
| --- | --- |
| `src/main/main.js` | Electron lifecycle, single-instance lock, window, IPC handlers, directories, shutdown with 5.5 s cap. |
| `src/main/preload.cjs` | Sandboxed `contextBridge` API exposed as `window.streami`; IPC wrapper returns `{ ok, data }` or `{ ok: false, error }`. |
| `src/main/catalog.js` | Browse feature: movie catalog/search and torrent-option lookup from public JSON services (Cinemeta, Torrentio) via an injected fetch. |
| `src/main/anime.js` | Anime tab: AniList GraphQL discovery mapped onto IMDb ids (via Cinemeta search) so Torrentio can return torrents. |
| `src/main/subtitles.js` | Subtitle helpers: file detection, language hints, format sniffing. Extraction/conversion lives in `torrent-service.js`.
| `src/main/torrent-service.js` | Almost all app logic: WebTorrent client, sessions, `state.json`, downloads, Library, local media server, ffmpeg probing and audio transcode. |
| `src/renderer/index.html` | Static markup for Browse / Player / Library / Watch views, dialogs, icon sprite. |
| `src/renderer/app.js` | Vanilla JS IIFE (~2000 lines). Holds UI state, calls `window.streami`, renders from snapshots, controls `<video>` elements. |
| `src/renderer/styles.css` | All styles; dark theme. |
| `assets/` | App icon and local Manrope font. |
| `vendor/ffmpeg/linux-x64/` | Bundled static ffmpeg 7.x (76 MB) and its `LICENSE`. Copied to `resources/vendor` by electron-builder `extraResources`. |
| `release/` | Build output. Gitignored. Contains `Streami-1.0.0.AppImage` and `linux-unpacked/`. |
| `test/smoke.mjs` | Deterministic end-to-end service test: local seeder + tracker, temp dirs, range streaming. Run with `npm test`. |
| `HANDOFF.md` | Historical notes from earlier debugging sessions. |

## Data and directories

`main.js:resolveDirectories()` picks paths:

- `dataDir`: Electron `userData` (Linux: `~/.config/Streami`), or
  `STREAMI_DATA_DIR`.
- `downloadDir`: `STREAMI_DOWNLOAD_DIR`, else `<Videos>/Streami` on normal
  runs, else `<STREAMI_DATA_DIR>/downloads` when `STREAMI_DATA_DIR` is set.

Inside `dataDir`:

- `state.json`: `{ version: 1, downloads: [...], library: [...] }`.
  - `downloads[]`: `infoHash`, `name`, `status` (`queued` / `downloading` /
    `paused` / `error`), `startedAt`, `queuedAt`, `fileIndices`, `filesMeta`,
    optional `entity` (`{ id, type, title, poster }` from Browse).
  - `library[]`: `id` (`<infoHash>:<fileIndex>`), `infoHash`, `fileIndex`,
    `title`, `fileName`, `relativePath`, `size`, `mediaType`, `addedAt`, and
    optional `entityId`, `entityType`, `entityTitle`, `posterUrl`, `posterPath`,
    `season`, `episode` (used to group episodes under a movie/series in the UI).
    Downloaded episodes are renamed to `Series SxxEyy.ext`, and the entity
    poster is cached once in `downloadDir/.streami/posters/` (served by the
    `/poster/<libraryId>` media route) so the Library works offline.
- `torrents/<infoHash>.torrent`: saved torrent metadata for restarting a
  download; needed by `_resumeRecord`.
- `transcodes/<infoHash>-<fileIndex>.mp4` (and `...-video.mp4` for HEVC
  conversion): cached converted version of a Library video, created after the
  first full play of a file whose codecs the built-in player cannot decode.
- `probe-cache.json`: ffmpeg codec probe results (codecs, duration, subtitle
  streams) keyed by media id, so replaying a file skips the probe.
- `settings.json`: app preferences from the Settings page (`closeToTray`,
  `maxActiveDownloads`, `windowBounds`). The renderer keeps the theme,
  preferred subtitle language and volume in localStorage.

Downloads and partial pieces live under `downloadDir`, using each torrent's
relative paths. Stream-only torrents (never downloaded/saved) are not saved in
`state.json`; their cache pieces are deleted when the app exits. Library
entries whose file is missing are pruned on startup.

Environment variables:

- `STREAMI_DATA_DIR`, `STREAMI_DOWNLOAD_DIR`: override paths (use temp dirs
  for tests; never touch the user's real data).
- `STREAMI_FFMPEG`: explicit ffmpeg path.
- `STREAMI_DEBUG=1`: enables `_log()` messages (torrent warnings, etc.).
- `DEBUG=webtorrent*`: noisy WebTorrent library logs for Node experiments.

## Core flows

- **Add magnet / .torrent**: IPC `torrent:add-magnet` or `torrent:open-file`
  → `addMagnet` / `addTorrentFile` validate size/format via `parse-torrent` →
  `_startSession` adds to WebTorrent with `{ path: downloadDir, deselect: true }`.
  `deselect: true` is deliberate: only metadata is fetched until the user
  plays or downloads a file. A new session starts with `status: 'loading'`;
  when metadata arrives `_onTorrentReady` sets `status: 'ready'` and saves the
  `.torrent` file.
- **Snapshot/UI updates**: `TorrentService` emits `update` with
  `getSnapshot()`; `_queueUpdate` coalesces via `setImmediate`, and a 1 s
  timer also queues an update while any session exists. The renderer receives
  `state:update` and calls `applySnapshot`, which re-renders the current view.
  `notice` sends toast messages.
- **Stream**: `streamFile(hash, index)` checks the session is ready, rejects
  non-media files, then calls `_probeMedia(originalUrl, ...)` with ffmpeg to
  check codecs (15 s timeout, cached). It returns a URL on the local media
  server. The renderer sets the `<video>` source to that URL.
  - Direct torrent route: `/torrent/<hash>/<index>` reads through
    `WebTorrent file.createReadStream({ start, end })`; playing a file makes
    WebTorrent fetch the needed pieces.
  - Audio-transcode route: `/transcode/torrent/<hash>/<index>` pipes through
    ffmpeg.
- **Local media server**: HTTP server bound to `127.0.0.1` on a random port.
  Every URL starts with `/<random-token>/` generated at startup. Routes:
  - `/<token>/torrent/<infoHash>/<index>`
  - `/<token>/transcode/torrent/<infoHash>/<index>`
  - `/<token>/local/<libraryId>`
  GET/HEAD only. `_serveStream` supports a single byte range (`Range` → 206,
  invalid range → 416) and `HEAD`. It streams `file.createReadStream` or
  `fs.createReadStream` and destroys the stream when the response closes.
- **Audio transcoding**: Chromium/Electron has no AC-3/E-AC-3/DTS/TrueHD
  decoder. `_probeMedia` parses `ffmpeg -i` stderr for video/audio codecs.
  If the audio codec is in `UNSUPPORTED_AUDIO_CODECS`, ffmpeg runs with
  `-c:v copy -c:a aac -b:a 256k -ac 2` and fragmented MP4 flags
  (`+frag_keyframe+empty_moov+default_base_moof`) to `pipe:1`. This is
  progressive and has no range seeking.
  - Library/local files: the same output is written to a temp file and
    renamed to `transcodes/<hash>-<index>.mp4`. Later plays serve the cached
    file with normal range requests. Playback stopped before ffmpeg finishes
    discards the temp cache.
  - Torrent files: live transcode only; no cache file is written.
  - `resolveFfmpegPath()` checks `STREAMI_FFMPEG`, packaged
    `<resources>/vendor/ffmpeg/<platform>-<arch>/ffmpeg`, repo
    `vendor/ffmpeg/...`, then `PATH`.
- **Subtitles**: `listSubtitles(target)` / `loadSubtitle(target, id)` where
  target is `{ kind: 'torrent', infoHash, fileIndex }` or
  `{ kind: 'library', id }`. Torrents offer sidecar subtitle files from the
  same torrent; Library files offer embedded tracks (extracted with ffmpeg and
  cached in memory) plus subtitle files next to the video. `subtitle:open-file`
  loads any SRT/VTT/ASS/SSA from disk. Everything is converted to WebVTT and the
  renderer attaches it to the `<video>` as a `<track>` with a blob URL.
  Embedded subtitles of a streaming torrent are deliberately not offered:
  ffmpeg would have to demux the entire torrent, downloading all of it.
  `searchOnlineSubtitles(target, { hint, preferredLanguage, imdbId, imdbType })`
  resolves the release name to an IMDb id via Cinemeta, queries
  `opensubtitles-v3.strem.io`, scores results (preferred language,
  release-name tokens), and keeps them in memory per target; `loadSubtitle`
  accepts `online:<n>` ids resolved from that map, so the renderer never passes
  URLs. When the torrent has catalog metadata (`entity` in the snapshot), its
  IMDb id is used directly and the episode is parsed from the release name -
  this is what makes anime subtitles resolve, since romaji release names do not
  match Cinemeta titles. The renderer auto-applies the first suitable track
  (preferred-language sidecar, else the best online match) until the user
  chooses something. The player's subtitle toolbar groups the audio/subtitle
  selects, the save button and a position/sync adjustment pill;
  `refreshSubtitleControls()` updates every `.subtitle-position-value` /
  `.subtitle-sync-value` (player and Settings) and repositions the overlays.
- **MSE playback**: transcoded stream-player content with a known duration is
  played through Media Source Extensions (`mseStart` in `app.js`). The probe's
  `duration` is declared on the MediaSource, ffmpeg's fragmented MP4 is
  appended to a SourceBuffer, and seeking outside the buffered range restarts
  the conversion with `?start=<seconds>` (ffmpeg input seeking via `-ss`; the
  renderer sets `timestampOffset` because ffmpeg resets timestamps to 0).
  `start > 0` disables the transcode cache write so a partial seek can never be
  stored as the cached file. Direct-play streams (and streams without a probe
  duration yet, e.g. named HEVC releases) keep the native `<video>` path; the
  renderer retries `streamFile` after playback starts and upgrades to MSE once
  the background probe has the duration. `streamFile(hash, index,
  { audioIndex })` picks an audio track (transcode maps `0:a:<n>`); the player
  lists the probe's audio tracks and restarts at the current position on change.
- **Downloads**: `downloadFiles(hash, indices)` adds indices to the session's
  download record, calls `file.select()` for each, and saves state. Completion
  is detected by `file.on('done')` → `_checkDownloadComplete` →
  `_finalizeDownload`: adds Library entries, removes the download record and
  session/torrent, and sends a success notice. Downloaded files stay in
  `downloadDir`; nothing is copied into a separate Library folder.
  `download all` in UI picks all not-yet-selected/non-Library files.
  Downloads are queued: at most `maxActiveDownloads` (constructor option,
  default 2) run at once. `_pumpDownloads` starts the oldest queued item
  (strict FIFO by `queuedAt`; a not-yet-ready head blocks the queue) whenever
  a slot frees. Statuses are `queued` / `downloading` / `paused` / `error`;
  `retryDownload` puts an errored item back in the queue.
- **Pause / resume**: `pauseDownload` sets status to paused and calls
  `file.deselect()` on selected files. `resumeDownload` re-queues the item
  (`_pumpDownloads` calls `file.select()` and `torrent.resume()` when it
  starts). Do NOT call `torrent.pause()` — see invariants.
  Paused torrents keep peer discovery alive. A paused torrent cannot be
  streamed until resumed (`streamFile` rejects it).
- **Remove / delete**: `removeTorrent` removes the session and download record.
  It calls `client.remove(torrent, { destroyStore: true })` only when no
  Library entry uses that infoHash; otherwise the downloaded files stay.
  `deleteLibraryItem` deletes the file, its transcode cache, and state entry.
  Stream-only cleanup on exit follows the same "no download and no library"
  rule.
- **Browse**: catalogs/search and torrent options come from `catalog.js`
  (Cinemeta + Torrentio). The catalog supports genre filters (Cinemeta `genre`
  extra, ordered before `search`) alongside text search. The Anime tab comes
  from `anime.js` (AniList GraphQL): each title is mapped to an IMDb id with a
  Cinemeta title search, episodes are exposed as `tt…:1:<n>` (season 1 is
  assumed, so anime episode torrents are best-effort). Loading an option, for
  movies or series, adds the torrent and returns to the active torrent list -
  it never opens the player. Files are streamed/downloaded individually there,
  or all at once with "Download all".
- **Settings / cache**: `getCacheInfo()` reports converted-video, codec-probe,
  and stream-only cache usage; `clearCache(target, { keepInfoHash })` clears
  `transcode` / `probe` / `stream` / `all`. Library files, saved `.torrent`
  files and active downloads are never touched; the playing torrent is
  protected by `keepInfoHash`. The page also holds the day/night theme
  (renderer localStorage) and "Close to tray": when enabled, closing the window
  hides it and a tray icon (Show / Quit) keeps the app running. That preference
  is stored in `settings.json`; the option is refused if the system has no
  tray. Playback settings: simultaneous downloads (`maxActiveDownloads`,
  applied live to the queue), preferred subtitle language, and remember-volume
  (the last two in localStorage). The window remembers its size/position
  (`windowBounds`, validated against connected displays).
- **Renderer navigation**: four views: Browse (`view-discover`, the home view:
  catalog, magnet form, active torrent list), Player (`view-player`, torrent
  playback), Library (`view-library`), Watch (`view-watch`). The Player page is
  transient: its nav item only appears while a stream is active, and closing
  returns to Browse. Playback
  uses `#stream-video` for torrents (also used for finished Library items) and
  `#local-video` for the Library Watch view. `state.expanded` controls showing
  files past `FILE_PREVIEW_LIMIT` (40).
- **Player controls**: F11 or double-click toggles fullscreen, Esc exits it;
  Space plays/pauses, Left/Right seek 10 s, Up/Down change volume, M mutes.
  Keys are ignored while typing or when a button/select has focus, and act on
  whichever player is visible (`#stream-video` or `#local-video`). Closing the
  player (top-bar button or the now-bar X) stops playback, MSE and the
  transcode, and returns to Browse.
- **Fullscreen**: HTML video fullscreen never settles in this Electron/Linux
  setup, so `controlsList="nofullscreen"` hides the native button and the
  players use `window:set-fullscreen` (main calls `BrowserWindow.setFullScreen`)
  with `body.is-player-fullscreen` for layout. That class also disables the
  `.view` entry animation: a filled animation makes `.view` a containing block
  for `position: fixed`, which breaks the fullscreen layout.

## Invariants and traps (read before editing)

1. **Do not call `torrent.pause()`**. WebTorrent discards newly discovered
   peers on a paused torrent, so a resumed download can have no swarm.
   Pausing is implemented with file `deselect()`; keep the torrent itself
   unpaused. This was a fixed bug.
2. **Keep `utp: false` in the WebTorrent constructor.** Measured on
   2026-12-19 without a VPN: with uTP on, a TCP-only peer never connected (0
   peers after 20 s) because the documented TCP fallback does not happen; with
   uTP off the same peer connected in ~0.1 s. Most of the swarm is TCP-only.
   Do not re-enable uTP unless you measure a clear improvement.
3. **Keep HTTP(S) trackers in `DEFAULT_TRACKERS`.** On networks that block UDP
   (including this machine on VPN), DHT and UDP trackers time out and HTTP(S)
   trackers over TCP are the only peer source. Keep the HTTP(S) list short;
   adding many slow/dead HTTPS hosts adds DNS lookups and slows discovery.
   WebTorrent appends these defaults to non-private torrents. There is no need
   to add trackers inside magnets. The current list is 11 UDP + 5 HTTP(S).
4. **Leave `secure` at WebTorrent's default (1).** Tests with `secure: 0` were
   inconsistent and not clearly faster.
5. **Keep `deselect: true` when adding torrents.** Otherwise metadata fetch
   turns into a full download of the whole torrent.
6. **Do not remove the ffmpeg `extraResources` setup** or the `vendor/` path
   lookup. ffmpeg must sit outside `app.asar` so it can be executed in packaged
   builds. `vendor/ffmpeg/linux-x64/ffmpeg` is committed (76 MB, under
   GitHub's 100 MB hard limit, above its 50 MB warning).
7. **Security model**: BrowserWindow uses `contextIsolation: true`,
   `nodeIntegration: false`, `sandbox: true`. Keep the preload API limited to
   the listed methods. Main-process IPC handlers reject senders that are not
   the main window. The local media server requires the random token path and
   binds only `127.0.0.1`. Do not weaken these without a reason.
8. **Path safety**: `_absForRelative` rejects paths escaping `downloadDir`;
   use it for all stored/relative paths.
9. **Shutdown**: `before-quit` prevents quit until `service.destroy()` finishes
   (capped at 5.5 s). Stream-only torrent stores are deleted during destroy;
   Library/download data must never be deleted there.
10. **Renderer re-renders on every snapshot** (every 1 s while a torrent
    session exists), rebuilding view HTML with `innerHTML`. This is acceptable
    for small lists, but it can cause focus loss in expanded lists and was not
    measured with large libraries. If you fix UI sluggishness, keep
    `state.expanded` and avoid clobbering active text inputs/modals.
11. **Style**: follow existing code style: 2-space indent, no semicolons,
    single quotes in JS, plain functions and no new dependencies unless
    needed. Keep user-facing text short and simple.

## Environment traps on this machine

- **Chromium sandbox fails** because Ubuntu AppArmor restricts unprivileged
  user namespaces. Always launch with `--no-sandbox` here (including test
  instances). The desktop entry at `~/.local/share/applications/streami.desktop`
  launches from source with `--no-sandbox`.
- **AppImage needs FUSE 2**. `libfuse2t64` is not installed here, so the
  AppImage may fail to launch. The desktop entry and `release/linux-unpacked/streami`
  are the working launch paths.
- **VPN / P2P slowdown**: The user's ProtonVPN (OpenVPN over UDP, interface
  `tun0`) can be on. It slows or blocks peer-to-peer traffic and made magnet
  loading take 20–30 s; with VPN off, a test magnet loaded in ~2 s. UDP can
  also be blocked on some networks. When debugging "slow", first check
  `ip route`, `pgrep -a openvpn`, and test without the VPN. Do not disable the
  user's VPN yourself without asking.
- **Public torrents are unreliable in tests**: tracker rate limits, dead UDP,
  and slow peer handshakes can make 30 s timeout tests fail even when peer
  discovery works. Use a local seeder/tracker for deterministic checks.
- **Tooling**: Node v22 is available; `bun` is not on PATH but is at
  `$FREEBUFF_BUN` (`/opt/Freebuff/resources/bun/bun`). npm network access has
  timed out here; prefer Bun if installing. `release/` builds take ~1–2 min
  with cached Electron downloads.
- **Never disturb the user's running app**: check
  `pgrep -af 'release/linux-unpacked/streami'` before touching `release/`. If
  needed, build into `/tmp/...` and atomically swap directories; do not kill
  their process. There is a single-instance lock per `--user-data-dir`; when
  testing a second instance, pass a temp `--user-data-dir` and temp
  `STREAMI_DATA_DIR`/`STREAMI_DOWNLOAD_DIR`.

## Testing recipe

`npm test` runs `test/smoke.mjs`: a deterministic, offline suite with a local
HTTP tracker and WebTorrent seeder (temp dirs only). It covers range parsing
and streaming, subtitle conversion/extraction, audio and HEVC conversion,
probe caching/retry, online subtitles (mocked), the download queue, entity
metadata (episode renaming + poster cache), and the metadata timeout.

For ad-hoc checks:

- Prefer adding a case to `test/smoke.mjs` when it is worth keeping; it already
  sets up the seeder/tracker and temp directories.
- For renderer changes, launch
  `./node_modules/.bin/electron . --no-sandbox --dev` and check the DevTools
  console. UI changes are not verified unless you actually view/test them. A
  real-app UI test can be driven over the DevTools protocol: start Electron
  with `--remote-debugging-port=0` (the WebSocket URL is printed), connect with
  Node's built-in `WebSocket`, and use a temp `--user-data-dir`,
  `STREAMI_DATA_DIR` and `STREAMI_DOWNLOAD_DIR`.
- Run `node --check` on every edited JS file.
- When done, clean up `/tmp` test artifacts and any test Electron processes.
  Leave the user's running app untouched.

## Build and release

- `electron-builder` uses `package.json` `build`: files `src/**/*`,
  `assets/**/*`, `package.json`; extraResources copies `vendor/` to
  `resources/vendor`; output directory is `release/`.
- Artifacts: `release/Streami-1.0.0.AppImage` and `release/linux-unpacked/`
  (`resources/app.asar` contains `src/`). Verify a built asar contains the
  edited source when packaging matters, e.g. with `@electron/asar`:
  `asar.extractFile('.../app.asar', 'src/main/torrent-service.js')`.
- `release/` is gitignored. The desktop entry runs from source, so source
  edits apply on the next launch without rebuilding; packaged binaries and the
  AppImage only change after a rebuild and deploy.
- Git: remote `origin` is `git@github.com:amkatwork1234/streami.git`, branch
  `main`. Only commit or push when the user asks.

## Known issues / limitations

- **Metadata timeout**: a magnet with no reachable peers errors after 45 s
  (`metadataTimeoutMs`, configurable in `TorrentService`) instead of loading
  forever. Late metadata still recovers the session.
- **VPN/P2P**: loading and streaming are network-bound; a VPN can slow or
  throttle P2P. The app cannot fix a VPN that blocks BitTorrent. HTTP trackers
  help when UDP is blocked, not when the VPN throttles TCP/peer traffic.
- **Codec limits**: only audio is converted. Video is copied, so HEVC/AV1
  videos that Electron cannot decode still fail to play (e.g. the Mentalist
  HEVC files mentioned in `HANDOFF.md`). Only `linux-x64` ffmpeg is bundled.
- **Seeking in transcoded torrent playback** is not supported (fragmented MP4
  is served without range support). Direct torrent streams and cached Library
  transcode files support ranges; Library direct files support ranges.
- **Subtitle limits**: embedded subtitle tracks are only offered for Library
  files (streaming torrents only expose sidecar subtitle files), and ASS/SSA
  styling is flattened to plain WebVTT. One subtitle track is active at a time.
  Online search depends on opensubtitles-v3.strem.io and on the release name
  resolving to the right title; the auto-selected default can be mistimed or
  the wrong match, and the dropdown is the fallback.
- **MSE scope**: only the Stream player (torrent playback) uses MSE. The
  Library Watch player still plays transcoded files progressively until the
  cache file is complete.
- **Stream-only sessions are not persisted** in `state.json`; only downloads
  and Library items survive a restart.
- **Probe delay**: `streamFile` waits for `_probeMedia` (up to 15 s if ffmpeg
  cannot read enough of a torrent file quickly) before returning the stream
  URL. This can add startup delay on a slow swarm.
- **Performance**: snapshots are emitted every 1 s while torrents are active;
  identical snapshots are skipped and renders are coalesced while media plays.
  Lists go through `updateListHtml`, which skips unchanged HTML. UI latency
  was not profiled.
- **Windows/macOS packaging** is configured but untested; ffmpeg binaries for
  those platforms are not vendored and must be supplied via `STREAMI_FFMPEG` or
  `PATH`.
