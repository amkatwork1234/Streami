# Streami

A local desktop app for streaming torrent videos and saving the ones you want to
keep. No accounts, no sign-ups, no Streami servers: your library, downloads and
settings stay on your computer.

Streami does not host or index content itself. Browse queries public
third-party services (Cinemeta, Torrentio, AniList) and subtitle search queries
OpenSubtitles; Streami only plays torrents you choose, so use it with material
you have the right to access.

## What you can do

- **Browse** movies and series from public catalogs, search by title, filter by
  genre, and load more results a page at a time.
- **Torrent filters**: narrow a title's torrent options by quality, provider,
  or minimum seeders, then clear the filters to see everything again.
- **Watchlist and Favorites**: save any Browse title to your Watchlist or
  Favorites and reopen it from the Browse tabs.
- **Anime tab** for discovering anime titles, with genre filters and Load more
  pagination.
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
- **Add your own videos**: choose a local video file from the Library to play
  it in the built-in player with sidecar, embedded, online or opened subtitle
  files. The original file stays where it is.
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
  automatically without an online search.
- **Audio track** selection for torrents and Library videos with more than one
  audio track, including direct-play files (selecting a non-default track
  converts on the fly).
- Automatic conversion for audio formats the built-in player cannot play
  (AC-3, DTS and similar), and for video codecs it cannot decode (HEVC and
  similar are converted to H.264 720p).
- **Download queue** so only a few downloads run at once (configurable), with
  pause/resume, cancel, and up/down controls to reorder queued downloads.
- Day and night themes, close-to-tray, and a cache manager.

## Install

Streami is an Electron app. Builds are produced locally with
`electron-builder` (see [Build and run it yourself](#build-and-run-it-yourself));
`release/` is not committed.

- **Linux**: run `Streami-1.0.0.AppImage`. If it does not start, your system is
  probably missing FUSE 2 (`libfuse2` / `libfuse2t64`). The build also contains
  `linux-unpacked/streami`, which is an ordinary executable and does not need
  FUSE.
- **Windows**: build the NSIS installer (`.exe`) on Windows.
- **macOS**: build the `.dmg` on macOS.

Linux is the tested platform. Windows and macOS builds are configured but have
not been verified. `ffmpeg` is only bundled for Linux x64; on other platforms
set `STREAMI_FFMPEG` or install `ffmpeg` on `PATH` for audio/video conversion.

## First steps

1. Open **Browse** and pick a movie or anime title.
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
  converted-video cache, codec-probe cache):
  `~/.config/Streami` on Linux, `%APPDATA%\Streami` on Windows, and
  `~/Library/Application Support/Streami` on macOS.
- **Downloads**: `~/Videos/Streami` by default. The sidebar has an
  **Open folder** button. Cached posters live in
  `~/Videos/Streami/.streami/posters/` by default.

Streami has no accounts, telemetry, or servers of its own. Network traffic goes
to torrent peers and trackers, plus the public catalog and subtitle services
used by Browse and subtitle search (Cinemeta, Torrentio, AniList, OpenSubtitles)
and their poster image hosts. Converted-video and codec-probe caches can be
cleared in Settings.

## Settings

- Theme (day / night)
- Close to tray
- Maximum simultaneous downloads
- Preferred subtitle language
- Subtitle size and background
- Remember volume
- Cache management (converted videos, codec probes, stream cache)

## Troubleshooting

- **Slow loading or streaming**: a VPN can slow or block peer-to-peer traffic.
  Try again with the VPN off to check.
- **AppImage will not launch**: install FUSE 2 (`libfuse2` / `libfuse2t64`), or
  use `APPIMAGE_EXTRACT_AND_RUN=1 ./Streami-1.0.0.AppImage`, or run
  `release/linux-unpacked/streami` instead.
- **A video will not play**: HEVC and several other video codecs are converted
  to H.264 720p automatically (this is CPU-heavy and needs ffmpeg). AV1 and
  other codecs are copied as-is and may still fail on some systems.
- **No sound**: AC-3, DTS and similar audio is converted to AAC automatically;
  this needs ffmpeg (bundled on Linux x64, otherwise set `STREAMI_FFMPEG` or
  install `ffmpeg` on `PATH`).

## Build and run it yourself

You can run Streami from source or package it into a standalone app.

### Run from source

Requires Node 22+ and the dependencies in `node_modules`. The committed
lockfile is `bun.lock`; install with Bun (`bun install`) or `npm install`:

```bash
./node_modules/.bin/electron . --no-sandbox
./node_modules/.bin/electron . --no-sandbox --dev   # opens DevTools
```

`--no-sandbox` is needed on Linux systems where AppArmor restricts unprivileged
user namespaces. Without it Chromium refuses to start. `npm start` runs
`electron .`; on such systems use `npm start -- --no-sandbox`.

### Build a standalone app

```bash
./node_modules/.bin/electron-builder --linux AppImage --x64
```

This writes two usable things into `release/`:

- `release/linux-unpacked/streami` is a plain executable and the most reliable
  way to run the packaged app:
  ```bash
  ./release/linux-unpacked/streami --no-sandbox
  ```
- `release/Streami-1.0.0.AppImage` is the single-file build. It needs FUSE 2; if
  that is missing, extract and run it instead:
  ```bash
  ./release/Streami-1.0.0.AppImage --appimage-extract
  ./squashfs-root/AppRun --no-sandbox

  # or run straight from the AppImage without installing anything
  APPIMAGE_EXTRACT_AND_RUN=1 ./release/Streami-1.0.0.AppImage --no-sandbox
  ```

If the `electron-builder` launcher itself fails, run its CLI with Bun:

```bash
"$FREEBUFF_BUN" node_modules/electron-builder/out/cli/cli.js --linux AppImage --x64
```

Use `--config.directories.output=/tmp/streami-build` to build somewhere other
than `release/`, which is handy while another copy of the app is running.

`ffmpeg` (`vendor/ffmpeg/linux-x64/`) is bundled into `resources/vendor` by the
build, so audio/video conversion works in the packaged app on Linux x64. Other
platforms need `STREAMI_FFMPEG` or `ffmpeg` on `PATH`. Source edits show up on
the next launch when running from source, but a packaged build must be rebuilt.

## For developers

See `AGENTS.md` for the project structure, commands and testing notes.
`npm start` runs the app from source (add `-- --no-sandbox` on Linux systems
where the Chromium sandbox is blocked), `npm test` runs the offline smoke test,
`npm run test:player` runs the Electron playback test, and `npm run dist`
builds a release.

On Linux, if the app fails to start because of the Chromium sandbox, run it
directly with:

```bash
./node_modules/.bin/electron . --no-sandbox
```
