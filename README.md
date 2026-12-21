# Streami

A local desktop app for streaming torrent videos and saving the ones you want to
keep. No accounts, no sign-ups, no cloud: everything runs on your computer.

Streami does not host or index content. It only plays torrents you choose, so
use it with material you have the right to access.

## What you can do

- **Browse** movies from public catalogs, search by title, or filter by genre.
- **Anime tab** for discovering anime titles.
- **Stream** a video while it downloads, or **download** it for later.
- **Library** keeps everything you saved together, with posters, in one place.
- **Subtitles**: use ones included with the file or torrent, search online,
  open your own `.srt` / `.vtt` / `.ass` file, and nudge their position or
  timing while watching.
- **Audio track** selection when a file has more than one language.
- Automatic conversion for audio formats the built-in player cannot play
  (AC-3, DTS and similar).
- **Download queue** so only a few downloads run at once (configurable).
- Day and night themes, close-to-tray, and a cache manager.

## Install

Streami is an Electron app.

- **Linux**: run `Streami-1.0.0.AppImage`. If it does not start, your system is
  probably missing FUSE 2 (`libfuse2` / `libfuse2t64`). The build also contains
  `linux-unpacked/streami`, which is an ordinary executable and does not need
  FUSE. See [Build and run it yourself](#build-and-run-it-yourself).
- **Windows**: use the NSIS installer (`.exe`).
- **macOS**: use the `.dmg`.

Linux is the tested platform. Windows and macOS builds are configured but have
not been verified.

## First steps

1. Open **Browse** and pick a movie or anime title.
2. Choose a torrent option from the list.
3. Play a file to stream it, or press the download button to save it.
4. Saved files appear in **Library**, where you can watch them offline.

You can also paste a magnet link or open a `.torrent` file directly from the
Browse page.

## Player controls

| Key | Action |
| --- | --- |
| `Space` | Play / pause |
| `Left` / `Right` | Seek 10 seconds |
| `Up` / `Down` | Volume |
| `M` | Mute |
| `F11` or double-click | Fullscreen (`Esc` exits) |

Subtitles, audio tracks and subtitle timing are in the toolbar under the video.

## Where things are stored

- **App data** (settings, library list, torrent state):
  `~/.config/Streami` on Linux, `%APPDATA%\Streami` on Windows, and
  `~/Library/Application Support/Streami` on macOS.
- **Downloads**: `~/Videos/Streami` by default. The sidebar has an
  **Open folder** button.

The app never sends your data anywhere. Network traffic is limited to torrent
peers and trackers, plus the public catalog and subtitle services used by
Browse and subtitle search.

## Settings

- Theme (day / night)
- Close to tray
- Maximum simultaneous downloads
- Preferred subtitle language
- Remember volume
- Cache management (converted videos, codec probes, stream cache)

## Troubleshooting

- **Slow loading or streaming**: a VPN can slow or block peer-to-peer traffic.
  Try again with the VPN off to check.
- **AppImage will not launch**: install FUSE 2 (`libfuse2` / `libfuse2t64`), or
  use `APPIMAGE_EXTRACT_AND_RUN=1 ./Streami-1.0.0.AppImage`, or run
  `release/linux-unpacked/streami` instead.
- **A video will not play**: some video codecs are not supported by the built-in
  player. Audio formats are converted automatically, video less reliably.

## Build and run it yourself

You can run Streami from source or package it into a standalone app.

### Run from source

Requires Node 22+ and the dependencies in `node_modules` (`npm install`):

```bash
./node_modules/.bin/electron . --no-sandbox
./node_modules/.bin/electron . --no-sandbox --dev   # opens DevTools
```

`--no-sandbox` is needed on Linux systems where AppArmor restricts unprivileged
user namespaces. Without it Chromium refuses to start.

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
build, so audio conversion works in the packaged app. Source edits show up on
the next launch when running from source, but a packaged build must be rebuilt.

## For developers

See `AGENTS.md` for the project structure, commands and testing notes.
`npm start` runs the app from source, `npm test` runs the offline smoke test, and
`npm run dist` builds a release.

On Linux, if the app fails to start because of the Chromium sandbox, run it
directly with:

```bash
./node_modules/.bin/electron . --no-sandbox
```
