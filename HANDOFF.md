# Streami — Handoff Notes

> Historical notes from the earlier Electron implementation. The current app is
> Tauri 2; for current architecture, commands, invariants, and known issues read
> `README.md` and `AGENTS.md` first. References below to Electron,
> `release/Streami-1.0.0.AppImage`, `src/main/`, and the old tracker list are
> kept for history and may be superseded by the current code.

Date: 2026-12-18

## 1. Running the app on this machine

Two environment problems blocked launching the app; neither was a bug in Streami.

### a) AppImage needs FUSE 2

Clicking `release/Streami-1.0.0.AppImage` did nothing because `libfuse.so.2` is missing
(only FUSE 3 is installed):

```
dlopen(): error loading libfuse.so.2
```

Fix (permanent):

```bash
sudo apt install libfuse2t64
```

### b) Chromium sandbox blocked by AppArmor

Ubuntu's `kernel.apparmor_restrict_unprivileged_userns = 1` makes Electron abort with:

```
The SUID sandbox helper binary was found, but is not configured correctly
```

Workarounds used:

- Launch with `--no-sandbox`.
- Desktop entry `~/.local/share/applications/streami.desktop` now launches the app
  **from source** via the bundled Electron binary, with `--no-sandbox`:

  ```
  ~/Personal Projects/Codes/Streami/node_modules/electron/dist/electron \
    "~/Personal Projects/Codes/Streami" --no-sandbox
  ```

  This means edits to `src/` take effect on the next launch (no rebuild needed).
  "Streami" is searchable in the app grid.

  (Previously this entry pointed at `release/linux-unpacked/streami`, and before
  that no entry existed.)

Long-term alternative: install an AppArmor profile for Streami (like the existing
Discord/1Password profiles) instead of `--no-sandbox`.

## 2. Torrents stuck at "Looking for peers…" — fixed

File changed: `src/main/torrent-service.js`

### Root cause

1. **uTP was breaking peer discovery.**
   `new WebTorrent({ maxConns: 80 })` leaves uTP enabled (WebTorrent default).
   WebTorrent prefers uTP for every IPv4 peer; on this machine uTP connections
   always stall, so each peer waits out a 5 s timeout before falling back to TCP.
   While the uTP sockets were active, DHT routing collapsed (nodes dropped to 0)
   and UDP tracker replies frequently never arrived.
   Reproduced in both Node and the Electron main process:
   - default: 0 peers after 55 s, DHT nodes 1–3 → 0
   - `utp: false`: metadata/found peers in ~19–25 s, DHT nodes stable (~13–25)

2. **No fallback trackers.**
   WebTorrent ships no default announce list in Node, so a magnet with missing or
   dead trackers relied on DHT alone.

### Change

In `TorrentService.init()`:

```js
this.client = new WebTorrent({
  maxConns: 80,
  utp: false,
  tracker: { announce: DEFAULT_TRACKERS }
})
```

- `utp: false` → plain TCP peer connections (faster, reliable).
- Added `DEFAULT_TRACKERS` constant (opentrackr, demonii, open.stealth.si,
  tracker.torrent.eu.org, exodus.desync, explodie, tracker.openbittorrent,
  tracker.dler, tracker1.moack.co.kr, HTTP opentrackr). WebTorrent appends these
  to every non-private torrent's announce list.

### Verification

- Node: `TorrentService` + magnet with **only an info hash (no trackers)** →
  ready in ~23 s, 2 peers.
- Electron main process: same test → ready in ~19 s, 2 peers.
- A dead torrent (Sintel demo) still times out, as expected — no seeders.

### Rebuild

`bun` is not on PATH in this shell; build with:

```bash
./node_modules/.bin/electron-builder
```

Rebuilt artifacts (contain the fix, verified in `app.asar`):

- `release/Streami-1.0.0.AppImage`
- `release/linux-unpacked/`

## 3. Silent playback on AC-3/DTS/TrueHD video — fixed

Reported symptom: video plays but there is no sound. The torrent
`Spider-Man.Far.from.Home.2019.1080p.BluRay.x264.AC3-MkvCage.mkv` has **AC-3**
(Dolby Digital) audio. Chromium/Electron has no AC-3/E-AC3/DTS/TrueHD decoder
(confirmed in Electron's `libffmpeg.so`), so audio is silently dropped.

### Change

Bundled a static `ffmpeg` binary and transcode unsupported audio to AAC while
copying the video stream untouched:

- `vendor/ffmpeg/linux-x64/ffmpeg` (7.0.2 static, from ffmpeg-static's release
  `b6.1.1`) + `LICENSE`. `package.json` → `build.extraResources` copies
  `vendor/` to `resources/vendor/` (outside `app.asar`) so it can be executed.
- `src/main/torrent-service.js`:
  - `resolveFfmpegPath()` checks `STREAMI_FFMPEG`, `<resources>/vendor/ffmpeg/
    <platform>-<arch>/ffmpeg`, the repo `vendor/...` path, then `PATH`.
  - `_probeMedia(input, cacheKey)` runs `ffmpeg -i` and parses the stream lines
    to detect video/audio codecs (cached; 15 s timeout).
  - `_serveTranscodedStream(req, res, input, cacheTarget)` spawns ffmpeg with
    `-map 0:v:0 -map 0:a:0? -c:v copy -c:a aac -b:a 256k -ac 2 -movflags
    +frag_keyframe+empty_moov+default_base_moof -f mp4 pipe:1` → progressive
    fragmented MP4, kills ffmpeg if the client disconnects.
  - Torrent streams: `streamFile()` probes the file and, when audio needs
    conversion, returns `/transcode/torrent/<hash>/<index>`; `transcode` and
    `audioCodec` are added to the stream payload.
  - Library files: `/local/<id>` probes the file. Unsupported audio is served
    progressively through ffmpeg while the output is also written to
    `<dataDir>/transcodes/<infoHash>-<fileIndex>.mp4`; once complete, later
    plays serve that cached MP4 with normal range requests. Deleting a Library
    item deletes its cache. Cache is discarded if playback is stopped before
    ffmpeg finishes.
- `src/renderer/app.js`: loading text "Preparing audio…" and watch meta shows
  `AC3 → AAC` when `stream.transcode` is set.

### Verification

- Synthetic H.264 + AC-3 MKV: probe detects `{ videoCodec: 'h264', audioCodec:
  'ac3', needsAudioTranscode: true }` in 0.01 s.
- Local Library playback in Electron: audio decoding confirmed via
  `webkitAudioDecodedByteCount`, first byte after ~35 ms, cache written, range
  request on cache returns 206 with full duration and seeking works.
- Torrent playback (local seed of the synthetic AC-3 MKV): stream URL switches
  to `/transcode/torrent/...`, fragmented MP4 arrives in ~36 ms.
- Rebuilt `release/Streami-1.0.0.AppImage` / `release/linux-unpacked/` (app now
  ~168 MB) and relaunched the app from the desktop entry.

### Limitations (as of 2026-12-18; some are now resolved)

- ~~HEVC video (e.g. the Mentalist files in `~/Videos`) still won't play in the
  built-in player — video is copied, only audio is converted.~~ Resolved:
  HEVC and other unsupported video codecs are now converted to H.264 720p
  (`UNSUPPORTED_VIDEO_CODECS`, `libx264`), and MSE seeking restarts the
  conversion at the requested position.
- ~~Seeking while a stream is still being transcoded is limited to buffered
  data; full seeking works after the Library cache file is complete.~~
  Resolved for MSE playback (Stream player and Library Watch); the raw
  transcode HTTP route still has no range support.
- Only `linux-x64` ffmpeg is vendored. Other platforms fall back to `ffmpeg` on
  `PATH`.

## 4. Slow magnet loading on UDP-blocked networks — improved

On this network, outbound UDP is blocked: DHT and all UDP trackers time out.
WebTorrent can still use TCP, but the old `DEFAULT_TRACKERS` list had only one
HTTP tracker, so peer discovery took ~20–33 s on test magnets.

Change in `src/main/torrent-service.js`: `DEFAULT_TRACKERS` now has 11 UDP and
5 HTTP(S) trackers (`tracker.opentrackr.org` over HTTP and HTTPS,
`tracker.nyaa.net`, `tracker.dler.org`, `open.tracker.cl`). In tests, HTTP
trackers returned peers in ~1–2 s instead of ~12–14 s.

Verification:
- Local seed + local HTTP tracker with `TorrentService`: magnet ready in 244 ms,
  range stream returned 206. `service.client` had `utp: false` and 5 HTTP(S)
  default trackers.
- Public magnets (Sintel, Tears of Steel) loaded metadata in ~5–24 s with the
  HTTP trackers, depending on network conditions. On a bad run the network still
  stalled peer handshakes and a 30 s test timed out; that part is outside the app.
- Rebuilt `release/Streami-1.0.0.AppImage` and `release/linux-unpacked/`.

## 5. Known follow-ups

- Add `desktopName` to `package.json` and `linux.syncDesktopName: true` so GNOME
  associates the window with the `.desktop` entry (electron-builder hint).
- Consider an AppArmor profile to drop `--no-sandbox`.
- ~~Loading screen has no timeout: a torrent with no seeders spins forever on
  "Looking for peers…". Could add an error after N seconds with 0 peers.~~
  Resolved: `metadataTimeoutMs` (45 s) marks a session as errored when no
  peers send metadata; late metadata still recovers the session.
- Stream-only sessions are not persisted in `state.json` (only downloads and
  library), so an in-progress stream-only magnet disappears on restart.
