# Streami addons

Addons are optional packages installed from **Settings → Addons → Install addon**. The default Streami build ships with no addons.

## Subtitle Translate

`subtitle-translate` translates the active subtitle track while you watch, including while a torrent is streaming. It uses Google's free `translate_a/t` endpoint and only sends subtitle cue text.

Open **Settings → Addons → Settings** on the addon to choose:

- **Translate to** — target language (default: Burmese).
- **Source language** — source language or auto-detect.
- **Auto-translate when a subtitle is selected** — off by default; the translate button next to the subtitle selector still works either way.

Translations are cached locally per addon, source language and target language, so replaying a subtitle does not call Google again. While translation is active, the export button next to the translate button saves the translated subtitles as `.vtt` or `.srt`.

Build the installable package:

```bash
node addons/build.mjs
```

That writes `addons/dist/subtitle-translate.streami-addon`. Install that file from Settings → Addons, review the network permission (`translate.googleapis.com`), and enable it.

The addon only runs when enabled. Removing it leaves the main app unchanged.
