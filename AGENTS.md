# AGENTS.md — Streami

Guide for agents working on this repository. Read this file first.
`HANDOFF.md` has the longer history of earlier fixes. If anything in
`HANDOFF.md` conflicts with this file or the current code, the current code
wins. (For example, `DEFAULT_TRACKERS` now includes HTTP(S) trackers; the
older tracker list in `HANDOFF.md` section 2 is out of date.)

## What this app is

Streami is a local Electron desktop app. It streams torrent video in the app
and saves chosen files to a Library for later viewing. It runs entirely on the
user's machine: no accounts, no Streami backend, no telemetry. Browse and
subtitle search call public third-party APIs directly (Cinemeta, Torrentio,
AniList, OpenSubtitles); torrent traffic goes to peers and trackers.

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

# Real Electron playback test (MSE, seeking, fullscreen, Library playback)
npm run test:player

# Build Linux AppImage + linux-unpacked
./node_modules/.bin/electron-builder --linux AppImage --x64
# If the electron-builder executable fails on this machine, use Bun:
"$FREEBUFF_BUN" node_modules/electron-builder/out/cli/cli.js --linux AppImage --x64

# Build to a scratch directory (safe while the user's app is running)
"$FREEBUFF_BUN" node_modules/electron-builder/out/cli/cli.js \
  --linux AppImage --x64 --config.directories.output=/tmp/streami-build
```

`test/smoke.mjs` covers the service end to end with a local seeder and
tracker. `test/player-electron.cjs` is a real Electron playback test (MSE,
seeking, fullscreen, Library playback) run with `npm run test:player`.
There is no linter or typechecker; use `node --check` for syntax.

## File map

| Path | Role |
| --- | --- |
| `src/main/main.js` | Electron lifecycle, single-instance lock, window, IPC handlers, magnet protocol handling, directories, shutdown with 5.5 s cap. |
| `src/main/preload.cjs` | Sandboxed `contextBridge` API exposed as `window.streami`; IPC wrapper returns `{ ok, data }` or `{ ok: false, error }`. |
| `src/main/magnet-links.js` | Extracts `magnet:` URLs from argv/command lines and deduplicates them for the protocol handler. |
| `src/main/catalog.js` | Browse feature: paginated movie/series catalog, search and torrent-option lookup from public JSON services (Cinemeta, Torrentio) via an injected fetch. |
| `src/main/anime.js` | Anime tab: paginated AniList GraphQL discovery with genre filters, mapped onto IMDb ids (via Cinemeta search) so Torrentio can return torrents. |
| `src/main/subtitles.js` | Subtitle helpers: file detection, language hints, format sniffing. Extraction/conversion lives in `torrent-service.js`.
| `src/main/torrent-service.js` | Almost all app logic: WebTorrent client, sessions, `state.json`, downloads, Library, local media server, ffmpeg probing and audio/video transcode. |
| `src/renderer/index.html` | Static markup for Browse / Player / Library / Watch / Settings views, dialogs, icon sprite. |
| `src/renderer/app.js` | Vanilla JS IIFE (~4000 lines). Holds UI state, calls `window.streami`, renders from snapshots, controls `<video>` elements. |
| `src/renderer/styles.css` | All styles; dark theme. |
| `assets/` | App icon and local Manrope and Nunito fonts. |
| `vendor/ffmpeg/linux-x64/` | Bundled static ffmpeg 7.x (76 MB) and its `LICENSE`. Copied to `resources/vendor` by electron-builder `extraResources`. |
| `release/` | Build output. Gitignored. Contains `Streami-1.0.0.AppImage` and `linux-unpacked/`. |
| `test/smoke.mjs` | Deterministic end-to-end service test: local seeder + tracker, temp dirs, range streaming. Run with `npm test`. |
| `test/player-electron.cjs` | Real Electron playback test: MSE playback/seeking, native fullscreen button, Library playback, resume, Continue watching, next episode/autoplay, Library search/sort/filter, local video playback with subtitles, playback speed, audio track selection, catalog/anime pagination and genre filters, torrent option filters, Watchlist/Favorites, drag-and-drop torrent/magnet adding and magnet protocol handling. Run with `npm run test:player`. |
| `HANDOFF.md` | Historical notes from earlier debugging sessions. |

## Data and directories

`main.js:resolveDirectories()` picks paths:

- `dataDir`: Electron `userData` (Linux: `~/.config/Streami`), or
  `STREAMI_DATA_DIR`.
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
    `season`, `episode` (used to group episodes under a movie/series in the UI),
    plus playback fields `progress` (seconds), `duration` (seconds) and
    `lastPlayedAt` (ISO time). Local videos added from disk use
    `source: 'local'`, an absolute `localPath`, `relativePath: ''`,
    `infoHash: local<sha1>` and `fileIndex: 0`. Downloaded episodes are renamed
    to `Series SxxEyy.ext`, and the entity poster (only
    `images.metahub.space` / `s4.anilist.co` URLs are accepted) is cached once
    in `downloadDir/.streami/posters/` (served by the `/poster/<libraryId>`
    media route) so the Library works offline.
  - `streamProgress`: map keyed `<infoHash>:<fileIndex>` with
    `{ position, duration, updatedAt }` for torrent files not yet saved to the
    Library. Progress under 5 s or within the last 5% (max 10 s) of the duration
    is cleared; finished downloads move their progress onto the Library entry.
  - `savedTitles[]`: `id`, `mediaType` (`movie` / `series` / `anime`), `title`,
    `year`, `poster`, `watchlist`, `favorite`, `addedAt`. Toggling the last list
    removes the entry; poster URLs are restricted to `images.metahub.space` /
    `s4.anilist.co`.
- `torrents/<infoHash>.torrent`: saved torrent metadata for restarting a
  download; needed by `_resumeRecord`.
- `transcodes/<infoHash>-<fileIndex>[-video][-a<n>]-<size>-<mtime>.mp4`: cached
  converted version of a Library video, created after the first full play of a
  file whose codecs the built-in player cannot decode. The size/mtime suffix
  invalidates the cache when the source file changes.
- `probe-cache.json`: ffmpeg codec probe results (codecs, duration, subtitle
  streams) keyed by media id, so replaying a file skips the probe.
- `settings.json`: app preferences from the Settings page (`closeToTray`,
  `maxActiveDownloads`, `windowBounds`). The renderer keeps the theme,
  preferred subtitle language, subtitle size/background and volume in
  localStorage.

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
- **Drag and drop**: dropping `.torrent` files or magnet text anywhere in the
  window adds them without leaving the current view. The renderer reads dropped
  `.torrent` files with `file.arrayBuffer()` and sends the bytes through
  `torrent:add-file-buffer` → `addTorrentFile`; magnet text is extracted from
  `text/uri-list` / `text/plain` and sent through `torrent:add-magnet`. A
  full-window overlay (`#drop-overlay`) appears while a recognized payload is
  dragged over the window, and `dragover` / `drop` are always prevented so
  Electron does not navigate to dropped files. New torrents are revealed in
  Browse when it is the active view.
- **Magnet protocol handler**: `registerMagnetProtocol()` calls
  `app.setAsDefaultProtocolClient('magnet')` (with `process.execPath` and the
  project root in dev, only when the entry is the project root so tests do not
  touch the user's desktop associations). `package.json` `build.protocols`
  adds `x-scheme-handler/magnet` to the Linux desktop file and
  `CFBundleURLTypes` to the macOS Info.plist. Incoming links arrive through
  `open-url` (macOS) or `second-instance` / initial `process.argv`
  (Windows/Linux); `collectMagnetUrls` extracts and deduplicates them, and
  `queueMagnet` holds them until the renderer fires `did-finish-load`, then
  sends `app:open-magnet`. The renderer's `openExternalMagnet` adds the magnet,
  shows the window, switches to Browse and reveals the torrent.
- **Snapshot/UI updates**: `TorrentService` emits `update` with
  `getSnapshot()`; `_queueUpdate` coalesces via `setImmediate`. A 1 s timer
  queues an update while a session is busy (loading or downloading) or a media
  request is active; idle sessions update every 4 s. The renderer receives
  `state:update` and calls `applySnapshot`, which skips identical snapshots,
  coalesces renders while media is playing, and re-renders the current view.
  Torrent snapshots cap `files` at 500 entries and include `filesTotal` /
  `filesTruncated`; `getTorrentFiles(infoHash)` (`torrent:files` IPC) returns
  the full list on demand when a huge torrent is expanded, played, or
  downloaded with Download all. `renderLibrary` memoizes its HTML by a
  `libraryRenderKey` built from the Library view, expanded series, entries and
  active downloads. `notice` sends toast messages.
- **Stream**: `streamFile(hash, index)` checks the session is ready, rejects
  non-media files, then calls `_probeMedia(originalUrl, ...)` with ffmpeg to
  check codecs (5 s timeout for torrents, 15 s for local files, cached). Named
  HEVC releases skip the blocking probe and probe in the background (20 s).
  It returns a URL on the local media server. Direct-play streams set the
  `<video>` source to that URL; transcoded streams with a known duration are
  fetched by MSE instead (see MSE playback).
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
  - `/<token>/poster/<libraryId>`
  GET/HEAD only. `_serveStream` supports a single byte range (`Range` → 206,
  invalid range → 416) and `HEAD`. It streams `file.createReadStream` or
  `fs.createReadStream` and destroys the stream when the response closes.
- **Audio/video transcoding**: Chromium/Electron has no AC-3/E-AC-3/DTS/TrueHD
  decoder, and cannot decode some video codecs. `_probeMedia` parses
  `ffmpeg -i` stderr for video/audio codecs. `needsAudioConversion` decides
  when audio must be converted: MKV is always transcoded (Matroska audio
  support varies; Linux AV1/Opus MKV is the one direct-play exception in
  `needsLocalTranscode`), WebM only when audio is not Opus/Vorbis, MP4/M4V only
  when audio is not AAC/MP3, and everything else is transcoded. `DIRECT_AUDIO_CODECS`
  lists the codecs Chromium can decode. `needsVideoTranscode` converts
  `UNSUPPORTED_VIDEO_CODECS` (HEVC, MPEG-4, MPEG-2, VC-1, WMV3, H.263) to
  H.264 720p (`libx264 -preset ultrafast -crf 23`, scaled to at most 1280x720);
  other video codecs are copied. ffmpeg writes fragmented MP4
  (`+frag_keyframe+empty_moov+default_base_moof`) to `pipe:1` with
  `-probesize 5000000 -analyzeduration 5000000` so files with large headers
  still probe. The HTTP route itself has no range support; MSE seeking restarts
  ffmpeg with `?start=`.
  - Library/local files: the same output is written to a temp file and
    renamed to `transcodes/<hash>-<index>[-video][-a<n>]-<size>-<mtime>.mp4`.
    Later plays serve the cached file with normal range requests; replacing the
    source file changes the signature and forces a fresh conversion. Playback
    stopped before ffmpeg finishes discards the temp cache.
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
  URLs. Online subtitle URLs are restricted to HTTPS links on `strem.io`,
  `opensubtitles.org` and `opensubtitles.com` (and their subdomains) before
  they are listed or fetched. When the torrent has catalog metadata (`entity` in the snapshot), its
  IMDb id is used directly and the episode is parsed from the release name -
  this is what makes anime subtitles resolve, since romaji release names do not
  match Cinemeta titles. The renderer auto-applies the first suitable track
  (preferred-language sidecar, then preferred-language embedded track, else the
  best online match) until the user chooses something. When either local match
  is found, `setSubtitleTarget` selects it and skips the online search
  entirely. `downloadWithSubtitle` writes a WebVTT sidecar next to
  the video and tracks it on the session, so cancelling the download removes
  it and episode renaming renames it with the video. The player's subtitle
  toolbar groups the audio/subtitle selects, the save button and a
  position/sync adjustment pill;
  `refreshSubtitleControls()` updates every `.subtitle-position-value` /
  `.subtitle-sync-value` (player and Settings) and repositions the overlays.
  Subtitle position and sync are stored per target
  (`streami-subtitle-position:<targetKey>` / `streami-subtitle-sync:<targetKey>`)
  with the global Settings values as the fallback.
- **MSE playback**: transcoded content with a known duration (Stream player
  and Library Watch) is played through Media Source Extensions (`mseStart` in
  `app.js`). The probe's `duration` is declared on the MediaSource, ffmpeg's
  fragmented MP4 is appended to a SourceBuffer, and seeking outside the
  buffered range restarts the conversion with `?start=<seconds>` (ffmpeg input
  seeking via `-ss`; the renderer sets `timestampOffset` because ffmpeg resets
  timestamps to 0).
  `start > 0` disables the transcode cache write so a partial seek can never be
  stored as the cached file. Direct-play streams (and streams without a probe
  duration yet, e.g. named HEVC releases) keep the native `<video>` path; the
  renderer retries `streamFile` after playback starts and upgrades to MSE once
  the background probe has the duration. `streamFile(hash, index,
  { audioIndex })` picks an audio track (transcode maps `0:a:<n>`); the player
  lists the probe's audio tracks and restarts at the current position on change.
- **Audio tracks**: `_probeMedia` returns `audios`; `_audioTracks` builds the
  labels. `streamFile` and `getLibraryMediaInfo(id, { audioIndex })` validate
  the requested track against the probe and return `audioIndex` / `audios`.
  Selecting a non-default track forces a transcode even for direct-play files;
  `getLibraryMediaInfo` returns `transcode` accordingly. Library Watch uses
  `#local-audio-group` / `#local-audio-select`; `switchLocalAudio` reloads
  `/local/<id>?audio=n` at the current position, and local transcode caches
  include `-a<n>` (removed with the Library item). `renderAudioTracks` shows
  the selector whenever a file has more than one track, not only for
  transcoded streams.
- **Downloads**: `downloadFiles(hash, indices)` adds indices to the session's
  download record, calls `file.select()` for each, and saves state. Completion
  is detected by `file.on('done')` → `_checkDownloadComplete` →
  `_finalizeDownload`: adds Library entries, removes the download record and
  session/torrent, and sends a success notice. Downloaded files stay in
  `downloadDir`; nothing is copied into a separate Library folder.
  `download all` in UI picks all not-yet-selected/non-Library files.
  Episode parsing handles `SxxEyy`, `1x02` and anime-style `- 05` for series
  entities.
  Downloads are queued: at most `maxActiveDownloads` (constructor option,
  default 2) run at once. `_pumpDownloads` starts the oldest queued item
  (FIFO by `queuedAt`; a not-yet-ready head blocks the queue for a 15 s grace
  period, then is skipped so ready downloads behind it can start) whenever a
  slot frees. Statuses are `queued` / `downloading` / `paused` / `error`;
  `retryDownload` puts an errored item back in the queue. Snapshot downloads
  include `queuePosition` and `queueLength` for queued items.
  `moveDownloadInQueue(infoHash, 'up' | 'down')` reorders queued items by
  rewriting their `queuedAt` timestamps, saves state and pumps the queue; the
  Library Downloading cards and Stream download panel show Pause plus up/down
  queue buttons for queued items.
- **Pause / resume**: `pauseDownload` sets status to paused and calls
  `file.deselect()` on selected files; it also works for a queued download,
  removing it from the queue. `resumeDownload` re-queues the item
  (`_pumpDownloads` calls `file.select()` and `torrent.resume()` when it
  starts). Do NOT call `torrent.pause()` — see invariants.
  Paused torrents keep peer discovery alive. A paused torrent cannot be
  streamed until resumed (`streamFile` rejects it).
- **Resume playback / Continue watching**: the renderer reports playback
  position through `playback:set-progress` (`setPlaybackProgress(target,
  position, duration)`) every ~5 s, on pause/seek/close, and clears it on
  `ended` or Start over. The service persists Library progress on the entry
  (`progress`, `duration`, `lastPlayedAt`) and torrent-file progress in
  `state.streamProgress`; progress under 5 s or near the end is cleared.
  Playing a Library item or torrent file resumes from the saved position
  (MSE starts at `?start=`, direct playback seeks on metadata) and shows a
  "Resuming from …" toast. The Library shows a "Continue watching" row sorted
  by last played with progress bars, Resume and Start over; the Watch view has
  a Start over button, and torrent file rows show "Resume m:ss".
- **Next episode / autoplay**: when a Library episode ends, the Watch view finds
  the next playable episode in the same series group (grouped by entity id or
  torrent, sorted by season/episode) and shows an "Up next" overlay with a 5 s
  countdown, Play next and Cancel; the countdown auto-plays the next episode.
  The Watch view also has a Next episode button when one exists. In the Stream
  player, the next streamable file in the same torrent (sorted by name) is
  offered the same way; if the torrent has no next file and has series entity
  metadata, the next Library episode for that entity is used. Starting the next
  episode clears the overlay and resumes that episode's saved progress; leaving
  the view or closing the player cancels the countdown.
- **Library search, sort and filter**: the Library toolbar has a title search
  (matches title, entity title and file name; all words must match), an
  All/Movies/Series filter (series means `entityType: 'series'` or a parsed
  episode tag), and a sort select (recently added, title A–Z, largest group
  first). Filtering applies to the Saved grid and the Continue watching row;
  Downloading stays visible. The state lives in `state.libraryView` (in
  memory), `/` focuses the search box, and an empty result shows a "No
  matches" state with Clear filters. `renderLibrary` skips rebuilding when its
  memoized `libraryRenderKey` is unchanged.
- **Add local video**: the Library header's Add video button opens a native
  video file picker (`library:add-local-video` → `addLocalVideo(filePath)`).
  The chosen file is added as a Library entry with `source: 'local'` and opens
  in the Watch player. Local entries resolve through `_entryAbsolutePath`
  (absolute path with a video extension) instead of `_absForRelative`, so
  sidecar subtitles next to the original file, embedded tracks, online search
  and Open subtitle file all work. Removing a local entry from the Library
  keeps the original file and its sidecar subtitles on disk and only clears the
  entry, transcode cache and probe cache.
- **Show in folder**: each Library card and series episode has a Show in folder
  button (`library:show-in-folder` → `getLibraryItemPath(id)` →
  `shell.showItemInFolder`). Downloaded files resolve through `_absForRelative`
  and local entries through `_entryAbsolutePath`; missing entries or files
  return an error toast instead of opening a folder.
- **Remove / delete**: `removeTorrent` removes the session and download record.
  It calls `client.remove(torrent, { destroyStore: true })` only when no
  Library entry uses that infoHash; otherwise the downloaded files stay. It
  also clears `streamProgress` for the hash when no Library entry uses it.
  `deleteLibraryItem` deletes the file, its transcode cache, sidecar subtitles,
  saved `.torrent` metadata when unused, probe/subtitle cache entries, playback
  progress, and state entry. For `source: 'local'` entries it only removes the
  Library entry and caches; the original file and sidecar subtitles stay.
  Stream-only cleanup on exit follows the same "no download and no library"
  rule.
- **Browse**: catalogs/search and torrent options come from `catalog.js`
  (Cinemeta + Torrentio). The catalog supports genre filters (Cinemeta `genre`
  extra, ordered before `search`) alongside text search. Catalog lists paginate
  with Cinemeta `skip` (`fetchCatalogPage` returns `{ items, hasMore, nextSkip }`,
  page size 50); the renderer's Load more button appends the next page. Search
  results are not paginated. The Anime tab comes from `anime.js` (AniList
  GraphQL): `listAnimePage` passes `page` and an optional `genre` filter and
  returns `{ items, hasMore, page }`; the renderer shows anime genre tabs and
  Load more pagination. Each title is mapped to an IMDb id with a Cinemeta
  title search, episodes are exposed as `tt…:1:<n>` (season 1 is assumed, so
  anime episode torrents are best-effort). Loading an option, for movies or
  series, adds the torrent and returns to the active torrent list - it never
  opens the player. Files are streamed/downloaded individually there, or all at
  once with "Download all". Torrent options can be filtered in the renderer by
  quality tabs (All / 4K / 1080p / 720p / SD / Other), a provider select
  (including "No provider"), and minimum seeders (Any / 1+ / 5+ / 10+ / 25+ /
  50+). Filtered rows keep their original stream index for loading, the section
  header shows `X of Y` while filtered, and Clear filters resets all three. The
  detail view has Watchlist and Favorite toggles backed by `saved:toggle`
  (`toggleSavedTitle`); saved titles persist in `state.savedTitles`. Browse has
  Watchlist and Favorites tabs that list saved titles and open their detail
  pages even when the title is not in the current catalog page.
- **Settings / cache**: `getCacheInfo()` reports converted-video, codec-probe,
  and stream-only cache usage; `clearCache(target, { keepInfoHash })` clears
  `transcode` / `probe` / `stream` / `all`. Library files, saved `.torrent`
  files and active downloads are never touched; the playing torrent is
  protected by `keepInfoHash`, and active transcode `.tmp` files or
  `_transcodeJobs` targets are skipped. The page also holds the day/night theme
  (renderer localStorage) and "Close to tray": when enabled, closing the window
  hides it and a tray icon (Show / Quit) keeps the app running. That preference
  is stored in `settings.json`; the option is refused if the system has no
  tray. Playback settings: simultaneous downloads (`maxActiveDownloads`,
  applied live to the queue), preferred subtitle language, subtitle size and
  background, and remember-volume (these in localStorage). The window
  remembers its size/position (`windowBounds`, validated against connected
  displays).
- **Renderer navigation**: five views: Browse (`view-discover`, the home view:
  catalog, magnet form, active torrent list), Player (`view-player`, torrent
  playback), Library (`view-library`), Watch (`view-watch`), Settings
  (`view-settings`). The Player page is transient: its nav item only appears
  while a stream is active, and closing returns to Browse. Playback
  uses `#stream-video` for torrents (also used for finished Library items) and
  `#local-video` for the Library Watch view. The Library starts with a
  "Continue watching" row for in-progress items; the Watch view has Start over
  and Next episode buttons, and both players show an "Up next" overlay when an
  episode ends. The Library header has an Add video button for local files,
  and the toolbar holds search, All/Movies/Series filter and sort controls.
  `state.expanded` controls showing files past `FILE_PREVIEW_LIMIT` (40).
- **Playback speed**: both players have a Speed select (`#stream-speed-select`,
  `#local-speed-select`) with 0.5x–2x options. `setPlaybackRate` applies
  `defaultPlaybackRate` / `playbackRate` to both videos, stores
  `streami-playback-rate` in localStorage, and `applyPlaybackRate` runs after
  each `video.load()` so MSE seeks and new episodes keep the speed. `[` / `]`
  step through `PLAYBACK_SPEEDS`, `0` resets to 1x, and `ratechange` keeps the
  selects in sync.
- **Picture-in-Picture**: both players have a PiP button (`#stream-pip-button`,
  `#local-pip-button`) and `P` toggles PiP for the active video (or the current
  PiP video while browsing). `togglePictureInPicture` uses the HTML video PiP
  API, exits any other PiP video first, and shows a toast when unavailable.
  `enterpictureinpicture` / `leavepictureinpicture` sync button state
  (`is-active`, `aria-pressed`, label). Leaving Player/Watch while PiP is
  active keeps playback running; closing the player or loading another source
  exits PiP. `isPlaybackActive` counts PiP playback.
- **Player controls**: F11 or double-click toggles fullscreen, Esc exits it;
  Space plays/pauses, Left/Right seek 10 s, Up/Down change volume, M mutes,
  `[` / `]` change speed, `0` resets speed, `P` toggles Picture-in-Picture.
  Keys are ignored while typing or when a button/select has focus, and act on
  whichever player is visible (`#stream-video` or `#local-video`) or the active
  PiP video. Closing the player (top-bar button or the now-bar X) stops
  playback, MSE and the transcode, and returns to Browse.
- **Fullscreen**: HTML video fullscreen never settles in this Electron/Linux
  setup. The native video controls stay enabled; on Linux, `main.js` listens
  for `input-event` mouse-ups, hit-tests the native fullscreen button position
  in the page, and toggles `BrowserWindow.setFullScreen` itself. F11 and
  double-click call `window:set-fullscreen` directly. `body.is-player-fullscreen`
  drives the layout. That class also disables the `.view` entry animation: a
  filled animation makes `.view` a containing block for `position: fixed`,
  which breaks the fullscreen layout. `test/player-electron.cjs` guards the
  native-button fullscreen path.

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
   use it for all stored/relative paths. Local Library entries (`source:
   'local'`) are the one exception: `_entryAbsolutePath` accepts only an
   absolute `localPath` whose basename has a video extension, and deleting a
   local entry never unlinks the source file or its sidecar subtitles.
9. **Shutdown**: `before-quit` prevents quit until `service.destroy()` finishes
   (capped at 5.5 s). Stream-only torrent stores are deleted during destroy;
   Library/download data must never be deleted there.
10. **Renderer re-renders on snapshots** (1 s while a torrent is busy, 4 s
    when idle), rebuilding view HTML with `innerHTML`. `applySnapshot` skips
    identical snapshots, coalesces renders while media plays, and lists go
    through `updateListHtml`, which skips unchanged HTML. This is acceptable
    for small lists, but it can still cause focus loss in expanded lists and
    was not measured with large libraries. If you fix UI sluggishness, keep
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
and streaming, subtitle conversion/extraction (including legacy encodings
and BOMs), audio and HEVC conversion, transcode cache invalidation and
active-temp preservation, probe caching/retry and probe limits, online
subtitles (mocked, including subtitle host allowlisting), the download queue
and queue controls (including the not-ready grace period), snapshot file
capping and on-demand full file lists, saved titles (Watchlist/Favorites
persistence and validation), entity metadata (episode
renaming including anime-style numbering, poster cache and host allowlist,
subtitle sidecar
cleanup/rename), playback progress persistence/clearing/migration, Library
delete cleanup, local video add/play/subtitle/remove, Library item path
resolution, direct-play and Library audio track selection, catalog/anime
pagination and genre extras, and the metadata timeout.

`test/player-electron.cjs` is a real Electron playback test (local seeder and
tracker, temp dirs). It checks MSE playback and seeking, the native fullscreen
button, Library playback, torrent/Library resume, Continue watching, Start
over, next-episode overlay/cancel/manual skip/autoplay, the multi-file torrent
next-file flow, Library search/sort/filter, per-item Show in folder, local
video playback with sidecar and embedded subtitles and skipped online search
for local matches, playback speed selector/shortcuts, Picture-in-Picture
toggle and background playback, Library audio track selection, catalog/anime
Load more pagination and anime genre filters, torrent option quality/provider/
minimum-seeder filters and Clear filters, Watchlist/Favorites toggles and saved
lists, download queue pause/reorder controls,
drag-and-drop `.torrent`/magnet adding and magnet protocol handling
(`second-instance` and `open-url`): `npm run test:player` (or
`./node_modules/.bin/electron --no-sandbox test/player-electron.cjs`).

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
- **Magnet handler registration**: packaged builds register `magnet:` through
  `build.protocols` and `setAsDefaultProtocolClient`. On Linux/macOS a source
  launch may not register as the system handler (Electron needs a packaged
  desktop entry / Info.plist); the app still handles magnet URLs passed in
  argv or through `second-instance` / `open-url`.
- **VPN/P2P**: loading and streaming are network-bound; a VPN can slow or
  throttle P2P. The app cannot fix a VPN that blocks BitTorrent. HTTP trackers
  help when UDP is blocked, not when the VPN throttles TCP/peer traffic.
- **Codec limits**: HEVC, MPEG-4, MPEG-2, VC-1, WMV3 and H.263 video is
  converted to H.264 720p (CPU-heavy, lower resolution than the source). AV1
  and other codecs are copied; AV1/Opus MKV plays natively on Linux Electron,
  but other platforms/codecs may still fail. Only `linux-x64` ffmpeg is
  bundled.
- **Seeking in transcoded playback**: the transcode HTTP route has no range
  support. MSE seeking restarts ffmpeg with `?start=<seconds>` (Stream player
  and Library Watch); direct torrent streams, cached Library transcode files
  and Library direct files support byte ranges.
- **Subtitle limits**: embedded subtitle tracks are only offered for Library
  files (streaming torrents only expose sidecar subtitle files), and ASS/SSA
  styling is flattened to plain WebVTT. One subtitle track is active at a time.
  Online search depends on opensubtitles-v3.strem.io and on the release name
  resolving to the right title; the auto-selected default can be mistimed or
  the wrong match, and the dropdown is the fallback.
- **MSE scope**: the Stream player and the Library Watch player use MSE for
  transcoded content with a known duration. Direct-play streams and streams
  without a probe duration yet (e.g. named HEVC releases) use the native
  `<video>` path until the background probe upgrades them.
- **Stream-only sessions are not persisted** in `state.json`; only downloads
  and Library items survive a restart. Torrent-file playback progress is kept
  in `streamProgress` so re-adding the same torrent resumes it.
- **Playback progress** is saved every ~5 s and on pause/close; an abrupt crash
  can lose the last few seconds. Resume is automatic; use Start over to clear
  it.
- **Autoplay** uses a fixed 5 s countdown with a Cancel button; there is no
  setting to disable it yet.
- **Local Library videos** are referenced in place, not copied. If the file is
  moved or deleted, the entry is pruned on startup; removing a local entry from
  the Library keeps the original file and sidecar subtitles.
- **Probe delay**: `streamFile` waits for `_probeMedia` (up to 5 s for
  torrents, 15 s for local files) before returning the stream URL. Named HEVC
  releases skip the blocking probe and probe in the background (20 s). This
  can add startup delay on a slow swarm.
- **Performance**: snapshots are emitted every 1 s while a torrent is busy
  (loading/downloading) or a media request is active, and every 4 s when idle;
  identical snapshots are skipped and renders are coalesced while media plays.
  Lists go through `updateListHtml`, which skips unchanged HTML. UI latency
  was not profiled.
- **Windows/macOS packaging** is configured but untested; ffmpeg binaries for
  those platforms are not vendored and must be supplied via `STREAMI_FFMPEG` or
  `PATH`.
